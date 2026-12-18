package proxy

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Siemko/easier/services/iap/internal/state"
)

// ---- `;params` can't turn a segment into a dot segment after validation ----

// A segment like `..;x` isn't a dot segment to the plain check, but Tomcat, Spring and Python's urlparse strip the
// parameters before resolving, and read it as `..`. Refused for every app, gated or not, in every encoding.
func TestParamStrippedDotSegmentsAreRefused(t *testing.T) {
	bad := []string{
		"/api/..;x/admin", "/api/.;x/b", "/;x", "/..;x", "/.;x/hooks/stripe", "/hooks/..;x/stripe", "/hooks/;x/stripe",
		"/a/b/..;", "/a/..;x=1;y=2/b", "/a/;x",
		"/a/%2e%2e;x/b", "/a/%2e%2e%3bx/b", "/a/..%3Bx", "/a/%252e%252e%253Bx/b", "/a/%2e;x/b", "/a/%3bx/b",
	}
	fine := []string{"/a;x/b", "/a/b;v=1", "/v1.2;x", "/a/..b;x", "/a/b..;x", "/a/...;x", "/a/.x;y", "/hooks;x", "/.well-known/x;y"}
	for tier, build := range tierFixtures(t) {
		t.Run(tier+" with gates", func(t *testing.T) {
			for _, p := range bad {
				l, be, host := build()
				if rec := l.do(newReq(http.MethodGet, host, p, "")); rec.Code != http.StatusBadRequest {
					t.Errorf("%q: got %d, want 400", p, rec.Code)
				}
				if len(be.seen()) != 0 {
					t.Errorf("%q reached the app", p)
				}
			}
		})
		t.Run(tier+" without gates", func(t *testing.T) {
			for _, p := range bad {
				l, be, host := ungatedFixture(t, tier)
				if rec := l.do(newReq(http.MethodGet, host, p, "")); rec.Code != http.StatusBadRequest {
					t.Errorf("%q: got %d, want 400", p, rec.Code)
				}
				if len(be.seen()) != 0 {
					t.Errorf("%q reached the app", p)
				}
			}
			for _, p := range fine {
				l, be, host := ungatedFixture(t, tier)
				if rec := l.do(newReq(http.MethodGet, host, p, "")); rec.Code != http.StatusOK || len(be.seen()) != 1 {
					t.Errorf("%q: got %d, reached the app %d times; want 200 and 1", p, rec.Code, len(be.seen()))
				}
			}
		})
	}
}

func TestCanonicalPathRefusesParamStrippedDotSegments(t *testing.T) {
	for _, p := range []string{"/..;x", "/a/.;x", "/;x", "/a/%2e%2e%3Bx", "/a/%252e%252e%253bx/b"} {
		if _, err := canonicalPath(p, false); err == nil {
			t.Errorf("%q was accepted", p)
		}
	}
	for _, p := range []string{"/a;x", "/a;x/b", "//a", "/a//b", "/", "/a/..b;x"} {
		if _, err := canonicalPath(p, false); err != nil {
			t.Errorf("%q was refused: %v", p, err)
		}
	}
}

// ---- An exactly configured gate path wins over a parent gate's near-miss check ----

// nestedFixture is a public app of the tier with POST-only webhooks on /hooks and on /hooks/stripe (no crons): the
// second is under the first.
func nestedFixture(t *testing.T, tier string) (*launch, backend, string) {
	t.Helper()
	wh, _ := hookRules()
	rules := []state.WebhookRule{
		{Path: "/hooks", Methods: []string{"POST"}, Verify: wh[0].Verify},
		{Path: "/hooks/stripe", Methods: []string{"POST"}, Verify: wh[0].Verify},
	}
	if tier == "lambda" {
		lam := newLambdaRecorder()
		route := lambdaRoute("app_l", "l-app.localhost")
		route.Webhooks, route.Crons = rules, nil
		return newLaunch(t, Config{}, lam, []state.RouteRecord{route}, []state.ACLRecord{acl("app_l", "public")}), lam, "l-app.localhost"
	}
	c := newContainerRecorder(t)
	route := containerRoute("app_c", "c-app.localhost", c.srv.Listener.Addr().String())
	route.Webhooks, route.Crons = rules, nil
	return newLaunch(t, Config{}, nil, []state.RouteRecord{route}, []state.ACLRecord{acl("app_c", "public")}), c, "c-app.localhost"
}

// With POST-only webhooks on /hooks and /hooks/stripe, the provider's unsigned GET handshake of /hooks/stripe was
// refused as a path "under" /hooks.
func TestHandshakeOfANestedGateIsServed(t *testing.T) {
	for _, tier := range []string{"lambda", "container"} {
		t.Run(tier, func(t *testing.T) {
			served := []string{"/hooks/stripe?hub.challenge=42", "/hooks/stripe", "/hooks?hub.challenge=42", "/hooks"}
			for _, target := range served {
				l, be, host := nestedFixture(t, tier)
				if rec := l.do(newReq(http.MethodGet, host, target, "")); rec.Code != http.StatusOK {
					t.Errorf("GET %s: got %d %q, want 200", target, rec.Code, rec.Body.String())
				}
				if len(be.seen()) != 1 {
					t.Errorf("GET %s didn't reach the app", target)
				}
			}
			// Everything else under a gate is still reserved, near misses of the exact one included.
			refused := []string{
				"/hooks/other", "/hooks/stripe/sub", "/hooks/stripe;v=1", "/hooks/stripe.json", "/hooks;v=1/stripe",
				"/hooks/Stripe", "/hooks/stripe/", "/hooks/stripe%2Ejson",
			}
			for _, target := range refused {
				l, be, host := nestedFixture(t, tier)
				if rec := l.do(newReq(http.MethodGet, host, target, "")); rec.Code != http.StatusBadRequest {
					t.Errorf("GET %s: got %d, want 400", target, rec.Code)
				}
				if len(be.seen()) != 0 {
					t.Errorf("GET %s reached the app", target)
				}
			}
			// The gates themselves are unchanged: a signed POST passes, an unsigned one doesn't, DELETE is a 405.
			l, be, host := nestedFixture(t, tier)
			post := newReq(http.MethodPost, host, "/hooks/stripe", `{"x":1}`)
			post.Header.Set("X-Hub-Signature-256", hmacSig(`{"x":1}`))
			if rec := l.do(post); rec.Code != http.StatusOK {
				t.Errorf("signed POST: got %d", rec.Code)
			}
			if rec := l.do(newReq(http.MethodPost, host, "/hooks/stripe", `{"x":1}`)); rec.Code != http.StatusUnauthorized {
				t.Errorf("unsigned POST: got %d, want 401", rec.Code)
			}
			if rec := l.do(newReq(http.MethodDelete, host, "/hooks/stripe", "")); rec.Code != http.StatusMethodNotAllowed {
				t.Errorf("DELETE: got %d, want 405", rec.Code)
			}
			if len(be.seen()) != 1 {
				t.Errorf("%d requests reached the app, want just the signed POST", len(be.seen()))
			}
		})
	}
}

func TestNearMissIsNeverRaisedForAnExactGateKey(t *testing.T) {
	keys := []string{"/hooks", "/hooks/stripe"}
	for canon, want := range map[string]bool{
		"/hooks": false, "/hooks/stripe": false, "/hooks/other": true, "/hooks/stripe/x": true, "/hooks;x": true,
		"/hooks/stripe;x": true, "/hooksx": false, "/other": false,
	} {
		if got := nearMiss(canon, keys); got != want {
			t.Errorf("nearMiss(%q) = %v, want %v", canon, got, want)
		}
	}
}

// ---- Per-owner shares of the byte pools ----

func TestByteBudgetSharesPerOwner(t *testing.T) {
	b := newByteBudget("request", 100, 40, 50)
	steps := []struct {
		app, owner string
		n          int64
		want       error
	}{
		{"a1", "o", 30, nil},
		{"a2", "o", 20, nil},              // the owner is at 50
		{"a3", "o", 1, errBodyOwnerShare}, // a third app of the same owner: past the owner's share
		{"a1", "o", 11, errBodyAppShare},  // the app's own share first
		{"b1", "p", 40, nil},              // another owner is unaffected (90 of 100 held)
		{"b2", "p", 10, nil},              // the owner is at 50, the pool at 100
		{"c1", "q", 1, errBodyBudget},     // the pool is full for everyone
		{"b2", "p", 1, errBodyOwnerShare}, // owner share before global
		{"b1", "p", 1, errBodyAppShare},   // app share before owner share
	}
	for i, s := range steps {
		if got := b.reserve(s.app, s.owner, s.n); !errors.Is(got, s.want) && got != s.want {
			t.Fatalf("step %d: reserve(%s, %s, %d) = %v, want %v", i, s.app, s.owner, s.n, got, s.want)
		}
	}
	if got := b.inUseByOwner("o"); got != 50 {
		t.Errorf("owner o holds %d, want 50", got)
	}
	b.release("a1", "o", 30)
	b.release("a2", "o", 20)
	if got := b.reserve("a3", "o", 5); got != nil {
		t.Errorf("after the owner's holds were released: %v", got)
	}
	b.release("a3", "o", 5)
	b.release("b1", "p", 40)
	b.release("b2", "p", 10)
	if b.inUse() != 0 || b.inUseByOwner("o") != 0 || b.inUseByOwner("p") != 0 || len(b.perApp) != 0 || len(b.perOwner) != 0 {
		t.Errorf("leaked: used %d, %d apps, %d owners", b.inUse(), len(b.perApp), len(b.perOwner))
	}
	// Turned off, as the per-app share is.
	off := newByteBudget("response", 100, 0, -1)
	for i := 0; i < 10; i++ {
		if err := off.reserve(fmt.Sprintf("a%d", i), "o", 10); err != nil {
			t.Fatalf("with no shares: %v", err)
		}
	}
}

// capturedLog collects a server's log lines.
type capturedLog struct {
	mu    sync.Mutex
	lines []string
}

func (c *capturedLog) logf(format string, args ...any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.lines = append(c.lines, fmt.Sprintf(format, args...))
}

func (c *capturedLog) with(substr string) []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []string
	for _, l := range c.lines {
		if strings.Contains(l, substr) {
			out = append(out, l)
		}
	}
	return out
}

func (c *capturedLog) capture(s *Server) *capturedLog {
	s.logf = c.logf
	return c
}

// ownerApps is n public Lambda apps of one owner, named <prefix>1…<prefix>n, with hosts <name>.localhost.
func ownerApps(prefix, owner string, n int) ([]state.RouteRecord, []state.ACLRecord) {
	var routes []state.RouteRecord
	var acls []state.ACLRecord
	for i := 1; i <= n; i++ {
		id := fmt.Sprintf("%s%d", prefix, i)
		r := lambdaRoute(id, id+".localhost")
		r.OwnerEmail = owner
		routes = append(routes, r)
		acls = append(acls, acl(id, "public"))
	}
	return routes, acls
}

// One owner with four apps filled the request pool with stalled uploads (they hold no slots), one app's share at a
// time, and every other owner's Lambda requests were refused 503. The owner's share (half of the pool) stops it: the
// owner's own next upload is a 429, and another owner's request is invoked.
func TestOneOwnersAppsCantFillTheRequestPool(t *testing.T) {
	xr, xa := ownerApps("x", "mallory@evil.test", 4)
	yr, ya := ownerApps("y", "alice@acme.com", 1)
	lam := newLambdaRecorder()
	l := newLaunch(t, Config{RequestBufferBytes: 8 << 20}, lam, append(xr, yr...), append(xa, ya...)) // app 40%, owner 50%
	logs := (&capturedLog{}).capture(l.srv)
	if l.srv.requests.ownerMax != 4<<20 || l.srv.requests.appMax != 8<<20*40/100 {
		t.Fatalf("shares: owner %d, app %d", l.srv.requests.ownerMax, l.srv.requests.appMax)
	}

	var writers []*io.PipeWriter
	t.Cleanup(func() {
		for _, pw := range writers {
			pw.Close()
		}
	})
	for i := 0; i < 8; i++ { // 8 × a 512 KiB buffer = 4 MiB: two per app, under each app's 3.2 MiB
		pr, pw := io.Pipe()
		writers = append(writers, pw)
		req := httptest.NewRequest(http.MethodPost, fmt.Sprintf("http://x%d.localhost/upload", 1+i%4), pr)
		req.ContentLength = -1
		l.doAsync(req)
		go func() { _, _ = pw.Write([]byte(strings.Repeat("u", 300_000))) }()
	}
	waitFor(t, "the owner's stalled uploads holding its share", func() bool { return l.srv.requests.inUseByOwner("owner:mallory@evil.test") == 8*(512<<10) })

	before := len(lam.seen())
	over := l.do(newReq(http.MethodPost, "x1.localhost", "/upload", "x"))
	if over.Code != http.StatusTooManyRequests || over.Header().Get("Retry-After") == "" || over.Header().Get(undeliveredHeader) != "1" {
		t.Fatalf("the owner over its share: got %d %v, want 429 before invoking", over.Code, over.Header())
	}
	if !strings.Contains(over.Body.String(), "owner") {
		t.Errorf("the 429 doesn't say whose share it is: %q", over.Body.String())
	}
	if len(lam.seen()) != before {
		t.Error("a request over the owner's share was invoked")
	}
	// Another owner's upload and GET are served: half of the pool is theirs.
	if rec := l.do(newReq(http.MethodPost, "y1.localhost", "/upload", strings.Repeat("y", 500_000))); rec.Code != http.StatusOK {
		t.Fatalf("another owner's upload: got %d %q, want 200", rec.Code, rec.Body.String())
	}
	if rec := l.do(newReq(http.MethodGet, "y1.localhost", "/page", "")); rec.Code != http.StatusOK {
		t.Fatalf("another owner's GET: got %d, want 200", rec.Code)
	}

	// The refusal is logged with its cause and who holds the pool, once however many there are.
	for i := 0; i < 5; i++ {
		l.do(newReq(http.MethodPost, "x2.localhost", "/upload", "x"))
	}
	lines := logs.with("request owner share of pool")
	if len(lines) != 2 { // x1's and x2's: one line per cause and app
		t.Fatalf("%d log lines for the refusals, want 2 (one per app): %q", len(lines), lines)
	}
	for _, want := range []string{"refused 429", "owner=" + logOwner("owner:mallory@evil.test"), "top owner " + logOwner("owner:mallory@evil.test") + " 4 MiB", "top app x1 1 MiB"} {
		if !strings.Contains(lines[0], want) {
			t.Errorf("log line lacks %q: %s", want, lines[0])
		}
	}
}

// The same for the response pool: four apps of one owner returning 1 MiB each (3 MiB held while written) take no more
// than the owner's half of the pool, so another owner's response is never the one that doesn't fit.
func TestOneOwnersAppsCantFillTheResponsePool(t *testing.T) {
	gate := make(chan struct{})
	client, _ := sdkLambdaServer(t, 1<<20, gate)
	xr, xa := ownerApps("x", "mallory@evil.test", 8)
	yr, ya := ownerApps("y", "alice@acme.com", 1)
	const pool = 24 << 20
	l := newLaunch(t, Config{ResponseBufferBytes: pool, ResponseBufferAppPercent: noShare, ResponseBufferOwnerPercent: 50}, nil, append(xr, yr...), append(xa, ya...))
	l.srv.cfg.LambdaClient = client
	logs := (&capturedLog{}).capture(l.srv)

	var chans []<-chan *httptest.ResponseRecorder
	for i := 1; i <= 8; i++ {
		chans = append(chans, l.doAsync(newReq(http.MethodGet, fmt.Sprintf("x%d.localhost", i), "/", "")))
	}
	victim := l.doAsync(newReq(http.MethodGet, "y1.localhost", "/", ""))
	waitFor(t, "all invocations running", func() bool { return l.srv.lambdaLimiter.count("") == 9 })

	var peak atomic.Int64
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			default:
				if v := l.srv.responses.inUseByOwner("owner:mallory@evil.test"); v > peak.Load() {
					peak.Store(v)
				}
			}
		}
	}()
	close(gate)
	served, refused := 0, 0
	for _, ch := range chans {
		switch rec := result(t, ch); rec.Code {
		case http.StatusOK:
			served++
		case http.StatusServiceUnavailable:
			refused++
		default:
			t.Errorf("unexpected status %d", rec.Code)
		}
	}
	if rec := result(t, victim); rec.Code != http.StatusOK || rec.Body.Len() != 1<<20 {
		t.Errorf("the other owner's response: got %d with %d bytes, want 200 with 1 MiB", rec.Code, rec.Body.Len())
	}
	close(stop)
	<-done
	if peak.Load() > pool/2 {
		t.Errorf("one owner held %d bytes of the response pool, over its share of %d", peak.Load(), int64(pool/2))
	}
	// Whether any response is refused depends on how the eight reads overlap (on few cores they can run one after
	// another and all fit), so the test pins the bound above and the leak check below, not a refusal count. A refusal
	// that did happen must be logged.
	if refused > 0 {
		if lines := logs.with("response owner share of pool"); len(lines) == 0 {
			t.Errorf("%d refused but no log line for the owner-share refusals: %q", refused, logs.lines)
		}
	}
	_ = served
	if n := l.srv.responses.inUse(); n != 0 {
		t.Errorf("%d response bytes leaked", n)
	}
}

// ---- Refusals are logged: the cause and the app, rate-limited ----

// fakeClock is a settable clock for the refusal log's windows.
type fakeClock struct{ ns atomic.Int64 }

func (c *fakeClock) now() time.Time {
	return time.Unix(1_700_000_000, 0).Add(time.Duration(c.ns.Load()))
}
func (c *fakeClock) advance(d time.Duration) { c.ns.Add(int64(d)) }

func TestRefusalLogIsRateLimitedPerCauseAndApp(t *testing.T) {
	var log refusalLog
	clock := &fakeClock{}
	if _, ok := log.allow("cap\x00a", clock.now()); !ok {
		t.Fatal("the first refusal wasn't logged")
	}
	for i := 0; i < 3; i++ {
		if _, ok := log.allow("cap\x00a", clock.now()); ok {
			t.Fatal("a repeat inside the window was logged")
		}
	}
	if _, ok := log.allow("cap\x00b", clock.now()); !ok {
		t.Error("another app's refusal was suppressed")
	}
	if _, ok := log.allow("pool\x00a", clock.now()); !ok {
		t.Error("another cause's refusal was suppressed")
	}
	clock.advance(refusalLogEvery + time.Second)
	skipped, ok := log.allow("cap\x00a", clock.now())
	if !ok || skipped != 3 {
		t.Errorf("after the window: logged=%v, skipped=%d; want true and 3", ok, skipped)
	}
	// Bounded: more keys than the cap don't grow it without end.
	for i := 0; i < 3*refusalLogMaxKeys; i++ {
		log.allow(fmt.Sprintf("k%d", i), clock.now())
	}
	if n := len(log.last); n > refusalLogMaxKeys {
		t.Errorf("%d keys held, over %d", n, refusalLogMaxKeys)
	}
}

func TestCapRefusalsAreLoggedWithTheirCause(t *testing.T) {
	type tc struct {
		name, cause string
		cfg         Config
		status      int
		second      string // the host that is refused
	}
	cases := []tc{
		{"app cap", causeAppCap, Config{MaxInFlightPerApp: 1}, http.StatusTooManyRequests, "a.localhost"},
		{"owner cap", causeOwnerCap, Config{MaxInFlightPerOwner: 1, MaxInFlightPerApp: -1}, http.StatusTooManyRequests, "b.localhost"},
		{"task cap", causeTaskCap, Config{MaxLambdaInFlight: 1, MaxInFlightPerApp: -1}, http.StatusServiceUnavailable, "b.localhost"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			l, lam := twoLambdaApps(t, c.cfg)
			clock := &fakeClock{}
			l.srv.now = clock.now
			logs := (&capturedLog{}).capture(l.srv)
			gate := lam.gate("arn:app_a")
			first := l.doAsync(newReq(http.MethodGet, "a.localhost", "/slow", ""))
			waitFor(t, "the first request in flight", func() bool { return l.srv.lambdaLimiter.count("") == 1 })

			for i := 0; i < 4; i++ {
				if rec := l.do(newReq(http.MethodGet, c.second, "/", "")); rec.Code != c.status {
					t.Fatalf("refusal %d: got %d, want %d", i, rec.Code, c.status)
				}
			}
			lines := logs.with(c.cause)
			if len(lines) != 1 {
				t.Fatalf("%d lines for 4 refusals, want 1: %q", len(lines), logs.lines)
			}
			app := "app_" + string(c.second[0])
			for _, want := range []string{fmt.Sprintf("refused %d", c.status), "app=" + app, "owner=" + logOwner("owner:owner@acme.com"), "in flight:"} {
				if !strings.Contains(lines[0], want) {
					t.Errorf("log line lacks %q: %s", want, lines[0])
				}
			}
			clock.advance(refusalLogEvery + time.Second)
			l.do(newReq(http.MethodGet, c.second, "/", ""))
			if lines = logs.with(c.cause); len(lines) != 2 || !strings.Contains(lines[1], "+3 more") {
				t.Errorf("after the window: %q, want a second line that stands for 3 more", lines)
			}
			close(gate)
			result(t, first)
		})
	}
}

func TestPoolRefusalNamesTheTopHolder(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{RequestBufferBytes: 2 << 20, RequestBufferAppPercent: noShare})
	logs := (&capturedLog{}).capture(l.srv)
	gate := lam.gate("arn:app_a")
	body := strings.Repeat("x", 300_000) // ×4 at invoke: 1.2 MB
	first := l.doAsync(newReq(http.MethodPost, "a.localhost", "/upload", body))
	waitFor(t, "the body held", func() bool { return l.srv.requests.inUseBy("app_a") > 1<<20 })
	if rec := l.do(newReq(http.MethodPost, "b.localhost", "/upload", body)); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("got %d, want 503", rec.Code)
	}
	lines := logs.with("request pool full")
	if len(lines) != 1 || !strings.Contains(lines[0], "app=app_b") || !strings.Contains(lines[0], "top app app_a") || !strings.Contains(lines[0], "refused 503") {
		t.Fatalf("log: %q", logs.lines)
	}
	close(gate)
	result(t, first)
}
