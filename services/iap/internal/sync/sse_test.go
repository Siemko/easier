package sync

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	gosync "sync"
	"testing"
	"time"

	"github.com/Siemko/easier/services/iap/internal/docs"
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
	connected, err := streamOnce(context.Background(), srv.URL+"/", "env_1", "tok", store, Options{})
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

func TestStreamOnceSendsTheTaskARNAndSignalsAcceptedStreams(t *testing.T) {
	var gotTask string
	status := http.StatusUnauthorized
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotTask = r.Header.Get("X-Easier-Iap-Task")
		w.WriteHeader(status)
	}))
	defer srv.Close()
	calls := 0
	opts := Options{TaskARN: "arn:aws:ecs:eu-west-1:1:task/c/abc", OnConnected: func() { calls++ }}
	if connected, _ := streamOnce(context.Background(), srv.URL, "env_1", "", state.NewStore(), opts); connected {
		t.Fatal("a refused stream isn't connected")
	}
	if gotTask != opts.TaskARN || calls != 0 {
		t.Fatalf("refused stream: task=%q calls=%d", gotTask, calls)
	}
	status = http.StatusOK
	if connected, _ := streamOnce(context.Background(), srv.URL, "env_1", "", state.NewStore(), opts); !connected {
		t.Fatal("not connected")
	}
	if calls != 1 {
		t.Fatalf("OnConnected ran %d times", calls)
	}
}

func TestARefusedTokenIsExplainedWithoutBeingLogged(t *testing.T) {
	const token = "edp_0123456789abcdef0123456789abcdef0123456789abcdef"
	for _, tc := range []struct {
		status int
		want   string
	}{
		{http.StatusUnauthorized, "unknown or revoked"},
		{http.StatusForbidden, "belongs to another"},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(tc.status)
		}))
		_, err := streamOnce(context.Background(), srv.URL, "env_1", token, state.NewStore(), Options{})
		srv.Close()
		if err == nil || !strings.Contains(err.Error(), tc.want) || strings.Contains(err.Error(), "edp_") {
			t.Fatalf("status %d: err = %v", tc.status, err)
		}
	}
}

func TestReconnectEndsTheStreamSoTheNextConnectionRegistersAgain(t *testing.T) {
	var mu gosync.Mutex
	connections := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		connections++
		mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		<-r.Context().Done() // a long-lived stream
	}))
	defer srv.Close()
	reconnect := make(chan struct{}, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go RunLoop(ctx, srv.URL, "env_1", "", state.NewStore(), Options{TaskARN: "arn", Reconnect: reconnect})
	count := func() int {
		mu.Lock()
		defer mu.Unlock()
		return connections
	}
	deadline := time.Now().Add(3 * time.Second)
	for count() < 1 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	reconnect <- struct{}{}
	for count() < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if count() != 2 {
		t.Fatalf("connections: %d", count())
	}
}

func TestStreamOnceReportsNotConnectedOnBadStatus(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "nope", http.StatusUnauthorized)
	}))
	defer srv.Close()

	connected, err := streamOnce(context.Background(), srv.URL, "env_1", "", state.NewStore(), Options{})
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

type countingSource struct {
	mu         gosync.Mutex
	app        map[string]int
	connectors int
}

func (c *countingSource) AppSecrets(_ context.Context, appID string) (map[string]string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.app[appID]++
	return map[string]string{"K": fmt.Sprint(c.app[appID])}, nil
}

func (c *countingSource) ConnectorSecrets(context.Context) (map[string]string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.connectors++
	return map[string]string{"gh": fmt.Sprint(c.connectors)}, nil
}

func TestStreamedEventsInvalidateSecretsCache(t *testing.T) {
	ctx := context.Background()
	src := &countingSource{app: map[string]int{}}
	cache := docs.NewCache(src, time.Hour)
	store := state.NewStore()
	store.SetSecretsInvalidator(cache)

	// Warm the cache, then stream events that must drop the cached copies.
	if _, err := cache.AppSecrets(ctx, "app_1"); err != nil {
		t.Fatal(err)
	}
	_, _ = cache.AppSecrets(ctx, "app_2")
	_, _ = cache.ConnectorSecrets(ctx)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "event: app.secrets\n")
		fmt.Fprint(w, `data: {"type":"app.secrets","app_id":"app_1"}`+"\n\n")
		fmt.Fprint(w, "event: connector.upsert\n")
		fmt.Fprint(w, `data: {"type":"connector.upsert","connector":{"name":"gh","target_base_url":"https://api.github.com"}}`+"\n\n")
	}))
	defer srv.Close()
	if _, err := streamOnce(ctx, srv.URL, "env_1", "", store, Options{}); err != nil {
		t.Fatal(err)
	}

	if m, _ := cache.AppSecrets(ctx, "app_1"); m["K"] != "2" {
		t.Fatalf("app.secrets should force a refetch of app_1, got %v", m)
	}
	if m, _ := cache.AppSecrets(ctx, "app_2"); m["K"] != "1" {
		t.Fatalf("app_2 should still be cached, got %v", m)
	}
	if m, _ := cache.ConnectorSecrets(ctx); m["gh"] != "2" {
		t.Fatalf("connector.upsert should force a refetch of connector secrets, got %v", m)
	}

	// A (re)connect snapshot may follow missed events: everything is refetched.
	if err := store.ApplyEvent("snapshot", []byte(`{"env_id":"env_1","routes":[],"acls":[],"revoked_users":{}}`)); err != nil {
		t.Fatal(err)
	}
	if m, _ := cache.AppSecrets(ctx, "app_2"); m["K"] != "2" {
		t.Fatalf("snapshot should invalidate app_2, got %v", m)
	}
}

// The control plane replays events buffered while it loaded the snapshot, and an older control plane could publish an
// ACL after a newer one: a stream's grant older than the revocation the IAP holds never restores access.
func TestStreamedStaleACLIsDropped(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "event: snapshot\n")
		fmt.Fprint(w, `data: {"env_id":"env_1","routes":[{"app_id":"app_1","hostname":"one.example.com","state":"active"}],"acls":[{"app_id":"app_1","visibility":"restricted","acl_epoch":3,"grants":[]}],"revoked_users":{}}`+"\n\n")
		// Replayed: bob's grant (epoch 2) committed before the snapshot was read; its revocation (3) is in it.
		fmt.Fprint(w, "id: 41\nevent: acl.upsert\n")
		fmt.Fprint(w, `data: {"type":"acl.upsert","acl":{"app_id":"app_1","visibility":"restricted","acl_epoch":2,"grants":[{"principal_type":"invite_email","principal_id":"bob@acme.com","role":"user"}]}}`+"\n\n")
		fmt.Fprint(w, "id: 42\nevent: acl.upsert\n")
		fmt.Fprint(w, `data: {"type":"acl.upsert","acl":{"app_id":"app_1","visibility":"restricted","acl_epoch":4,"grants":[{"principal_type":"invite_email","principal_id":"carol@acme.com","role":"user"}]}}`+"\n\n")
	}))
	defer srv.Close()

	store := state.NewStore()
	if _, err := streamOnce(context.Background(), srv.URL, "env_1", "", store, Options{}); err != nil {
		t.Fatal(err)
	}
	if got := store.EvaluateRole("app_1", "", "bob@acme.com", ""); got != "" {
		t.Fatalf("a replayed grant older than the snapshot restored access: role %q", got)
	}
	if got := store.EvaluateRole("app_1", "", "carol@acme.com", ""); got != "user" {
		t.Fatalf("a newer ACL must apply, got %q", got)
	}
}
