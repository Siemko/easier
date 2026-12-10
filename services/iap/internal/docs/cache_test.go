package docs

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeSource struct {
	mu         sync.Mutex
	apps       map[string]map[string]string
	connectors map[string]string
	err        error
	appCalls   map[string]int
	connCalls  int
	// gate, when set, blocks every fetch until it is closed.
	gate chan struct{}
}

func newFakeSource() *fakeSource {
	return &fakeSource{apps: map[string]map[string]string{}, connectors: map[string]string{}, appCalls: map[string]int{}}
}

func (f *fakeSource) AppSecrets(_ context.Context, appID string) (map[string]string, error) {
	f.mu.Lock()
	gate := f.gate
	f.appCalls[appID]++
	f.mu.Unlock()
	if gate != nil {
		<-gate
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return nil, f.err
	}
	return copyMap(f.apps[appID]), nil
}

func (f *fakeSource) ConnectorSecrets(_ context.Context) (map[string]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.connCalls++
	if f.err != nil {
		return nil, f.err
	}
	return copyMap(f.connectors), nil
}

func (f *fakeSource) set(mutate func(f *fakeSource)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	mutate(f)
}

func (f *fakeSource) calls(appID string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.appCalls[appID]
}

func copyMap(m map[string]string) map[string]string {
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

func newTestCache(src Source) (*Cache, *fakeClock) {
	clock := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	c := NewCache(src, 30*time.Second)
	c.now = clock.Now
	return c, clock
}

func mustAppSecret(t *testing.T, c *Cache, appID, key string) string {
	t.Helper()
	m, err := c.AppSecrets(context.Background(), appID)
	if err != nil {
		t.Fatalf("AppSecrets(%s): %v", appID, err)
	}
	return m[key]
}

func TestCacheServesWithinTTLAndRefetchesAfter(t *testing.T) {
	src := newFakeSource()
	src.apps["app_1"] = map[string]string{"K": "v1"}
	c, clock := newTestCache(src)

	if got := mustAppSecret(t, c, "app_1", "K"); got != "v1" {
		t.Fatalf("got %q", got)
	}
	src.set(func(f *fakeSource) { f.apps["app_1"] = map[string]string{"K": "v2"} })
	clock.Advance(29 * time.Second)
	if got := mustAppSecret(t, c, "app_1", "K"); got != "v1" {
		t.Fatalf("expected cached v1 within TTL, got %q", got)
	}
	if n := src.calls("app_1"); n != 1 {
		t.Fatalf("expected 1 fetch within TTL, got %d", n)
	}
	clock.Advance(2 * time.Second)
	if got := mustAppSecret(t, c, "app_1", "K"); got != "v2" {
		t.Fatalf("expected v2 after TTL, got %q", got)
	}
}

func TestCacheInvalidation(t *testing.T) {
	src := newFakeSource()
	src.apps["app_1"] = map[string]string{"K": "a1"}
	src.apps["app_2"] = map[string]string{"K": "b1"}
	src.connectors["gh"] = "c1"
	c, _ := newTestCache(src)
	ctx := context.Background()

	mustAppSecret(t, c, "app_1", "K")
	mustAppSecret(t, c, "app_2", "K")
	if _, err := c.ConnectorSecrets(ctx); err != nil {
		t.Fatal(err)
	}
	src.set(func(f *fakeSource) {
		f.apps["app_1"] = map[string]string{"K": "a2"}
		f.apps["app_2"] = map[string]string{"K": "b2"}
		f.connectors["gh"] = "c2"
	})

	c.InvalidateApp("app_1")
	if got := mustAppSecret(t, c, "app_1", "K"); got != "a2" {
		t.Fatalf("expected app_1 refetched after invalidation, got %q", got)
	}
	if got := mustAppSecret(t, c, "app_2", "K"); got != "b1" {
		t.Fatalf("app_2 must stay cached, got %q", got)
	}

	c.InvalidateConnectors()
	if m, _ := c.ConnectorSecrets(ctx); m["gh"] != "c2" {
		t.Fatalf("expected connectors refetched, got %v", m)
	}

	c.InvalidateAll()
	if got := mustAppSecret(t, c, "app_2", "K"); got != "b2" {
		t.Fatalf("expected app_2 refetched after InvalidateAll, got %q", got)
	}
}

func TestCacheServesStaleOnErrorAndFailsClosedWithoutCopy(t *testing.T) {
	src := newFakeSource()
	src.apps["app_1"] = map[string]string{"K": "v1"}
	c, clock := newTestCache(src)

	mustAppSecret(t, c, "app_1", "K")
	src.set(func(f *fakeSource) { f.err = errors.New("s3 down") })
	clock.Advance(time.Minute)
	if got := mustAppSecret(t, c, "app_1", "K"); got != "v1" {
		t.Fatalf("expected stale v1 on fetch error, got %q", got)
	}
	c.InvalidateApp("app_1")
	if got := mustAppSecret(t, c, "app_1", "K"); got != "v1" {
		t.Fatalf("expected stale v1 after invalidation + fetch error, got %q", got)
	}

	if _, err := c.AppSecrets(context.Background(), "app_never_seen"); err == nil {
		t.Fatal("expected error when no copy is cached")
	}
	if _, err := c.ConnectorSecrets(context.Background()); err == nil {
		t.Fatal("expected connector error when no copy is cached")
	}

	src.set(func(f *fakeSource) { f.err = nil; f.apps["app_1"] = map[string]string{"K": "v2"} })
	clock.Advance(staleRetryAfter)
	if got := mustAppSecret(t, c, "app_1", "K"); got != "v2" {
		t.Fatalf("expected recovery to v2, got %q", got)
	}
}

func TestCacheBacksOffAfterFailedRefresh(t *testing.T) {
	src := newFakeSource()
	src.apps["app_1"] = map[string]string{"K": "v1"}
	c, clock := newTestCache(src)

	mustAppSecret(t, c, "app_1", "K")
	src.set(func(f *fakeSource) { f.err = errors.New("s3 down") })
	clock.Advance(time.Minute)
	mustAppSecret(t, c, "app_1", "K") // failed refresh, stale copy served
	for i := 0; i < 5; i++ {
		mustAppSecret(t, c, "app_1", "K")
	}
	if got := src.calls("app_1"); got != 2 {
		t.Fatalf("expected no refetch during the backoff window (2 calls), got %d", got)
	}
	clock.Advance(staleRetryAfter)
	mustAppSecret(t, c, "app_1", "K")
	if got := src.calls("app_1"); got != 3 {
		t.Fatalf("expected a retry after the backoff window (3 calls), got %d", got)
	}
}

func TestCacheDedupesConcurrentMisses(t *testing.T) {
	src := newFakeSource()
	src.apps["app_1"] = map[string]string{"K": "v1"}
	gate := make(chan struct{})
	src.gate = gate
	c, _ := newTestCache(src)

	const callers = 50
	var wg sync.WaitGroup
	var wrong atomic.Int32
	for range callers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			m, err := c.AppSecrets(context.Background(), "app_1")
			if err != nil || m["K"] != "v1" {
				wrong.Add(1)
			}
		}()
	}
	deadline := time.Now().Add(2 * time.Second)
	for src.calls("app_1") == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(20 * time.Millisecond) // let the remaining callers pile up behind the in-flight fetch
	close(gate)
	wg.Wait()

	if n := src.calls("app_1"); n != 1 {
		t.Fatalf("expected a single fetch for %d concurrent misses, got %d", callers, n)
	}
	if wrong.Load() != 0 {
		t.Fatalf("%d callers got a wrong result", wrong.Load())
	}
}

func TestCacheDoesNotCacheFetchStartedBeforeInvalidation(t *testing.T) {
	src := newFakeSource()
	src.apps["app_1"] = map[string]string{"K": "old"}
	gate := make(chan struct{})
	src.gate = gate
	c, _ := newTestCache(src)

	first := make(chan string, 1)
	go func() {
		m, _ := c.AppSecrets(context.Background(), "app_1")
		first <- m["K"]
	}()
	deadline := time.Now().Add(2 * time.Second)
	for src.calls("app_1") == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}

	// The control plane writes "new" and broadcasts app.secrets while the old fetch is in flight.
	c.InvalidateApp("app_1")
	close(gate)
	if got := <-first; got != "old" {
		t.Fatalf("in-flight caller should get its fetch result, got %q", got)
	}
	src.set(func(f *fakeSource) { f.gate = nil; f.apps["app_1"] = map[string]string{"K": "new"} })
	if got := mustAppSecret(t, c, "app_1", "K"); got != "new" {
		t.Fatalf("expected a fresh fetch after invalidation, got %q", got)
	}
}

func TestCacheCallerCancellationDoesNotPoisonOthers(t *testing.T) {
	src := newFakeSource()
	src.apps["app_1"] = map[string]string{"K": "v1"}
	gate := make(chan struct{})
	src.gate = gate
	c, _ := newTestCache(src)

	ctx, cancel := context.WithCancel(context.Background())
	cancelled := make(chan error, 1)
	go func() {
		_, err := c.AppSecrets(ctx, "app_1")
		cancelled <- err
	}()
	deadline := time.Now().Add(2 * time.Second)
	for src.calls("app_1") == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	cancel()
	if err := <-cancelled; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	close(gate)
	if got := mustAppSecret(t, c, "app_1", "K"); got != "v1" {
		t.Fatalf("got %q", got)
	}
	if n := src.calls("app_1"); n != 1 {
		t.Fatalf("expected the detached fetch to be reused, got %d fetches", n)
	}
}
