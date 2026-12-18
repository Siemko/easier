package proxy

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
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

// noShare turns the per-app share of the body budget off, for tests of the global budget.
const noShare = -1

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
	// What the IAP answers itself never reaches the app and isn't counted.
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

// The cap used to skip every /__easier/* path and every request with WebSocket headers; Lambda apps are invoked for
// both (20 invocations in flight with the limiter at 0 was reproduced). Only what the IAP answers itself is exempt.
func TestPerAppLimitCannotBeBypassedWithEasierPathsOrUpgradeHeaders(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{MaxInFlightPerApp: 2})
	gate := lam.gate("arn:app_a")
	defer func() {
		select {
		case <-gate:
		default:
			close(gate)
		}
	}()

	upgrade := func(r *http.Request) *http.Request {
		r.Header.Set("Connection", "Upgrade")
		r.Header.Set("Upgrade", "websocket")
		return r
	}
	disguised := map[string]func() *http.Request{
		"/__easier/ path the app serves":       func() *http.Request { return newReq(http.MethodGet, "a.localhost", "/__easier/x", "") },
		"/__easier/status (container only)":    func() *http.Request { return newReq(http.MethodGet, "a.localhost", "/__easier/status", "") },
		"/__easier/whoami in another spelling": func() *http.Request { return newReq(http.MethodGet, "a.localhost", "/__easier/whoami/x", "") },
		"/__easier alone":                      func() *http.Request { return newReq(http.MethodGet, "a.localhost", "/__easier", "") },
		"upgrade headers":                      func() *http.Request { return upgrade(newReq(http.MethodGet, "a.localhost", "/socket", "")) },
		"upgrade headers on a POST":            func() *http.Request { return upgrade(newReq(http.MethodPost, "a.localhost", "/socket", "x")) },
		"upgrade headers on an /__easier path": func() *http.Request { return upgrade(newReq(http.MethodGet, "a.localhost", "/__easier/x", "")) },
	}
	var held []<-chan *httptest.ResponseRecorder
	for i := 0; i < 2; i++ {
		held = append(held, l.doAsync(newReq(http.MethodGet, "a.localhost", "/slow", "")))
	}
	waitFor(t, "two requests in flight", func() bool { return l.srv.limiter.count("app_a") == 2 })
	for name, mk := range disguised {
		if rec := l.do(mk()); rec.Code != http.StatusTooManyRequests {
			t.Errorf("%s: got %d, want 429", name, rec.Code)
		}
	}
	if n := len(lam.seen()); n != 2 {
		t.Errorf("%d requests reached Lambda, want the 2 held ones", n)
	}
	close(gate)
	for _, ch := range held {
		result(t, ch)
	}
}

// A client that disconnects doesn't stop its function: Lambda keeps running it, so the slots (the app's, the owner's,
// the task's) and the request's charge stay held until the invocation returns. (They used to be freed on a
// disconnect: 60 aborted requests ran 60 functions with the caps at 2 and 3.)
func TestSlotsAreHeldUntilTheInvocationReturnsEvenIfTheClientLeaves(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{MaxInFlightPerApp: 1, MaxLambdaInFlight: 3, MaxInFlightPerOwner: 2})
	gate := lam.gate("arn:app_a")
	defer func() {
		select {
		case <-gate:
		default:
			close(gate)
		}
	}()

	ctx, cancel := context.WithCancel(context.Background())
	ch := l.doAsync(newReq(http.MethodPost, "a.localhost", "/", "payload").WithContext(ctx))
	waitFor(t, "request in flight", func() bool { return l.srv.limiter.count("app_a") == 1 })
	cancel() // the client is gone; the function is still running

	time.Sleep(100 * time.Millisecond)
	select {
	case <-ch:
		t.Fatal("the handler returned while the invocation was still running")
	default:
	}
	if n := l.srv.limiter.count("app_a"); n != 1 {
		t.Fatalf("the app's slot was freed (%d held) while its function runs", n)
	}
	if n := l.srv.lambdaLimiter.count(""); n != 1 {
		t.Fatalf("the task's slot was freed (%d held) while the function runs", n)
	}
	if l.srv.requests.inUse() == 0 {
		t.Error("the request's charge was released while the function runs")
	}
	if rec := l.do(newReq(http.MethodGet, "a.localhost", "/", "")); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("a new request while the function runs: got %d, want 429", rec.Code)
	}
	// Aborting again and again doesn't run more functions: the cap holds.
	for i := 0; i < 5; i++ {
		c2, cancel2 := context.WithCancel(context.Background())
		cancel2()
		if rec := l.do(newReq(http.MethodGet, "a.localhost", "/", "").WithContext(c2)); rec.Code != http.StatusTooManyRequests {
			t.Fatalf("aborted request %d: got %d, want 429", i, rec.Code)
		}
	}
	if n := len(lam.seen()); n != 1 {
		t.Fatalf("%d functions ran, want 1", n)
	}

	close(gate)
	result(t, ch)
	waitFor(t, "slots released once the invocation returned", func() bool {
		return l.srv.limiter.count("app_a") == 0 && l.srv.lambdaLimiter.count("") == 0 && l.srv.requests.inUse() == 0
	})
	if rec := l.do(newReq(http.MethodGet, "a.localhost", "/", "")); rec.Code != http.StatusOK {
		t.Fatalf("after the invocation returned: got %d, want 200", rec.Code)
	}
}

// The invocation's context is detached from the client but not unbounded, and still carries the request's values.
func TestDetachedInvocationContextHasADeadline(t *testing.T) {
	var gotDeadline bool
	var left time.Duration
	l := newLaunch(t, Config{}, nil, []state.RouteRecord{lambdaRoute("app_a", "a.localhost")}, []state.ACLRecord{acl("app_a", "public")})
	l.srv.cfg.LambdaClient = lambdaFunc(func(ctx context.Context, in *lambda.InvokeInput) (*lambda.InvokeOutput, error) {
		d, ok := ctx.Deadline()
		gotDeadline, left = ok, time.Until(d)
		return &lambda.InvokeOutput{Payload: []byte(`{"statusCode":200,"body":"ok"}`)}, nil
	})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	rec := l.do(newReq(http.MethodGet, "a.localhost", "/", "").WithContext(ctx))
	if rec.Code != http.StatusOK {
		t.Fatalf("got %d", rec.Code)
	}
	if !gotDeadline || left <= lambdaInvokeTimeout-time.Minute || left > lambdaInvokeTimeout {
		t.Fatalf("invocation context: deadline %v, %v left; want about %v", gotDeadline, left, lambdaInvokeTimeout)
	}
	// The functions time out at 60 s: the detached deadline is that plus a margin, not Lambda's 15 minute maximum.
	if lambdaInvokeTimeout < lambdaFunctionTimeout+time.Minute || lambdaInvokeTimeout > 3*time.Minute {
		t.Fatalf("detached deadline %v for functions that time out at %v", lambdaInvokeTimeout, lambdaFunctionTimeout)
	}
}

type lambdaFunc func(ctx context.Context, in *lambda.InvokeInput) (*lambda.InvokeOutput, error)

func (f lambdaFunc) Invoke(ctx context.Context, in *lambda.InvokeInput, _ ...func(*lambda.Options)) (*lambda.InvokeOutput, error) {
	return f(ctx, in)
}

func TestPerAppSlotIsReleasedOnErrors(t *testing.T) {
	// A Lambda that fails: 502, and the slots (and the body budget) come back.
	l := newLaunch(t, Config{MaxInFlightPerApp: 1, MaxLambdaInFlight: 1, RequestBufferBytes: 1 << 20, RequestBufferAppPercent: noShare}, nil,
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
	if n := l.srv.lambdaLimiter.count(""); n != 0 {
		t.Errorf("%d task slot(s) leaked", n)
	}
	if n := l.srv.requests.inUse(); n != 0 {
		t.Errorf("%d budget bytes leaked", n)
	}
}

func TestLambdaInFlightCapIsPerTaskAcrossApps(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{MaxLambdaInFlight: 2, MaxInFlightPerApp: -1})
	gateA, gateB := lam.gate("arn:app_a"), lam.gate("arn:app_b")
	a := l.doAsync(newReq(http.MethodGet, "a.localhost", "/", ""))
	b := l.doAsync(newReq(http.MethodGet, "b.localhost", "/", ""))
	waitFor(t, "two invocations in flight", func() bool { return l.srv.lambdaLimiter.count("") == 2 })

	over := l.do(newReq(http.MethodGet, "a.localhost", "/", ""))
	if over.Code != http.StatusServiceUnavailable || over.Header().Get("Retry-After") == "" || over.Header().Get(undeliveredHeader) != "1" {
		t.Fatalf("over the task's cap: got %d %v, want 503 with Retry-After, undelivered", over.Code, over.Header())
	}
	if n := len(lam.seen()); n != 2 {
		t.Errorf("the refused request reached Lambda (%d events)", n)
	}
	close(gateA)
	close(gateB)
	result(t, a)
	result(t, b)
	waitFor(t, "task slots released", func() bool { return l.srv.lambdaLimiter.count("") == 0 })
	if rec := l.do(newReq(http.MethodGet, "a.localhost", "/", "")); rec.Code != http.StatusOK {
		t.Fatalf("after completion: got %d", rec.Code)
	}
}

// Container responses aren't buffered and don't use Lambda concurrency: a streaming response (SSE, long-poll, tokens)
// lives as long as its viewer, so it must not take slots the app's pages need.
func TestStreamingContainerResponsesAreNotCapped(t *testing.T) {
	c := newContainerRecorder(t)
	gate := c.holdPath("/events")
	defer close(gate)
	l := newLaunch(t, Config{MaxInFlightPerApp: 2, MaxLambdaInFlight: 2}, nil,
		[]state.RouteRecord{containerRoute("app_c", "c-app.localhost", c.srv.Listener.Addr().String())},
		[]state.ACLRecord{acl("app_c", "public")})

	const viewers = 30
	for i := 0; i < viewers; i++ {
		l.doAsync(newReq(http.MethodGet, "c-app.localhost", "/events", ""))
	}
	waitFor(t, "30 streams open", func() bool { return len(c.seen()) == viewers })
	if n := l.srv.limiter.count("app_c") + l.srv.lambdaLimiter.count(""); n != 0 {
		t.Errorf("container requests took %d slot(s)", n)
	}
	for _, p := range []string{"/", "/page", "/api/items"} {
		if rec := l.do(newReq(http.MethodGet, "c-app.localhost", p, "")); rec.Code != http.StatusOK {
			t.Fatalf("page %s with %d streams open: got %d, want 200", p, viewers, rec.Code)
		}
	}
	// A WebSocket upgrade isn't capped either.
	ws := newReq(http.MethodGet, "c-app.localhost", "/socket", "")
	ws.Header.Set("Connection", "Upgrade")
	ws.Header.Set("Upgrade", "websocket")
	if rec := l.do(ws); rec.Code != http.StatusOK {
		t.Fatalf("upgrade with %d streams open: got %d", viewers, rec.Code)
	}
}

// A webhook's body (like any Lambda request's) is read before anything is dispatched, and on a Lambda app the slots are
// taken only afterwards: a client that drips its body holds a little budget, not an invocation slot.
func TestSlowBodiesDontHoldInvocationSlots(t *testing.T) {
	l, _ := twoLambdaApps(t, Config{MaxInFlightPerApp: 1, MaxLambdaInFlight: 1})
	slow := func(target string, signed bool) *io.PipeWriter {
		pr, pw := io.Pipe()
		req := httptest.NewRequest(http.MethodPost, "http://a.localhost"+target, pr)
		req.ContentLength = 1000
		if signed {
			req.Header.Set("X-Hub-Signature-256", hmacSig("x"))
		}
		l.doAsync(req)
		t.Cleanup(func() { pw.CloseWithError(errors.New("test over")) })
		return pw
	}
	slow(hookPath, true)
	slow("/upload", false)
	waitFor(t, "both bodies being read", func() bool { return l.srv.requests.inUseBy("app_a") >= 2*1000 })
	if n := l.srv.limiter.count("app_a") + l.srv.lambdaLimiter.count(""); n != 0 {
		t.Fatalf("clients still sending their bodies hold %d slot(s)", n)
	}
	if rec := l.do(newReq(http.MethodGet, "a.localhost", "/", "")); rec.Code != http.StatusOK {
		t.Fatalf("a normal page while uploads are slow: got %d, want 200", rec.Code)
	}
}

// lambdaCharge is what a declared-length Lambda body of n bytes holds while it is invoked: its buffer (n plus the slack
// that lets the last Read see EOF, never grown past it), charged 1x as it was received, plus the encoded forms
// (lambdaBodyCost-1 times its length) charged when the request is about to be invoked.
func lambdaCharge(n int) int64 { return int64(n+512) + int64(lambdaBodyCost-1)*int64(n) }

func TestBodyBudgetAnswers503AndIsReleased(t *testing.T) {
	// Budget 5 MB; a 1 MB Lambda body is charged 4× while it is held.
	l, lam := twoLambdaApps(t, Config{RequestBufferBytes: 5 << 20, RequestBufferAppPercent: noShare})
	gate := lam.gate("arn:app_a")
	body := strings.Repeat("x", 1<<20)

	first := l.doAsync(newReq(http.MethodPost, "a.localhost", "/upload", body))
	waitFor(t, "first body held by Lambda", func() bool { return l.srv.requests.inUse() == lambdaCharge(1<<20) && len(lam.seen()) == 1 })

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
	waitFor(t, "budget released", func() bool { return l.srv.requests.inUse() == 0 })
	if rec := l.do(newReq(http.MethodPost, "a.localhost", "/upload", body)); rec.Code != http.StatusOK {
		t.Fatalf("after release: got %d", rec.Code)
	}
}

func TestBodyBudgetCountsBodiesOfUnknownLengthWhileBuffering(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{RequestBufferBytes: 1 << 20, RequestBufferAppPercent: noShare})
	req := httptest.NewRequest(http.MethodPost, "http://a.localhost/upload", io.NopCloser(strings.NewReader(strings.Repeat("y", 600<<10))))
	req.ContentLength = -1 // chunked
	if rec := l.do(req); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("got %d, want 503 (a 600 KB body needs a 1 MB buffer, charged 4×)", rec.Code)
	}
	if n := l.srv.requests.inUse(); n != 0 {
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

// A chunked body is charged what the buffer that holds it takes (capacity, which doubles as it grows), not a fixed
// amount per read: 3 MB of chunked body sits in a 4 MiB buffer, and a Lambda body costs lambdaBodyCost per byte of that.
func TestChunkedBodiesAreChargedTheirCapacityTimesTheMultiplier(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{RequestBufferBytes: 1 << 30, RequestBufferAppPercent: noShare})
	gate := lam.gate("arn:app_a")
	const size = 3_000_000
	req := httptest.NewRequest(http.MethodPost, "http://a.localhost/upload", io.NopCloser(strings.NewReader(strings.Repeat("c", size))))
	req.ContentLength = -1
	done := l.doAsync(req)
	waitFor(t, "body held by Lambda", func() bool { return len(lam.seen()) == 1 })

	const capacity = 4 << 20 // 4 KiB doubled to the first power of two over 3,000,000
	if got, want := l.srv.requests.inUse(), int64(capacity)+int64(lambdaBodyCost-1)*size; got != want {
		t.Errorf("charged %d, want %d (a %d byte buffer, plus %d × the body's length)", got, want, capacity, lambdaBodyCost-1)
	}
	if got := l.srv.requests.inUse(); got < int64(lambdaBodyCost)*size {
		t.Errorf("charged %d for a %d byte body at %d×: less than what is held", got, size, lambdaBodyCost)
	}
	close(gate)
	result(t, done)
	waitFor(t, "released", func() bool { return l.srv.requests.inUse() == 0 })

	// A webhook body is charged 1×, its buffer being all it takes.
	wh := newLaunch(t, Config{RequestBufferBytes: 1 << 30, RequestBufferAppPercent: noShare}, newLambdaRecorder(),
		[]state.RouteRecord{lambdaRoute("app_a", "a.localhost")}, []state.ACLRecord{acl("app_a", "public")})
	var peak int64
	pr, pw := io.Pipe()
	hook := httptest.NewRequest(http.MethodPost, "http://a.localhost"+hookPath, pr)
	hook.ContentLength = -1
	hook.Header.Set("X-Hub-Signature-256", hmacSig("x"))
	ch := wh.doAsync(hook)
	_, _ = pw.Write([]byte(strings.Repeat("h", 100_000)))
	waitFor(t, "webhook body being read", func() bool { peak = wh.srv.requests.inUse(); return peak >= 100_000 })
	if peak != 128<<10 {
		t.Errorf("a 100 KB webhook body charged %d, want its 128 KiB buffer", peak)
	}
	pw.Close()
	result(t, ch)
}

// A declared Content-Length reserves nothing: six idle requests declaring 32 MB each used to take the whole budget
// and every other app's POSTs and webhooks got 503.
func TestIdleUploadsDontHoldTheBudget(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{RequestBufferBytes: 128 << 20})
	const idlers = 40
	writers := make([]*io.PipeWriter, 0, idlers)
	for i := 0; i < idlers; i++ {
		pr, pw := io.Pipe()
		writers = append(writers, pw)
		req := httptest.NewRequest(http.MethodPost, "http://a.localhost/upload", pr)
		req.ContentLength = lambdaMaxDeclared
		l.doAsync(req)
	}
	t.Cleanup(func() {
		for _, pw := range writers {
			pw.CloseWithError(errors.New("done"))
		}
	})
	waitFor(t, "idle uploads started", func() bool { return l.srv.requests.inUse() > 0 })
	time.Sleep(50 * time.Millisecond)
	if held := l.srv.requests.inUse(); held > int64(idlers)*lambdaBodyCost*bodyInitialCap {
		t.Fatalf("%d idle uploads hold %d bytes of budget, want at most their first %d-byte buffers × %d", idlers, held, bodyInitialCap, lambdaBodyCost)
	}
	// Other apps' POSTs and webhooks are unaffected.
	if rec := l.do(newReq(http.MethodPost, "b.localhost", "/api", strings.Repeat("z", 1<<20))); rec.Code != http.StatusOK {
		t.Fatalf("another app's POST while uploads idle: got %d", rec.Code)
	}
	hook := newReq(http.MethodPost, "b.localhost", hookPath, `{"x":1}`)
	hook.Header.Set("X-Hub-Signature-256", hmacSig(`{"x":1}`))
	if rec := l.do(hook); rec.Code != http.StatusOK {
		t.Fatalf("another app's webhook while uploads idle: got %d", rec.Code)
	}
	_ = lam
}

const lambdaMaxDeclared = 4 << 20

// One app can hold only its share of the budget (a quarter by default): over it that app is answered 429, the others
// are unaffected.
func TestOneAppCantTakeMoreThanItsShareOfTheBudget(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{RequestBufferBytes: 40 << 20, RequestBufferAppPercent: 25})
	if got := l.srv.requests.appMax; got != 10<<20 {
		t.Fatalf("app share = %d, want 10 MiB", got)
	}
	gate := lam.gate("arn:app_a")
	body := strings.Repeat("x", 1_500_000) // 4× a 1.5 MB buffer = 6 MB each
	first := l.doAsync(newReq(http.MethodPost, "a.localhost", "/upload", body))
	waitFor(t, "first body held", func() bool { return l.srv.requests.inUseBy("app_a") == lambdaCharge(1_500_000) })

	over := l.do(newReq(http.MethodPost, "a.localhost", "/upload", body))
	if over.Code != http.StatusTooManyRequests || over.Header().Get("Retry-After") == "" || over.Header().Get(undeliveredHeader) != "1" {
		t.Fatalf("app over its share: got %d %v, want 429", over.Code, over.Header())
	}
	// Another app can still use the rest of the budget.
	if rec := l.do(newReq(http.MethodPost, "b.localhost", "/upload", body)); rec.Code != http.StatusOK {
		t.Fatalf("another app: got %d, want 200", rec.Code)
	}
	close(gate)
	result(t, first)
	waitFor(t, "released", func() bool { return l.srv.requests.inUse() == 0 && l.srv.requests.inUseBy("app_a") == 0 })
}

func TestBodyBudgetIsReleasedWhenReadingFails(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{RequestBufferBytes: 8 << 20})
	req := httptest.NewRequest(http.MethodPost, "http://a.localhost/upload", io.NopCloser(io.MultiReader(strings.NewReader("abc"), errReader{})))
	req.ContentLength = 1 << 20
	if rec := l.do(req); rec.Code != http.StatusBadRequest {
		t.Fatalf("got %d, want 400", rec.Code)
	}
	if n := l.srv.requests.inUse(); n != 0 {
		t.Errorf("%d budget bytes leaked after a failed read", n)
	}
	if len(lam.seen()) != 0 {
		t.Error("a truncated body reached Lambda")
	}
}

func TestLambdaBodyOverTheCapIsRefusedNotTruncated(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{RequestBufferBytes: -1})
	big := strings.Repeat("z", lambdaMaxDeclared+1)
	rec := l.do(newReq(http.MethodPost, "a.localhost", "/", big))
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("got %d, want 413", rec.Code)
	}
	if rec.Header().Get("Connection") != "close" {
		t.Errorf("an early 413 should close the connection, not read the rest of the body: %v", rec.Header())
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

// The event carries the body base64-encoded (4/3) next to the headers and must fit Lambda's 6 MB synchronous payload:
// the accepted body size follows from that (4 MiB), and an event that still doesn't fit is a 413 before invoking.
func TestLambdaEventOverThePayloadLimitIsRefusedBeforeInvoking(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{RequestBufferBytes: -1})
	// A 5 MiB upload (a ~7 MB event) is over the body limit.
	if rec := l.do(newReq(http.MethodPost, "a.localhost", "/", strings.Repeat("u", 5<<20))); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("5 MiB: got %d, want 413", rec.Code)
	}
	// The largest accepted body fits, with ordinary headers.
	if rec := l.do(newReq(http.MethodPost, "a.localhost", "/", strings.Repeat("u", lambdaMaxDeclared))); rec.Code != http.StatusOK {
		t.Fatalf("4 MiB: got %d, want 200", rec.Code)
	}
	if len(lam.seen()) != 1 {
		t.Fatalf("%d events reached Lambda, want 1", len(lam.seen()))
	}
	// With headers big enough to push the event over 6 MiB, the same body is refused before it is sent.
	fat := newReq(http.MethodPost, "a.localhost", "/", strings.Repeat("u", lambdaMaxDeclared))
	fat.Header.Set("X-Padding", strings.Repeat("p", 1<<20))
	rec := l.do(fat)
	if rec.Code != http.StatusRequestEntityTooLarge || rec.Header().Get(undeliveredHeader) != "1" {
		t.Fatalf("event over the payload limit: got %d %v, want 413 (undelivered)", rec.Code, rec.Header())
	}
	if len(lam.seen()) != 1 {
		t.Error("an event over Lambda's payload limit was sent")
	}
	if n := l.srv.requests.inUse() + int64(l.srv.limiter.count("app_a")); n != 0 {
		t.Errorf("%d budget bytes / slots leaked", n)
	}
}

// The response Lambda returns is buffered too (payload, parsed body, decoded body): charged to the budget while it is
// written, and a response that doesn't fit is a 503 of the IAP's: the app has already run, so it isn't "undelivered".
func TestLambdaResponsesAreChargedToTheBudget(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{ResponseBufferBytes: 8 << 20, ResponseBufferAppPercent: noShare})
	lam.replyBytes = 3 << 20 // a 3 MiB payload × 3 = 9 MiB
	rec := l.do(newReq(http.MethodGet, "a.localhost", "/big", ""))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("response over the budget: got %d, want 503", rec.Code)
	}
	if rec.Header().Get(undeliveredHeader) != "" || rec.Header().Get("Retry-After") != "" {
		t.Errorf("the app ran: no %s, no Retry-After: %v", undeliveredHeader, rec.Header())
	}
	if len(lam.seen()) != 1 {
		t.Fatalf("%d invocations, want 1", len(lam.seen()))
	}
	if n := l.srv.requests.inUse() + l.srv.responses.inUse(); n != 0 {
		t.Errorf("%d budget bytes leaked", n)
	}

	lam.replyBytes = 1 << 20 // × 3 fits
	rec = l.do(newReq(http.MethodPost, "a.localhost", "/big", "small request"))
	if rec.Code != http.StatusOK || rec.Body.Len() != 1<<20 {
		t.Fatalf("response within the budget: got %d with %d bytes", rec.Code, rec.Body.Len())
	}
	if n := l.srv.requests.inUse() + l.srv.responses.inUse(); n != 0 {
		t.Errorf("%d budget bytes leaked after the response was written", n)
	}
}

func TestAnAppsResponsesCountAgainstItsShareToo(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{ResponseBufferBytes: 40 << 20, ResponseBufferAppPercent: 25}) // 10 MiB per app
	lam.replyBytes = 4 << 20                                                                        // × 3 = 12 MiB
	// The function ran, so a response over the app's share is a 503 that doesn't invite a retry (no Retry-After).
	rec := l.do(newReq(http.MethodGet, "a.localhost", "/big", ""))
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") != "" || strings.Contains(strings.ToLower(rec.Body.String()), "try again") || strings.Contains(strings.ToLower(rec.Body.String()), "retry shortly") {
		t.Fatalf("response over the app's share: got %d %v %q, want 503 without a retry invitation", rec.Code, rec.Header(), rec.Body.String())
	}
	if rec := l.do(newReq(http.MethodGet, "b.localhost", "/small", "")); rec.Code != http.StatusServiceUnavailable {
		// b's response is as big: it is over its share the same way.
		t.Fatalf("got %d", rec.Code)
	}
	lam.replyBytes = 1 << 20
	if rec := l.do(newReq(http.MethodGet, "a.localhost", "/ok", "")); rec.Code != http.StatusOK {
		t.Fatalf("a smaller response: got %d", rec.Code)
	}
}

func TestWebhookBodiesAreCountedAgainstTheBudget(t *testing.T) {
	// A 3 MB webhook body (charged 1×) doesn't fit a 2 MB budget; refused before any signature work.
	l := newLaunch(t, Config{RequestBufferBytes: 2 << 20, RequestBufferAppPercent: noShare}, newLambdaRecorder(),
		[]state.RouteRecord{lambdaRoute("app_a", "a.localhost")}, []state.ACLRecord{acl("app_a", "public")})
	body := strings.Repeat("w", 3<<20)
	req := newReq(http.MethodPost, "a.localhost", hookPath, body)
	req.Header.Set("X-Hub-Signature-256", hmacSig(body))
	if rec := l.do(req); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("got %d, want 503", rec.Code)
	}
	if n := l.srv.requests.inUse(); n != 0 {
		t.Errorf("%d budget bytes leaked", n)
	}
}

func TestContainerWebhookBodiesStillUseTheBudgetButNoSlots(t *testing.T) {
	c := newContainerRecorder(t)
	l := newLaunch(t, Config{RequestBufferBytes: 2 << 20, RequestBufferAppPercent: noShare, MaxInFlightPerApp: 1}, nil,
		[]state.RouteRecord{containerRoute("app_c", "c-app.localhost", c.srv.Listener.Addr().String())},
		[]state.ACLRecord{acl("app_c", "public")})
	big := strings.Repeat("w", 3<<20)
	over := newReq(http.MethodPost, "c-app.localhost", hookPath, big)
	over.Header.Set("X-Hub-Signature-256", hmacSig(big))
	if rec := l.do(over); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("webhook body over the budget: got %d, want 503", rec.Code)
	}
	ok := newReq(http.MethodPost, "c-app.localhost", hookPath, `{"x":1}`)
	ok.Header.Set("X-Hub-Signature-256", hmacSig(`{"x":1}`))
	if rec := l.do(ok); rec.Code != http.StatusOK {
		t.Fatalf("small webhook: got %d", rec.Code)
	}
	if n := l.srv.requests.inUse(); n != 0 {
		t.Errorf("%d budget bytes leaked", n)
	}
}

func TestLimitsCanBeDisabled(t *testing.T) {
	s := NewServer(Config{MaxInFlightPerApp: -1, MaxInFlightPerOwner: -1, MaxLambdaInFlight: -1, RequestBufferBytes: -1, ResponseBufferBytes: -1}, state.NewStore(), nil)
	for i := 0; i < 1000; i++ {
		if _, ok := s.limiter.acquire("a"); !ok {
			t.Fatal("limiter refused with limits off")
		}
		if _, ok := s.lambdaLimiter.acquire(""); !ok {
			t.Fatal("task limiter refused with limits off")
		}
	}
	if _, ok := s.ownerLimiter.acquire("o"); !ok {
		t.Fatal("owner limiter refused with limits off")
	}
	if err := s.requests.reserve("a", "o", 1<<40); err != nil {
		t.Fatal("request pool refused with limits off")
	}
	if err := s.responses.reserve("a", "o", 1<<40); err != nil {
		t.Fatal("response pool refused with limits off")
	}
	d := NewServer(Config{}, state.NewStore(), nil)
	if d.limiter.max != 20 || d.ownerLimiter.max != 32 || d.lambdaLimiter.max != 150 {
		t.Fatalf("defaults: %d per app, %d per owner, %d per task", d.limiter.max, d.ownerLimiter.max, d.lambdaLimiter.max)
	}
	if d.requests.max != 192<<20 || d.requests.appMax != 192<<20*40/100 || d.requests.ownerMax != 192<<20*50/100 {
		t.Fatalf("request pool: %d bytes, %d per app share, %d per owner share", d.requests.max, d.requests.appMax, d.requests.ownerMax)
	}
	if d.responses.max != 256<<20 || d.responses.appMax != 256<<20*30/100 || d.responses.ownerMax != 256<<20*50/100 {
		t.Fatalf("response pool: %d bytes, %d per app share, %d per owner share", d.responses.max, d.responses.appMax, d.responses.ownerMax)
	}
	off := NewServer(Config{RequestBufferAppPercent: -1, ResponseBufferAppPercent: -1, RequestBufferOwnerPercent: -1, ResponseBufferOwnerPercent: -1}, state.NewStore(), nil)
	if off.requests.appMax != 0 || off.responses.appMax != 0 || off.requests.ownerMax != 0 || off.responses.ownerMax != 0 {
		t.Fatalf("shares with them turned off: %d, %d, %d, %d", off.requests.appMax, off.responses.appMax, off.requests.ownerMax, off.responses.ownerMax)
	}
}

// ---- Body timeouts: idle, with a total cap; the 408 comes promptly ----

// rawServer serves the launch's server over a real listener, with short body timeouts.
func rawServer(t *testing.T, l *launch, idle, total time.Duration) string {
	t.Helper()
	l.srv.bodyIdle, l.srv.bodyTotal = idle, total
	ts := httptest.NewServer(l.srv)
	t.Cleanup(ts.Close)
	return ts.Listener.Addr().String()
}

func rawPost(t *testing.T, addr, target string, declared int) (net.Conn, *bufio.Reader) {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	fmt.Fprintf(conn, "POST %s HTTP/1.1\r\nHost: a.localhost\r\nContent-Length: %d\r\n\r\n", target, declared)
	return conn, bufio.NewReader(conn)
}

func readStatus(t *testing.T, br *bufio.Reader, conn net.Conn, within time.Duration) (*http.Response, time.Duration) {
	t.Helper()
	start := time.Now()
	_ = conn.SetReadDeadline(start.Add(within))
	resp, err := http.ReadResponse(br, nil)
	if err != nil {
		t.Fatalf("no response within %v: %v", within, err)
	}
	return resp, time.Since(start)
}

// A stalled upload used to release its budget but only be answered once the client finished sending: the 408 must
// arrive at the idle timeout, while the client is still silent.
func TestAStalledUploadGetsItsTimeoutPromptly(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{})
	addr := rawServer(t, l, 150*time.Millisecond, 10*time.Second)
	conn, br := rawPost(t, addr, "/upload", 1000)
	fmt.Fprint(conn, "abc") // 3 of 1000 bytes, then nothing
	resp, took := readStatus(t, br, conn, 3*time.Second)
	if resp.StatusCode != http.StatusRequestTimeout {
		t.Fatalf("got %d, want 408", resp.StatusCode)
	}
	if took > 2*time.Second {
		t.Errorf("the 408 took %v", took)
	}
	if resp.Header.Get("Connection") != "close" && !resp.Close {
		t.Errorf("the connection should be closed after a timed-out upload: %v", resp.Header)
	}
	waitFor(t, "budget released", func() bool { return l.srv.requests.inUse() == 0 })
	if len(lam.seen()) != 0 {
		t.Error("a stalled upload reached Lambda")
	}
}

// The timeout is on idleness: a slow uplink that keeps sending isn't cut, however long the whole body takes (within
// the total cap).
func TestASlowButSteadyUploadIsNotCut(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{})
	addr := rawServer(t, l, 400*time.Millisecond, 10*time.Second)
	conn, br := rawPost(t, addr, "/upload", 10)
	for i := 0; i < 10; i++ {
		time.Sleep(120 * time.Millisecond) // 1.2 s in all: three times the idle window
		fmt.Fprint(conn, "x")
	}
	resp, _ := readStatus(t, br, conn, 3*time.Second)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("a slow but steady upload: got %d, want 200", resp.StatusCode)
	}
	if got := lam.seen(); len(got) != 1 || got[0].body == "" {
		t.Fatalf("body not delivered: %+v", got)
	}
}

func TestTheTotalCapStopsAnUploadThatNeverIdles(t *testing.T) {
	l, _ := twoLambdaApps(t, Config{})
	addr := rawServer(t, l, 500*time.Millisecond, 600*time.Millisecond)
	conn, br := rawPost(t, addr, "/upload", 1000)
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(100 * time.Millisecond):
				if _, err := fmt.Fprint(conn, "x"); err != nil {
					return
				}
			}
		}
	}()
	resp, took := readStatus(t, br, conn, 3*time.Second)
	if resp.StatusCode != http.StatusRequestTimeout {
		t.Fatalf("got %d, want 408 at the total cap", resp.StatusCode)
	}
	if took > 2*time.Second {
		t.Errorf("took %v", took)
	}
}

func TestAStalledWebhookBodyIsAnswered408AndHoldsNoSlot(t *testing.T) {
	l, _ := twoLambdaApps(t, Config{MaxInFlightPerApp: 1})
	addr := rawServer(t, l, 150*time.Millisecond, 10*time.Second)
	conn, br := rawPost(t, addr, hookPath, 500)
	fmt.Fprint(conn, "{")
	if n := l.srv.limiter.count("app_a"); n != 0 {
		t.Errorf("a webhook still sending its body holds %d slot(s)", n)
	}
	resp, _ := readStatus(t, br, conn, 3*time.Second)
	if resp.StatusCode != http.StatusRequestTimeout {
		t.Fatalf("got %d, want 408", resp.StatusCode)
	}
}

type errReader struct{}

func (errReader) Read([]byte) (int, error) { return 0, errors.New("connection reset") }

type failingLambda struct{}

func (failingLambda) Invoke(context.Context, *lambda.InvokeInput, ...func(*lambda.Options)) (*lambda.InvokeOutput, error) {
	return nil, errors.New("boom")
}
