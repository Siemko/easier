package proxy

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Siemko/easier/services/iap/internal/state"
)

type logLines struct {
	mu    sync.Mutex
	lines []string
}

func (l *logLines) logf(format string, args ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lines = append(l.lines, fmt.Sprintf(format, args...))
}

func (l *logLines) matching(substr string) []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	var out []string
	for _, line := range l.lines {
		if strings.Contains(line, substr) {
			out = append(out, line)
		}
	}
	return out
}

func upsertContainerState(t *testing.T, srv *Server, containerState string) {
	t.Helper()
	raw, _ := json.Marshal(map[string]any{"route": map[string]any{
		"app_id": "app_c", "slug": "c-app", "hostname": "c-app.localhost", "runtime_tier": "container",
		"active_release_id": "rel_1", "db_engine": "sqlite", "state": "active",
		"container_host": "127.0.0.1:1", "container_state": containerState, "serving_token": "tok1",
	}})
	if err := srv.store.ApplyEvent("route.upsert", raw); err != nil {
		t.Fatal(err)
	}
}

// A dial failing right after the route became running (the control plane marked the app running before the IAP could
// reach its task) is logged once per transition to running; the request gets the restarting page either way.
func TestEarlyDialFailureLoggedOncePerRunningTransition(t *testing.T) {
	srv := containerServer(t, "127.0.0.1:1", "asleep")
	logs := &logLines{}
	srv.logf = logs.logf
	const line = "failed 0 s after the route became running; served the restarting page"

	upsertContainerState(t, srv, "running")
	for i := 0; i < 3; i++ {
		rec := send(srv, http.MethodGet, "/", nil)
		if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "restarting") {
			t.Fatalf("status %d body %q", rec.Code, rec.Body.String())
		}
	}
	got := logs.matching("container dial to app_c (127.0.0.1:1) " + line)
	if len(got) != 1 {
		t.Fatalf("early dial lines = %q, want one", logs.lines)
	}

	// The next wake: logged again.
	upsertContainerState(t, srv, "asleep")
	upsertContainerState(t, srv, "running")
	send(srv, http.MethodGet, "/", nil)
	if got := logs.matching(line); len(got) != 2 {
		t.Fatalf("early dial lines = %q, want two", logs.lines)
	}

	// Past the window: not an early failure.
	upsertContainerState(t, srv, "asleep")
	upsertContainerState(t, srv, "running")
	srv.now = func() time.Time { return time.Now().Add(earlyDialWindow + time.Second) }
	send(srv, http.MethodGet, "/", nil)
	if got := logs.matching("after the route became running"); len(got) != 2 {
		t.Fatalf("early dial lines = %q, want still two", logs.lines)
	}
}

func TestDialFailureOfRouteRunningSinceStartupNotLogged(t *testing.T) {
	srv := containerServer(t, "127.0.0.1:1", "running")
	logs := &logLines{}
	srv.logf = logs.logf
	rec := send(srv, http.MethodGet, "/", nil)
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "restarting") {
		t.Fatalf("status %d", rec.Code)
	}
	if got := logs.matching("after the route became running"); len(got) != 0 {
		t.Fatalf("logged %q for a route running since before the first snapshot", got)
	}
}

// Failures reported out of order (a slow request still holding an earlier route) don't log an older transition again.
func TestEarlyDialFailureOlderTransitionNotRelogged(t *testing.T) {
	srv := containerServer(t, "127.0.0.1:1", "asleep")
	logs := &logLines{}
	srv.logf = logs.logf
	base := time.Now()
	srv.now = func() time.Time { return base.Add(30 * time.Second) }
	older := state.RouteRecord{AppID: "app_c", ContainerHost: "127.0.0.1:1", RunningSince: base}
	newer := older
	newer.RunningSince = base.Add(10 * time.Second)
	dialErr := errors.New("connection refused")

	srv.noteEarlyDialFailure(older, dialErr)
	srv.noteEarlyDialFailure(newer, dialErr)
	srv.noteEarlyDialFailure(older, dialErr)
	srv.noteEarlyDialFailure(newer, dialErr)
	if got := logs.matching("after the route became running"); len(got) != 2 {
		t.Fatalf("early dial lines = %q, want two (one per transition)", got)
	}
}
