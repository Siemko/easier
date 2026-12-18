package proxy

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/lambda"

	"github.com/Siemko/easier/services/iap/internal/state"
)

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

func result(t *testing.T, ch <-chan *httptest.ResponseRecorder) *httptest.ResponseRecorder {
	t.Helper()
	select {
	case rec := <-ch:
		return rec
	case <-time.After(5 * time.Second):
		t.Fatal("request didn't finish")
		return nil
	}
}

func twoLambdaApps(t *testing.T, cfg Config) (*launch, *lambdaRecorder) {
	lam := newLambdaRecorder()
	l := newLaunch(t, cfg, lam,
		[]state.RouteRecord{lambdaRoute("app_a", "a.localhost"), lambdaRoute("app_b", "b.localhost")},
		[]state.ACLRecord{acl("app_a", "public"), acl("app_b", "public")})
	return l, lam
}

func TestPerAppLimitAnswers429WithoutAffectingOtherApps(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{MaxInFlightPerApp: 2})
	gate := lam.gate("arn:app_a")

	var held []<-chan *httptest.ResponseRecorder
	for i := 0; i < 2; i++ {
		held = append(held, l.doAsync(newReq(http.MethodGet, "a.localhost", "/slow", "")))
	}
	waitFor(t, "two requests in flight", func() bool { return l.srv.limiter.count("app_a") == 2 })

	over := l.do(newReq(http.MethodGet, "a.localhost", "/slow", ""))
	if over.Code != http.StatusTooManyRequests {
		t.Fatalf("third request: got %d, want 429", over.Code)
	}
	if over.Header().Get("Retry-After") == "" || over.Header().Get(undeliveredHeader) != "1" {
		t.Errorf("429 lacks Retry-After / %s: %v", undeliveredHeader, over.Header())
	}
	for _, e := range lam.seen() {
		if e.path != "/slow" {
			t.Errorf("unexpected event %+v", e)
		}
	}
	if n := len(lam.seen()); n != 2 {
		t.Errorf("the refused request reached Lambda (%d events)", n)
	}

	// Another app is unaffected, including for requests of its own while A is saturated.
	if rec := l.do(newReq(http.MethodGet, "b.localhost", "/", "")); rec.Code != http.StatusOK {
		t.Fatalf("other app: got %d, want 200", rec.Code)
	}
	// The IAP's own endpoints aren't counted.
	if rec := l.do(newReq(http.MethodGet, "a.localhost", "/__easier/whoami", "")); rec.Code != http.StatusOK {
		t.Fatalf("whoami while saturated: got %d", rec.Code)
	}

	close(gate)
	for _, ch := range held {
		if rec := result(t, ch); rec.Code != http.StatusOK {
			t.Fatalf("held request: got %d", rec.Code)
		}
	}
	waitFor(t, "slots released", func() bool { return l.srv.limiter.count("app_a") == 0 })
	if rec := l.do(newReq(http.MethodGet, "a.localhost", "/", "")); rec.Code != http.StatusOK {
		t.Fatalf("after completion: got %d, want 200", rec.Code)
	}
}

func TestPerAppSlotIsReleasedWhenTheRequestIsCancelled(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{MaxInFlightPerApp: 1})
	lam.gate("arn:app_a") // never opened

	ctx, cancel := context.WithCancel(context.Background())
	ch := l.doAsync(newReq(http.MethodGet, "a.localhost", "/", "").WithContext(ctx))
	waitFor(t, "request in flight", func() bool { return l.srv.limiter.count("app_a") == 1 })
	if rec := l.do(newReq(http.MethodGet, "a.localhost", "/", "")); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("while held: got %d, want 429", rec.Code)
	}
	cancel()
	result(t, ch)
	waitFor(t, "slot released after cancel", func() bool { return l.srv.limiter.count("app_a") == 0 })
}

func TestPerAppSlotIsReleasedOnErrors(t *testing.T) {
	// A Lambda that fails: 502, and the slot (and the body budget) come back.
	l := newLaunch(t, Config{MaxInFlightPerApp: 1, BodyBudgetBytes: 1 << 20}, nil,
		[]state.RouteRecord{lambdaRoute("app_a", "a.localhost")}, []state.ACLRecord{acl("app_a", "public")})
	l.srv.cfg.LambdaClient = failingLambda{}
	for i := 0; i < 3; i++ {
		rec := l.do(newReq(http.MethodPost, "a.localhost", "/", "payload"))
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("call %d: got %d, want 502", i, rec.Code)
		}
	}
	if n := l.srv.limiter.count("app_a"); n != 0 {
		t.Errorf("%d slot(s) leaked", n)
	}
	if n := l.srv.bodies.inUse(); n != 0 {
		t.Errorf("%d budget bytes leaked", n)
	}
}

func TestPerAppLimitAppliesToContainerApps(t *testing.T) {
	c := newContainerRecorder(t)
	gate := c.hold()
	l := newLaunch(t, Config{MaxInFlightPerApp: 2}, nil,
		[]state.RouteRecord{containerRoute("app_c", "c-app.localhost", c.srv.Listener.Addr().String())},
		[]state.ACLRecord{acl("app_c", "public")})

	a := l.doAsync(newReq(http.MethodGet, "c-app.localhost", "/", ""))
	b := l.doAsync(newReq(http.MethodGet, "c-app.localhost", "/", ""))
	waitFor(t, "two in flight", func() bool { return l.srv.limiter.count("app_c") == 2 })
	if rec := l.do(newReq(http.MethodGet, "c-app.localhost", "/", "")); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("got %d, want 429", rec.Code)
	}
	close(gate)
	result(t, a)
	result(t, b)
	waitFor(t, "slots released", func() bool { return l.srv.limiter.count("app_c") == 0 })
	if rec := l.do(newReq(http.MethodGet, "c-app.localhost", "/", "")); rec.Code != http.StatusOK {
		t.Fatalf("after completion: got %d", rec.Code)
	}
}

func TestWebSocketUpgradesAreNotCountedAgainstTheLimit(t *testing.T) {
	c := newContainerRecorder(t)
	gate := c.hold()
	defer close(gate)
	l := newLaunch(t, Config{MaxInFlightPerApp: 1}, nil,
		[]state.RouteRecord{containerRoute("app_c", "c-app.localhost", c.srv.Listener.Addr().String())},
		[]state.ACLRecord{acl("app_c", "public")})
	held := l.doAsync(newReq(http.MethodGet, "c-app.localhost", "/", ""))
	waitFor(t, "request in flight", func() bool { return l.srv.limiter.count("app_c") == 1 })
	ws := newReq(http.MethodGet, "c-app.localhost", "/socket", "")
	ws.Header.Set("Connection", "Upgrade")
	ws.Header.Set("Upgrade", "websocket")
	ch := l.doAsync(ws)
	waitFor(t, "upgrade reached the app", func() bool { return len(c.seen()) == 2 })
	if l.srv.limiter.count("app_c") != 1 {
		t.Errorf("an upgrade took a slot")
	}
	_ = held
	_ = ch
}

func TestBodyBudgetAnswers503AndIsReleased(t *testing.T) {
	// Budget 5 MB; a 1 MB Lambda body is charged 4 MB while it is held.
	l, lam := twoLambdaApps(t, Config{BodyBudgetBytes: 5 << 20})
	gate := lam.gate("arn:app_a")
	body := strings.Repeat("x", 1<<20)

	first := l.doAsync(newReq(http.MethodPost, "a.localhost", "/upload", body))
	waitFor(t, "first body held by Lambda", func() bool { return l.srv.bodies.inUse() == 4<<20 && len(lam.seen()) == 1 })

	over := l.do(newReq(http.MethodPost, "a.localhost", "/upload", body))
	if over.Code != http.StatusServiceUnavailable || over.Header().Get("Retry-After") == "" {
		t.Fatalf("over budget: got %d %v, want 503 with Retry-After", over.Code, over.Header())
	}
	if n := len(lam.seen()); n != 1 {
		t.Errorf("the refused body reached Lambda (%d events)", n)
	}
	// A small request still fits, for any app.
	if rec := l.do(newReq(http.MethodPost, "b.localhost", "/", "tiny")); rec.Code != http.StatusOK {
		t.Fatalf("small body: got %d", rec.Code)
	}

	close(gate)
	if rec := result(t, first); rec.Code != http.StatusOK {
		t.Fatalf("first: got %d", rec.Code)
	}
	waitFor(t, "budget released", func() bool { return l.srv.bodies.inUse() == 0 })
	if rec := l.do(newReq(http.MethodPost, "a.localhost", "/upload", body)); rec.Code != http.StatusOK {
		t.Fatalf("after release: got %d", rec.Code)
	}
}

func TestBodyBudgetCountsBodiesOfUnknownLengthWhileBuffering(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{BodyBudgetBytes: 1 << 20})
	req := httptest.NewRequest(http.MethodPost, "http://a.localhost/upload", io.NopCloser(strings.NewReader(strings.Repeat("y", 600<<10))))
	req.ContentLength = -1 // chunked
	if rec := l.do(req); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("got %d, want 503 (600 KB × 4 > 1 MB)", rec.Code)
	}
	if n := l.srv.bodies.inUse(); n != 0 {
		t.Errorf("%d budget bytes leaked", n)
	}
	if len(lam.seen()) != 0 {
		t.Error("an over-budget chunked body reached Lambda")
	}
	small := httptest.NewRequest(http.MethodPost, "http://a.localhost/upload", io.NopCloser(strings.NewReader("tiny")))
	small.ContentLength = -1
	if rec := l.do(small); rec.Code != http.StatusOK {
		t.Fatalf("small chunked body: got %d", rec.Code)
	}
	if got := lam.seen(); len(got) != 1 || got[0].body == "" {
		t.Errorf("small chunked body not delivered: %+v", got)
	}
}

func TestBodyBudgetIsReleasedWhenReadingFails(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{BodyBudgetBytes: 8 << 20})
	req := httptest.NewRequest(http.MethodPost, "http://a.localhost/upload", io.NopCloser(io.MultiReader(strings.NewReader("abc"), errReader{})))
	req.ContentLength = 1 << 20
	if rec := l.do(req); rec.Code != http.StatusBadRequest {
		t.Fatalf("got %d, want 400", rec.Code)
	}
	if n := l.srv.bodies.inUse(); n != 0 {
		t.Errorf("%d budget bytes leaked after a failed read", n)
	}
	if len(lam.seen()) != 0 {
		t.Error("a truncated body reached Lambda")
	}
}

func TestLambdaBodyOverTheCapIsRefusedNotTruncated(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{BodyBudgetBytes: -1})
	big := strings.Repeat("z", 6<<20+1)
	if rec := l.do(newReq(http.MethodPost, "a.localhost", "/", big)); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("got %d, want 413", rec.Code)
	}
	chunked := httptest.NewRequest(http.MethodPost, "http://a.localhost/", io.NopCloser(strings.NewReader(big)))
	chunked.ContentLength = -1
	if rec := l.do(chunked); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("chunked: got %d, want 413", rec.Code)
	}
	if len(lam.seen()) != 0 {
		t.Error("an oversized body reached Lambda")
	}
}

func TestWebhookBodiesAreCountedAgainstTheBudget(t *testing.T) {
	// A 3 MB webhook body (charged 1×) doesn't fit a 2 MB budget; refused before any signature work.
	l := newLaunch(t, Config{BodyBudgetBytes: 2 << 20}, newLambdaRecorder(),
		[]state.RouteRecord{lambdaRoute("app_a", "a.localhost")}, []state.ACLRecord{acl("app_a", "public")})
	body := strings.Repeat("w", 3<<20)
	req := newReq(http.MethodPost, "a.localhost", hookPath, body)
	req.Header.Set("X-Hub-Signature-256", hmacSig(body))
	if rec := l.do(req); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("got %d, want 503", rec.Code)
	}
	if n := l.srv.bodies.inUse(); n != 0 {
		t.Errorf("%d budget bytes leaked", n)
	}
}

func TestLimitsCanBeDisabled(t *testing.T) {
	s := NewServer(Config{MaxInFlightPerApp: -1, BodyBudgetBytes: -1}, state.NewStore(), nil)
	for i := 0; i < 1000; i++ {
		if _, ok := s.limiter.acquire("a"); !ok {
			t.Fatal("limiter refused with limits off")
		}
	}
	if !s.bodies.reserve(1 << 40) {
		t.Fatal("budget refused with limits off")
	}
	d := NewServer(Config{}, state.NewStore(), nil)
	if d.limiter.max != 20 || d.bodies.max != 128<<20 {
		t.Fatalf("defaults: %d in flight, %d bytes", d.limiter.max, d.bodies.max)
	}
}

type errReader struct{}

func (errReader) Read([]byte) (int, error) { return 0, errors.New("connection reset") }

type failingLambda struct{}

func (failingLambda) Invoke(context.Context, *lambda.InvokeInput, ...func(*lambda.Options)) (*lambda.InvokeOutput, error) {
	return nil, errors.New("boom")
}
