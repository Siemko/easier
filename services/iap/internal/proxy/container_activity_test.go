package proxy

import (
	"bufio"
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/Siemko/easier/services/iap/internal/activity"
	iapcrypto "github.com/Siemko/easier/services/iap/internal/crypto"
	"github.com/Siemko/easier/services/iap/internal/state"
)

func trackedContainerServer(t *testing.T, host string) (*Server, *activity.Tracker) {
	t.Helper()
	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID: "test",
		Routes: []state.RouteRecord{{
			AppID: "app_c", Slug: "c-app", Hostname: "c-app.localhost", RuntimeTier: "container",
			ActiveReleaseID: "rel_1", DBEngine: "sqlite", State: "active",
			ContainerHost: host, ContainerState: "running", ServingToken: "tok1",
		}},
		ACLs: []state.ACLRecord{{AppID: "app_c", Visibility: "public"}},
	})
	kr, _ := iapcrypto.NewKeyring("test-key")
	tracker := activity.NewTracker()
	srv := NewServer(Config{EnvID: "test", Activity: tracker}, st, kr)
	t.Cleanup(srv.Close)
	return srv, tracker
}

func TestContainerRequestsAreActivityButEasierPathsAreNot(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("ok")) }))
	defer up.Close()
	srv, tracker := trackedContainerServer(t, strings.TrimPrefix(up.URL, "http://"))

	if got := send(srv, http.MethodGet, "/__easier/status", nil); got.Code == 0 {
		t.Fatal("no answer")
	}
	if snap := tracker.Snapshot(); len(snap) != 0 {
		t.Fatalf("an /__easier/ path counted: %+v", snap)
	}
	// An anonymous visitor of a public app: activity, but not authenticated; a page load and an API call.
	if got := send(srv, http.MethodGet, "/", http.Header{"Accept": {"text/html"}}); got.Code != http.StatusOK {
		t.Fatalf("GET / answered %d", got.Code)
	}
	if got := send(srv, http.MethodPost, "/api", nil); got.Code != http.StatusOK {
		t.Fatalf("POST /api answered %d", got.Code)
	}
	a, ok := tracker.Snapshot()["app_c"]
	if !ok || a.InFlight != 0 || a.MsSinceLastAuthenticatedRequest != nil ||
		a.Requests[activity.Browser] != 1 || a.Requests[activity.API] != 1 {
		t.Fatalf("after anonymous requests: %+v (listed %v)", a, ok)
	}
	// Cron, webhook and session requests reach dispatchApp as authenticated.
	route, _ := srv.store.RouteForHost("c-app.localhost")
	rec := httptest.NewRecorder()
	srv.dispatchApp(rec, httptest.NewRequest(http.MethodPost, "http://c-app.localhost/cron", nil), route, activity.Cron, true)
	if a := tracker.Snapshot()["app_c"]; a.MsSinceLastAuthenticatedRequest == nil {
		t.Fatalf("after an authenticated request: %+v", a)
	}
}

func TestPagesOfAContainerAppThatIsntServingStillCountAsRequests(t *testing.T) {
	srv, tracker := trackedContainerServer(t, "127.0.0.1:1")
	route, _ := srv.store.RouteForHost("c-app.localhost")
	route.ContainerState = "updating"
	srv.dispatchApp(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "http://c-app.localhost/", nil), route, activity.API, false)
	if _, ok := tracker.Snapshot()["app_c"]; !ok {
		t.Fatal("a request to an updating app is still someone using it")
	}
}

// A WebSocket (an upgraded connection) is in flight until it closes.
func TestUpgradedConnectionsAreInFlightUntilClosed(t *testing.T) {
	closed := make(chan struct{})
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, brw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = brw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
		_ = brw.Flush()
		_, _ = brw.ReadByte() // until the client closes
		close(closed)
	}))
	defer up.Close()
	srv, tracker := trackedContainerServer(t, strings.TrimPrefix(up.URL, "http://"))
	iap := httptest.NewServer(srv)
	defer iap.Close()

	conn, err := net.Dial("tcp", strings.TrimPrefix(iap.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	_, _ = conn.Write([]byte("GET /ws HTTP/1.1\r\nHost: c-app.localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"))
	res, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil || res.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("upgrade: %v %v", res, err)
	}
	time.Sleep(100 * time.Millisecond)
	if a := tracker.Snapshot()["app_c"]; a.InFlight != 1 {
		t.Fatalf("open WebSocket: %+v", a)
	}
	// The HTTP server's Shutdown doesn't wait for hijacked connections: the WebSocket is still in flight after it.
	shutdownCtx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	iap.Config.SetKeepAlivesEnabled(false)
	if err := iap.Config.Shutdown(shutdownCtx); err != nil {
		t.Fatalf("shutdown: %v", err)
	}
	if n := tracker.InFlight(); n != 1 {
		t.Fatalf("in flight after Shutdown: %d", n)
	}
	_ = conn.Close()
	<-closed
	deadline := time.Now().Add(2 * time.Second)
	for tracker.Snapshot()["app_c"].InFlight != 0 {
		if time.Now().After(deadline) {
			t.Fatalf("still in flight after close: %+v", tracker.Snapshot()["app_c"])
		}
		time.Sleep(10 * time.Millisecond)
	}
}
