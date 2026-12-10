package activity

import (
	"context"
	"encoding/json"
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
	done := tr.Begin("app_a", false)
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
	tr.Begin("app_a", true)()
	c.t = c.t.Add(time.Minute)
	tr.Begin("app_a", false)()
	c.t = c.t.Add(time.Minute)
	got := tr.Snapshot()["app_a"]
	if got.MsSinceLastRequest != 60_000 || got.MsSinceLastAuthenticatedRequest == nil ||
		*got.MsSinceLastAuthenticatedRequest != 120_000 {
		t.Fatalf("snapshot: %+v", got)
	}
}

func TestSnapshotListsAppsOfTheLastTwoIdleWindowsOrInFlight(t *testing.T) {
	tr, c := newTestTracker()
	tr.Begin("old", true)()
	tr.Begin("open", false) // e.g. a WebSocket open for hours
	c.t = c.t.Add(Window - time.Second)
	tr.Begin("recent", false)()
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
	tr.Begin("app_a", true)()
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
		if rep.TaskARN != r.TaskARN || rep.Apps["app_a"].MsSinceLastAuthenticatedRequest == nil {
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
