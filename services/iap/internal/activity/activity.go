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

// WakeVersion is the wake protocol this IAP implements (declared in every report): it asks the control plane to wake
// sleeping apps, and never holds a request (docs/design/4b-ecs-efs.md §6.6–6.7). The control plane lets nothing sleep
// while a member declares less.
const WakeVersion = 1

// Class is what kind of request reached an app.
type Class string

const (
	// Browser: a GET or HEAD asking for HTML.
	Browser Class = "browser"
	API     Class = "api"
	Webhook Class = "webhook"
	Cron    Class = "cron"
)

// ClassOf classifies a request that isn't a webhook or a cron.
func ClassOf(r *http.Request) Class {
	if (r.Method == http.MethodGet || r.Method == http.MethodHead) && strings.Contains(r.Header.Get("Accept"), "text/html") {
		return Browser
	}
	return API
}

type appActivity struct {
	lastRequest     time.Time
	lastAuthRequest time.Time
	inFlight        int
	// Since the last snapshot.
	counts     map[Class]int
	firstAt    time.Time
	firstClass Class
}

// Tracker counts requests per app: when the last one (and the last authenticated one) was seen, how many are in
// flight, and how many of each class arrived since the last snapshot. A request stays in flight until its handler
// returns, i.e. upgraded connections and streams until they close (also past the HTTP server's Shutdown, which
// doesn't wait for hijacked connections).
type Tracker struct {
	mu       sync.Mutex
	apps     map[string]*appActivity
	visits   map[string]*Visits
	inFlight int
	idle     chan struct{}
	now      func() time.Time
}

func NewTracker() *Tracker {
	return &Tracker{apps: map[string]*appActivity{}, visits: map[string]*Visits{}, now: time.Now}
}

// VisitKind is who visited an app, for the activation funnel's first viewer visit (docs/operations/funnel.md): never
// who exactly.
type VisitKind string

const (
	// Viewer: a request by a signed-in user other than the app's owner.
	Viewer VisitKind = "viewer"
	// Anonymous: a page load (Browser class) by a visitor who isn't signed in (public apps).
	Anonymous VisitKind = "anonymous"
)

// Visits counts an app's visits since the previous report.
type Visits struct {
	Viewer    int `json:"viewer,omitempty"`
	Anonymous int `json:"anonymous,omitempty"`
	// How long before the report the first of them came (what a control plane older than first_at_ms reads).
	FirstMsSince int64 `json:"first_ms_since"`
	// When the first of them came, by this IAP's clock: Unix time in ms (UTC). The control plane prefers it, so the
	// report's transit doesn't move the visit.
	FirstAtMs int64 `json:"first_at_ms"`
	firstAt   time.Time
}

// Visit counts a visit to any app (static, server or container): reported with the next snapshot, never used for
// sleep decisions.
func (t *Tracker) Visit(appID string, kind VisitKind) {
	t.mu.Lock()
	defer t.mu.Unlock()
	v := t.visits[appID]
	if v == nil {
		v = &Visits{firstAt: t.now()}
		t.visits[appID] = v
	}
	if kind == Viewer {
		v.Viewer++
	} else {
		v.Anonymous++
	}
}

// SnapshotVisits returns the visits since the previous snapshot and starts a new period.
func (t *Tracker) SnapshotVisits() map[string]Visits {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	out := make(map[string]Visits, len(t.visits))
	for id, v := range t.visits {
		snap := *v
		snap.FirstMsSince = max(0, now.Sub(v.firstAt).Milliseconds())
		snap.FirstAtMs = v.firstAt.UnixMilli()
		out[id] = snap
	}
	t.visits = map[string]*Visits{}
	return out
}

// RequeueVisits adds the visits of an undelivered snapshot back into the current period.
func (t *Tracker) RequeueVisits(visits map[string]Visits) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for id, r := range visits {
		v := t.visits[id]
		if v == nil {
			v = &Visits{firstAt: r.firstAt}
			t.visits[id] = v
		}
		v.Viewer += r.Viewer
		v.Anonymous += r.Anonymous
		if r.firstAt.Before(v.firstAt) {
			v.firstAt = r.firstAt
		}
	}
}

// Begin records a request to appID and returns the function to call once it ended. Authenticated requests are those
// with a session, a verified webhook signature or a signed cron.
func (t *Tracker) Begin(appID string, class Class, authenticated bool) (done func()) {
	t.mu.Lock()
	a := t.apps[appID]
	if a == nil {
		a = &appActivity{}
		t.apps[appID] = a
	}
	a.inFlight++
	t.inFlight++
	now := t.now()
	t.touch(a, now, authenticated)
	if a.counts == nil {
		a.counts = map[Class]int{}
	}
	a.counts[class]++
	if a.firstAt.IsZero() {
		a.firstAt, a.firstClass = now, class
	}
	t.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			t.mu.Lock()
			defer t.mu.Unlock()
			a.inFlight--
			t.inFlight--
			// A long request (a WebSocket) counts as activity until it closed.
			t.touch(a, t.now(), authenticated)
			if t.inFlight == 0 && t.idle != nil {
				close(t.idle)
				t.idle = nil
			}
		})
	}
}

func (t *Tracker) touch(a *appActivity, now time.Time, authenticated bool) {
	a.lastRequest = now
	if authenticated {
		a.lastAuthRequest = now
	}
}

// InFlight is the number of requests in flight, all apps together.
func (t *Tracker) InFlight() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.inFlight
}

// WaitIdle waits until no request is in flight, or ctx is done; it reports whether none is.
func (t *Tracker) WaitIdle(ctx context.Context) bool {
	t.mu.Lock()
	if t.inFlight == 0 {
		t.mu.Unlock()
		return true
	}
	if t.idle == nil {
		t.idle = make(chan struct{})
	}
	idle := t.idle
	t.mu.Unlock()
	select {
	case <-idle:
		return true
	case <-ctx.Done():
		return t.InFlight() == 0
	}
}

// FirstRequest is the first request of a report's period.
type FirstRequest struct {
	Class   Class `json:"class"`
	MsSince int64 `json:"ms_since"`
}

// AppReport is one app's line in a report.
type AppReport struct {
	MsSinceLastRequest int64 `json:"ms_since_last_request"`
	// Nil when there was no authenticated request in the window.
	MsSinceLastAuthenticatedRequest *int64 `json:"ms_since_last_authenticated_request,omitempty"`
	InFlight                        int    `json:"in_flight"`
	// Requests by class since the previous report.
	Requests     map[Class]int `json:"requests,omitempty"`
	FirstRequest *FirstRequest `json:"first_request,omitempty"`
	// When FirstRequest happened (for Requeue).
	firstAt time.Time
}

// Snapshot lists every app with a request in the last Window or a request in flight, forgets the others, and starts
// a new period for the per-class counts (Requeue puts them back when the report wasn't delivered).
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
		if len(a.counts) > 0 {
			r.Requests = a.counts
			r.FirstRequest = &FirstRequest{Class: a.firstClass, MsSince: max(0, now.Sub(a.firstAt).Milliseconds())}
			r.firstAt = a.firstAt
		}
		a.counts, a.firstAt, a.firstClass = nil, time.Time{}, ""
		out[id] = r
	}
	return out
}

// Requeue adds the per-class counts of an undelivered snapshot back into the current period.
func (t *Tracker) Requeue(apps map[string]AppReport) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for id, r := range apps {
		a := t.apps[id]
		if a == nil || len(r.Requests) == 0 {
			continue
		}
		if a.counts == nil {
			a.counts = map[Class]int{}
		}
		for c, n := range r.Requests {
			a.counts[c] += n
		}
		if r.FirstRequest != nil && (a.firstAt.IsZero() || r.firstAt.Before(a.firstAt)) {
			a.firstAt, a.firstClass = r.firstAt, r.FirstRequest.Class
		}
	}
}

// Report is the body of POST /v1/dataplane/environments/:env/activity: a cumulative snapshot.
type Report struct {
	TaskARN string               `json:"task_arn"`
	Seq     int64                `json:"seq"`
	Bye     bool                 `json:"bye"`
	Wake    int                  `json:"wake"`
	Apps    map[string]AppReport `json:"apps"`
	// Visits since the previous report, of every kind of app (a control plane that doesn't know them ignores them).
	Visits map[string]Visits `json:"visits,omitempty"`
}

// RejectedError is the control plane refusing a report (e.g. 409 not_registered).
type RejectedError struct {
	Status int
	Code   string
}

func (e *RejectedError) Error() string {
	return fmt.Sprintf("control plane answered %d %s", e.Status, e.Code)
}

// Reporter sends the tracker's snapshots to the control plane.
type Reporter struct {
	ControlPlaneURL string
	EnvID           string
	Token           string
	TaskARN         string
	Tracker         *Tracker
	Client          *http.Client
	// OnNotRegistered runs when the control plane doesn't know this IAP (e.g. it lost the registration): reconnecting
	// the stream registers it again.
	OnNotRegistered func()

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
		r.sendLogged(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Bye sends the final report: with nothing in flight, the control plane retires this IAP from the membership.
func (r *Reporter) Bye(ctx context.Context) error {
	return r.Send(ctx, true)
}

func (r *Reporter) sendLogged(ctx context.Context) {
	err := r.Send(ctx, false)
	if ctx.Err() != nil {
		return
	}
	var rejected *RejectedError
	if errors.As(err, &rejected) {
		switch rejected.Code {
		case "not_registered":
			log.Printf("[iap-activity] the control plane doesn't know this IAP; reconnecting the stream to register")
			if r.OnNotRegistered != nil {
				r.OnNotRegistered()
			}
		case "retired":
			// Every time: a live IAP outside the membership is a bug or a mistaken retirement (an operator's?).
			log.Printf("[iap-activity] WARNING: the control plane retired this IAP (%s) but it still runs; its traffic doesn't count for sleep decisions", r.TaskARN)
			return
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	// Logged on a change only: a control plane without the endpoint answers 404 every minute.
	if err != nil && !r.failed {
		log.Printf("[iap-activity] report failed (logged again only after a success): %v", err)
	} else if err == nil && r.failed {
		log.Printf("[iap-activity] reports accepted again")
	}
	r.failed = err != nil
}

// Send posts one report; an undelivered one's per-class counts and visits go back into the tracker.
func (r *Reporter) Send(ctx context.Context, bye bool) error {
	apps := r.Tracker.Snapshot()
	visits := r.Tracker.SnapshotVisits()
	err := r.post(ctx, Report{TaskARN: r.TaskARN, Seq: r.nextSeq(), Bye: bye, Wake: WakeVersion, Apps: apps, Visits: visits})
	if err != nil {
		r.Tracker.Requeue(apps)
		r.Tracker.RequeueVisits(visits)
	}
	return err
}

func (r *Reporter) post(ctx context.Context, report Report) error {
	body, err := json.Marshal(report)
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
		var answer struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(msg, &answer)
		return &RejectedError{Status: res.StatusCode, Code: answer.Error}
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
