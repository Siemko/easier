package sync

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	"github.com/Siemko/easier/services/iap/internal/state"
)

func TestStreamOnceAppliesEvents(t *testing.T) {
	var gotAuth, gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotPath = r.URL.Path
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "event: snapshot\n")
		fmt.Fprint(w, `data: {"env_id":"env_1","routes":[{"app_id":"app_1","hostname":"one.example.com"}],"acls":[],"revoked_users":{}}`+"\n\n")
		fmt.Fprint(w, ": keepalive\n\n")
		fmt.Fprint(w, "event: route.upsert\n")
		fmt.Fprint(w, `data: {"type":"route.upsert","route":{"app_id":"app_2","hostname":"two.example.com"}}`+"\n\n")
		fmt.Fprint(w, "event: connector.upsert\n")
		fmt.Fprint(w, `data: {"type":"connector.upsert","connector":{"name":"gh","target_base_url":"https://api.github.com"}}`+"\n\n")
	}))
	defer srv.Close()

	store := state.NewStore()
	connected, err := streamOnce(context.Background(), srv.URL+"/", "env_1", "tok", store)
	if err != nil || !connected {
		t.Fatalf("streamOnce: connected=%v err=%v", connected, err)
	}
	if gotAuth != "Bearer tok" || gotPath != "/v1/dataplane/environments/env_1/stream" {
		t.Fatalf("unexpected request auth=%q path=%q", gotAuth, gotPath)
	}
	if _, ok := store.RouteForHost("one.example.com"); !ok {
		t.Fatal("snapshot route not applied")
	}
	if _, ok := store.RouteForHost("two.example.com"); !ok {
		t.Fatal("route.upsert not applied")
	}
	if _, ok := store.ConnectorByName("gh"); !ok {
		t.Fatal("connector.upsert not applied")
	}
}

func TestStreamOnceReportsNotConnectedOnBadStatus(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "nope", http.StatusUnauthorized)
	}))
	defer srv.Close()

	connected, err := streamOnce(context.Background(), srv.URL, "env_1", "", state.NewStore())
	if connected || err == nil {
		t.Fatalf("expected not connected with error, got connected=%v err=%v", connected, err)
	}
}

func TestRunLoopResetsBackoffAfterSuccessfulConnection(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Results of successive connection attempts: three failures, one stream
	// that connected and later dropped, then failures again.
	attempts := []bool{false, false, false, true, false, false}
	var waits []time.Duration
	i := 0
	connect := func(context.Context) (bool, error) {
		ok := attempts[i]
		i++
		return ok, errors.New("disconnected")
	}
	wait := func(_ context.Context, d time.Duration) bool {
		waits = append(waits, d)
		if len(waits) == len(attempts) {
			cancel()
			return false
		}
		return true
	}

	runLoop(ctx, connect, wait)

	want := []time.Duration{
		initialBackoff,
		2 * initialBackoff,
		4 * initialBackoff,
		initialBackoff, // reset after the connected attempt
		2 * initialBackoff,
		4 * initialBackoff,
	}
	if !reflect.DeepEqual(waits, want) {
		t.Fatalf("backoff sequence = %v, want %v", waits, want)
	}
}
