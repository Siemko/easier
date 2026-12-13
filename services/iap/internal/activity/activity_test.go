package activity

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

type clock struct{ t time.Time }

func (c *clock) now() time.Time { return c.t }

func newTestTracker() (*Tracker, *clock) {
	c := &clock{t: time.Unix(1_800_000_000, 0)}
	tr := NewTracker()
	tr.now = c.now
	return tr, c
}

func TestTrackerCountsRequestsInFlightUntilTheyEnd(t *testing.T) {
	tr, c := newTestTracker()
	done := tr.Begin("app_a", API, false)
	c.t = c.t.Add(90 * time.Second)
	got := tr.Snapshot()["app_a"]
	if got.InFlight != 1 || got.MsSinceLastRequest != 90_000 || got.MsSinceLastAuthenticatedRequest != nil {
		t.Fatalf("during the request: %+v", got)
	}
	done()
	done() // idempotent
	c.t = c.t.Add(10 * time.Second)
	got = tr.Snapshot()["app_a"]
	// A long request is activity until it ended.
	if got.InFlight != 0 || got.MsSinceLastRequest != 10_000 {
		t.Fatalf("after the request: %+v", got)
	}
}

func TestTrackerReportsAuthenticatedRequestsSeparately(t *testing.T) {
	tr, c := newTestTracker()
	tr.Begin("app_a", API, true)()
	c.t = c.t.Add(time.Minute)
	tr.Begin("app_a", API, false)()
	c.t = c.t.Add(time.Minute)
	got := tr.Snapshot()["app_a"]
	if got.MsSinceLastRequest != 60_000 || got.MsSinceLastAuthenticatedRequest == nil ||
		*got.MsSinceLastAuthenticatedRequest != 120_000 {
		t.Fatalf("snapshot: %+v", got)
	}
}

func TestSnapshotListsAppsOfTheLastTwoIdleWindowsOrInFlight(t *testing.T) {
	tr, c := newTestTracker()
	tr.Begin("old", Cron, true)()
	tr.Begin("open", API, false) // e.g. a WebSocket open for hours
	c.t = c.t.Add(Window - time.Second)
	tr.Begin("recent", Browser, false)()
	if got := tr.Snapshot(); len(got) != 3 {
		t.Fatalf("within the window: %+v", got)
	}
	c.t = c.t.Add(2 * time.Second)
	got := tr.Snapshot()
	if _, ok := got["old"]; ok || len(got) != 2 || got["open"].InFlight != 1 {
		t.Fatalf("past the window: %+v", got)
	}
	// The authenticated request is past the window too, while the app is still listed.
	if got["recent"].MsSinceLastAuthenticatedRequest != nil {
		t.Fatalf("recent: %+v", got["recent"])
	}
}

func TestReporterSendsAfterRegistrationWithMonotonicSeqAndSaysBye(t *testing.T) {
	var mu sync.Mutex
	var reports []Report
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/dataplane/environments/env_1/activity" || r.Header.Get("Authorization") != "Bearer tok" {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		var rep Report
		_ = json.NewDecoder(r.Body).Decode(&rep)
		mu.Lock()
		reports = append(reports, rep)
		mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	}))
	defer cp.Close()
	tr := NewTracker()
	tr.Begin("app_a", API, true)()
	r := &Reporter{ControlPlaneURL: cp.URL + "/", EnvID: "env_1", Token: "tok", TaskARN: "arn:aws:ecs:eu-west-1:1:task/c/abc", Tracker: tr}
	registered := make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() {
		r.Run(ctx, registered, 20*time.Millisecond)
		close(stopped)
	}()
	time.Sleep(50 * time.Millisecond)
	mu.Lock()
	if len(reports) != 0 {
		t.Fatalf("reported before registration: %+v", reports)
	}
	mu.Unlock()
	close(registered)
	deadline := time.Now().Add(2 * time.Second)
	for {
		mu.Lock()
		n := len(reports)
		mu.Unlock()
		if n >= 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("only %d reports", n)
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	<-stopped
	if err := r.Bye(context.Background()); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	for i, rep := range reports {
		if rep.TaskARN != r.TaskARN || rep.Wake != WakeVersion || rep.Apps["app_a"].MsSinceLastAuthenticatedRequest == nil {
			t.Fatalf("report %d: %+v", i, rep)
		}
		if i > 0 && rep.Seq <= reports[i-1].Seq {
			t.Fatalf("seq not monotonic: %d after %d", rep.Seq, reports[i-1].Seq)
		}
		if rep.Bye != (i == len(reports)-1) {
			t.Fatalf("report %d bye=%v", i, rep.Bye)
		}
	}
}

func TestReporterReportsRejections(t *testing.T) {
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, `{"error":"not_registered"}`, http.StatusConflict)
	}))
	defer cp.Close()
	r := &Reporter{ControlPlaneURL: cp.URL, EnvID: "e", TaskARN: "arn", Tracker: NewTracker()}
	if err := r.Send(context.Background(), false); err == nil {
		t.Fatal("a 409 must be an error")
	}
}

func TestRequestClassesAreCountedPerReportPeriodWithTheFirstRequest(t *testing.T) {
	tr, c := newTestTracker()
	tr.Begin("app_a", Webhook, true)()
	c.t = c.t.Add(time.Second)
	tr.Begin("app_a", Browser, false)()
	tr.Begin("app_a", Browser, false)()
	c.t = c.t.Add(time.Second)
	got := tr.Snapshot()["app_a"]
	if got.Requests[Webhook] != 1 || got.Requests[Browser] != 2 || got.FirstRequest == nil ||
		*got.FirstRequest != (FirstRequest{Class: Webhook, MsSince: 2_000}) {
		t.Fatalf("first period: %+v first=%+v", got, got.FirstRequest)
	}
	// A new period: no requests since.
	if again := tr.Snapshot()["app_a"]; again.Requests != nil || again.FirstRequest != nil {
		t.Fatalf("second period: %+v", again)
	}
	// An undelivered report's counts go back into the period.
	tr.Begin("app_a", API, false)()
	undelivered := tr.Snapshot()
	c.t = c.t.Add(time.Second)
	tr.Begin("app_a", Cron, true)()
	tr.Requeue(undelivered)
	got = tr.Snapshot()["app_a"]
	if got.Requests[API] != 1 || got.Requests[Cron] != 1 || got.FirstRequest.Class != API {
		t.Fatalf("after a requeue: %+v first=%+v", got, got.FirstRequest)
	}
}

func TestClassOf(t *testing.T) {
	for _, tc := range []struct {
		method, accept string
		want           Class
	}{
		{http.MethodGet, "text/html,application/xhtml+xml", Browser},
		{http.MethodHead, "text/html", Browser},
		{http.MethodGet, "application/json", API},
		{http.MethodPost, "text/html", API},
	} {
		r := httptest.NewRequest(tc.method, "/", nil)
		r.Header.Set("Accept", tc.accept)
		if got := ClassOf(r); got != tc.want {
			t.Errorf("%s %s: %s, want %s", tc.method, tc.accept, got, tc.want)
		}
	}
}

func TestWaitIdleWaitsForRequestsInFlight(t *testing.T) {
	tr := NewTracker()
	done := tr.Begin("app_a", API, false)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if tr.WaitIdle(ctx) || tr.InFlight() != 1 {
		t.Fatal("idle with a request in flight")
	}
	go func() {
		time.Sleep(20 * time.Millisecond)
		done()
	}()
	if !tr.WaitIdle(context.Background()) || tr.InFlight() != 0 {
		t.Fatal("not idle after the request ended")
	}
}

func TestNotRegisteredTriggersARegistrationAndCountsAreKept(t *testing.T) {
	answer := `{"error":"not_registered"}`
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(answer))
	}))
	defer cp.Close()
	tr := NewTracker()
	tr.Begin("app_a", Browser, false)()
	calls := 0
	r := &Reporter{ControlPlaneURL: cp.URL, EnvID: "e", TaskARN: "arn", Tracker: tr, OnNotRegistered: func() { calls++ }}
	r.sendLogged(context.Background())
	var rejected *RejectedError
	if err := r.Send(context.Background(), false); !errors.As(err, &rejected) || rejected.Code != "not_registered" {
		t.Fatalf("error: %v", err)
	}
	if calls != 1 {
		t.Fatalf("OnNotRegistered ran %d times", calls)
	}
	if got := tr.Snapshot()["app_a"].Requests[Browser]; got != 1 {
		t.Fatalf("undelivered counts: %d", got)
	}
	answer = `{"error":"retired"}`
	r.sendLogged(context.Background())
	if calls != 1 {
		t.Fatal("a retired IAP doesn't re-register")
	}
}

func TestTaskARNFromTheMetadataEndpoint(t *testing.T) {
	md := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v4/abc/task" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(`{"Cluster":"easier-dev","TaskARN":"arn:aws:ecs:eu-west-1:123456789012:task/easier-dev/0123abcd"}`))
	}))
	defer md.Close()
	arn, err := taskARNFrom(context.Background(), md.Client(), md.URL+"/v4/abc")
	if err != nil || arn != "arn:aws:ecs:eu-west-1:123456789012:task/easier-dev/0123abcd" {
		t.Fatalf("arn=%q err=%v", arn, err)
	}
	t.Setenv("ECS_CONTAINER_METADATA_URI_V4", "")
	if arn, err := TaskARN(context.Background(), md.Client()); arn != "" || err != nil {
		t.Fatalf("outside ECS: arn=%q err=%v", arn, err)
	}
}

func TestVisitsAreCountedPerPeriodWithTheFirstAndRequeuedWhenUndelivered(t *testing.T) {
	tr, c := newTestTracker()
	tr.Visit("app_a", Anonymous)
	c.t = c.t.Add(10 * time.Second)
	tr.Visit("app_a", Viewer)
	tr.Visit("app_b", Viewer)
	c.t = c.t.Add(20 * time.Second)
	got := tr.SnapshotVisits()
	start := time.Unix(1_800_000_000, 0).UnixMilli()
	if a := got["app_a"]; a.Viewer != 1 || a.Anonymous != 1 || a.FirstMsSince != 30_000 || a.FirstAtMs != start {
		t.Fatalf("app_a: %+v", a)
	}
	if b := got["app_b"]; b.Viewer != 1 || b.Anonymous != 0 || b.FirstMsSince != 20_000 || b.FirstAtMs != start+10_000 {
		t.Fatalf("app_b: %+v", b)
	}
	// A new period: nothing until the next visit; an undelivered snapshot goes back, keeping its first visit.
	if again := tr.SnapshotVisits(); len(again) != 0 {
		t.Fatalf("visits counted twice: %+v", again)
	}
	c.t = c.t.Add(5 * time.Second)
	tr.Visit("app_a", Viewer)
	tr.RequeueVisits(got)
	merged := tr.SnapshotVisits()["app_a"]
	if merged.Viewer != 2 || merged.Anonymous != 1 || merged.FirstMsSince != 35_000 || merged.FirstAtMs != start {
		t.Fatalf("requeued: %+v", merged)
	}
	// Visits aren't requests: they don't list an app for sleep decisions.
	if apps := tr.Snapshot(); len(apps) != 0 {
		t.Fatalf("visits listed apps: %+v", apps)
	}
}

func TestReportsCarryVisitsAndAnUndeliveredReportKeepsThem(t *testing.T) {
	var got []map[string]any
	status := http.StatusConflict
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		got = append(got, body)
		w.WriteHeader(status)
	}))
	defer cp.Close()
	tr := NewTracker()
	before := time.Now().UnixMilli()
	tr.Visit("app_a", Viewer)
	after := time.Now().UnixMilli()
	r := &Reporter{ControlPlaneURL: cp.URL, EnvID: "e", TaskARN: "arn", Tracker: tr}
	if err := r.Send(context.Background(), false); err == nil {
		t.Fatal("a 409 must be an error")
	}
	status = http.StatusNoContent
	if err := r.Send(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	if err := r.Send(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	for i, want := range []float64{1, 1} {
		visits, _ := got[i]["visits"].(map[string]any)
		a, _ := visits["app_a"].(map[string]any)
		if a["viewer"] != want {
			t.Fatalf("report %d: %+v", i, got[i])
		}
		// The visit's own time, in Unix ms (UTC), in the undelivered report and the one that carried it again.
		at, ok := a["first_at_ms"].(float64)
		if !ok || int64(at) < before || int64(at) > after {
			t.Fatalf("report %d: first_at_ms %v not in [%d, %d]", i, a["first_at_ms"], before, after)
		}
		if _, ok := a["first_ms_since"].(float64); !ok {
			t.Fatalf("report %d: no first_ms_since for older control planes: %+v", i, a)
		}
	}
	if _, ok := got[2]["visits"]; ok {
		t.Fatalf("delivered visits sent again: %+v", got[2])
	}
}
