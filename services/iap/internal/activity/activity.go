// Package activity tracks requests to container apps and reports them to the control plane, which decides when an
// app has been idle long enough to sleep (docs/design/4b-ecs-efs.md §6.4).
package activity

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

// Window is how far back a report lists apps: two idle windows. An app absent from a report had no request from
// this IAP in that time and has nothing in flight.
const Window = 120 * time.Minute

// Interval is the time between reports.
const Interval = 60 * time.Second

type appActivity struct {
	lastRequest     time.Time
	lastAuthRequest time.Time
	inFlight        int
}

// Tracker counts requests per app: when the last one (and the last authenticated one) was seen, and how many are in
// flight. A request stays in flight until its handler returns, i.e. upgraded connections and streams until they
// close.
type Tracker struct {
	mu   sync.Mutex
	apps map[string]*appActivity
	now  func() time.Time
}

func NewTracker() *Tracker {
	return &Tracker{apps: map[string]*appActivity{}, now: time.Now}
}

// Begin records a request to appID and returns the function to call once it ended. Authenticated requests are those
// with a session, a verified webhook signature or a signed cron.
func (t *Tracker) Begin(appID string, authenticated bool) (done func()) {
	t.mu.Lock()
	a := t.apps[appID]
	if a == nil {
		a = &appActivity{}
		t.apps[appID] = a
	}
	a.inFlight++
	t.touch(a, authenticated)
	t.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			t.mu.Lock()
			defer t.mu.Unlock()
			a.inFlight--
			// A long request (a WebSocket) counts as activity until it closed.
			t.touch(a, authenticated)
		})
	}
}

func (t *Tracker) touch(a *appActivity, authenticated bool) {
	now := t.now()
	a.lastRequest = now
	if authenticated {
		a.lastAuthRequest = now
	}
}

// AppReport is one app's line in a report.
type AppReport struct {
	MsSinceLastRequest int64 `json:"ms_since_last_request"`
	// Nil when there was no authenticated request in the window.
	MsSinceLastAuthenticatedRequest *int64 `json:"ms_since_last_authenticated_request,omitempty"`
	InFlight                        int    `json:"in_flight"`
}

// Snapshot lists every app with a request in the last Window or a request in flight, and forgets the others.
func (t *Tracker) Snapshot() map[string]AppReport {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	out := map[string]AppReport{}
	for id, a := range t.apps {
		since := now.Sub(a.lastRequest)
		if a.inFlight == 0 && since > Window {
			delete(t.apps, id)
			continue
		}
		r := AppReport{MsSinceLastRequest: max(0, since.Milliseconds()), InFlight: a.inFlight}
		if !a.lastAuthRequest.IsZero() && now.Sub(a.lastAuthRequest) <= Window {
			ms := max(0, now.Sub(a.lastAuthRequest).Milliseconds())
			r.MsSinceLastAuthenticatedRequest = &ms
		}
		out[id] = r
	}
	return out
}

// Report is the body of POST /v1/dataplane/environments/:env/activity: a cumulative snapshot.
type Report struct {
	TaskARN string               `json:"task_arn"`
	Seq     int64                `json:"seq"`
	Bye     bool                 `json:"bye"`
	Apps    map[string]AppReport `json:"apps"`
}

// Reporter sends the tracker's snapshots to the control plane.
type Reporter struct {
	ControlPlaneURL string
	EnvID           string
	Token           string
	TaskARN         string
	Tracker         *Tracker
	Client          *http.Client

	mu sync.Mutex
	// Monotonic per IAP, also across a restart of the process in the same task: it starts at the boot time in ms.
	seq    int64
	failed bool
}

func (r *Reporter) nextSeq() int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.seq == 0 {
		r.seq = time.Now().UnixMilli()
	}
	r.seq++
	return r.seq
}

// Run sends a report once `registered` is closed (the control plane accepted this IAP's stream, which registers it),
// then every Interval until ctx is done.
func (r *Reporter) Run(ctx context.Context, registered <-chan struct{}, interval time.Duration) {
	select {
	case <-ctx.Done():
		return
	case <-registered:
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		r.sendLogged(ctx, false)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Bye sends the final report: the control plane retires this IAP from the membership.
func (r *Reporter) Bye(ctx context.Context) error {
	return r.Send(ctx, true)
}

func (r *Reporter) sendLogged(ctx context.Context, bye bool) {
	err := r.Send(ctx, bye)
	if ctx.Err() != nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	// Logged on a change only: a control plane without the endpoint (deployed after the IAP) answers 404 every minute.
	if err != nil && !r.failed {
		log.Printf("[iap-activity] report failed (logged again only after a success): %v", err)
	} else if err == nil && r.failed {
		log.Printf("[iap-activity] reports accepted again")
	}
	r.failed = err != nil
}

// Send posts one report.
func (r *Reporter) Send(ctx context.Context, bye bool) error {
	body, err := json.Marshal(Report{TaskARN: r.TaskARN, Seq: r.nextSeq(), Bye: bye, Apps: r.Tracker.Snapshot()})
	if err != nil {
		return err
	}
	endpoint := fmt.Sprintf("%s/v1/dataplane/environments/%s/activity", strings.TrimRight(r.ControlPlaneURL, "/"), r.EnvID)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if r.Token != "" {
		req.Header.Set("Authorization", "Bearer "+r.Token)
	}
	client := r.Client
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	msg, _ := io.ReadAll(io.LimitReader(res.Body, 512))
	if res.StatusCode/100 != 2 {
		return fmt.Errorf("control plane answered %d: %s", res.StatusCode, strings.TrimSpace(string(msg)))
	}
	return nil
}

// TaskARN reads this task's ARN from the ECS task metadata endpoint v4; "" outside ECS (no ECS_CONTAINER_METADATA_URI_V4).
func TaskARN(ctx context.Context, client *http.Client) (string, error) {
	base := os.Getenv("ECS_CONTAINER_METADATA_URI_V4")
	if base == "" {
		return "", nil
	}
	return taskARNFrom(ctx, client, base)
}

func taskARNFrom(ctx context.Context, client *http.Client, base string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(base, "/")+"/task", nil)
	if err != nil {
		return "", err
	}
	res, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("task metadata answered %d", res.StatusCode)
	}
	var meta struct {
		TaskARN string `json:"TaskARN"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&meta); err != nil {
		return "", err
	}
	if !strings.Contains(meta.TaskARN, ":task/") {
		return "", errors.New("task metadata has no task ARN")
	}
	return meta.TaskARN, nil
}
