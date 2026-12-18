package proxy

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/lambda"

	iapruntime "github.com/Siemko/easier/services/iap/internal/runtime"
	"github.com/Siemko/easier/services/iap/internal/state"
)

// ---- Lambda responses are charged while they are read (a real SDK client against a fake Lambda endpoint) ----

// sdkLambdaServer answers every Invoke with a web-adapter response whose body is bodyBytes long, after waiting for
// gate (when set). calls counts the invocations.
func sdkLambdaServer(t *testing.T, bodyBytes int, gate <-chan struct{}) (client *lambda.Client, calls *atomic.Int32) {
	client, calls, _ = sdkLambdaServerCounting(t, bodyBytes, gate)
	return client, calls
}

// countingDoer counts the bytes the layer above it reads from responses.
type countingDoer struct {
	inner *http.Client
	read  *atomic.Int64
}

func (c countingDoer) Do(req *http.Request) (*http.Response, error) {
	resp, err := c.inner.Do(req)
	if err == nil && resp.Body != nil {
		resp.Body = &countingBody{ReadCloser: resp.Body, n: c.read}
	}
	return resp, err
}

type countingBody struct {
	io.ReadCloser
	n *atomic.Int64
}

// Read hands out at most 32 KiB a call, as a connection does when the data comes in small segments: where a refusal
// lands then depends only on the charging, not on how much the kernel had buffered.
func (b *countingBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p[:min(len(p), 32<<10)])
	b.n.Add(int64(n))
	return n, err
}

// sdkLambdaServerCounting also reports how many bytes of the responses the SDK pulled off the connection.
func sdkLambdaServerCounting(t *testing.T, bodyBytes int, gate <-chan struct{}) (client *lambda.Client, calls *atomic.Int32, read *atomic.Int64) {
	t.Helper()
	calls, read = new(atomic.Int32), new(atomic.Int64)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		calls.Add(1)
		if gate != nil {
			select {
			case <-gate:
			case <-r.Context().Done():
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"statusCode":200,"headers":{"Content-Type":"text/plain"},"body":"`)
		chunk := strings.Repeat("r", 64<<10)
		for sent := 0; sent < bodyBytes; sent += len(chunk) {
			if _, err := io.WriteString(w, chunk[:min(len(chunk), bodyBytes-sent)]); err != nil {
				return
			}
		}
		_, _ = io.WriteString(w, `"}`)
	}))
	t.Cleanup(ts.Close)
	return lambda.New(lambda.Options{
		Region:       "us-east-1",
		Credentials:  aws.AnonymousCredentials{},
		BaseEndpoint: aws.String(ts.URL),
		HTTPClient:   iapruntime.NewChargingHTTPClient(countingDoer{inner: ts.Client(), read: read}),
	}), calls, read
}

// The SDK used to read a whole response (a buffer of up to ~8 MiB for a 6 MiB one) before the budget was asked: with
// every slot in flight that was more than GOMEMLIMIT. Now the read itself is charged, and refused.
func TestLambdaResponseIsRefusedWhileItIsReadNotAfter(t *testing.T) {
	client, calls, read := sdkLambdaServerCounting(t, 6<<20, nil)
	// A pool of 8 MiB: a 6 MiB response is charged 2x while it is read (12 MiB), so it is cut off part-way.
	l := newLaunch(t, Config{ResponseBufferBytes: 8 << 20, ResponseBufferAppPercent: noShare}, nil,
		[]state.RouteRecord{lambdaRoute("app_a", "a.localhost")}, []state.ACLRecord{acl("app_a", "public")})
	l.srv.cfg.LambdaClient = client

	rec := l.do(newReq(http.MethodGet, "a.localhost", "/big", ""))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("got %d %q, want 503", rec.Code, rec.Body.String())
	}
	body := strings.ToLower(rec.Body.String())
	if rec.Header().Get("Retry-After") != "" || rec.Header().Get(undeliveredHeader) != "" ||
		strings.Contains(body, "try again") || strings.Contains(body, "retry shortly") {
		t.Errorf("the function ran: the answer must not invite a retry: %v %q", rec.Header(), rec.Body.String())
	}
	if n := calls.Load(); n != 1 {
		t.Errorf("the function was invoked %d times (the SDK retried a call that had run)", n)
	}
	// The point: the refusal came while reading. Charged 2x as it is read, an 8 MiB pool is over at 4 MiB of a 6 MiB
	// payload; if the SDK had been left to read it all, this would be the whole 6 MiB.
	if got := read.Load(); got <= 4<<20 || got >= 5<<20+512<<10 {
		t.Errorf("%d bytes of a 6 MiB response were read before it was refused, want just over 4 MiB", got)
	}
	if n := l.srv.responses.inUse(); n != 0 {
		t.Errorf("%d response-pool bytes leaked", n)
	}
	if n := l.srv.limiter.count("app_a") + l.srv.lambdaLimiter.count("") + int(l.srv.requests.inUse()); n != 0 {
		t.Errorf("slots or request charge leaked: %d", n)
	}

	// What fits is served, byte for byte.
	client2, _ := sdkLambdaServer(t, 1<<20, nil)
	l.srv.cfg.LambdaClient = client2
	rec = l.do(newReq(http.MethodGet, "a.localhost", "/ok", ""))
	if rec.Code != http.StatusOK || rec.Body.Len() != 1<<20 {
		t.Fatalf("a 1 MiB response: got %d with %d bytes", rec.Code, rec.Body.Len())
	}
	if n := l.srv.responses.inUse(); n != 0 {
		t.Errorf("%d response-pool bytes leaked after a served response", n)
	}
}

// The pool is the bound however many invocations return at once: 20 apps' functions answer together with 3 MiB each
// and the response pool never holds more than it has (reserve is atomic), while the ones that don't fit are refused.
func TestConcurrentLargeResponsesNeverExceedThePool(t *testing.T) {
	gate := make(chan struct{})
	client, _ := sdkLambdaServer(t, 3<<20, gate)
	const apps = 12
	var routes []state.RouteRecord
	var acls []state.ACLRecord
	for i := 0; i < apps; i++ {
		id := "app_" + string(rune('a'+i))
		routes = append(routes, lambdaRoute(id, id+".localhost"))
		acls = append(acls, acl(id, "public"))
	}
	const pool = 24 << 20
	l := newLaunch(t, Config{ResponseBufferBytes: pool, ResponseBufferAppPercent: noShare}, nil, routes, acls)
	l.srv.cfg.LambdaClient = client

	var chans []<-chan *httptest.ResponseRecorder
	for i := 0; i < apps; i++ {
		chans = append(chans, l.doAsync(newReq(http.MethodGet, "app_"+string(rune('a'+i))+".localhost", "/", "")))
	}
	waitFor(t, "all invocations running", func() bool { return l.srv.lambdaLimiter.count("") == apps })

	var peak atomic.Int64
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			default:
				if v := l.srv.responses.inUse(); v > peak.Load() {
					peak.Store(v)
				}
			}
		}
	}()
	close(gate)
	ok, refused := 0, 0
	for _, ch := range chans {
		switch rec := result(t, ch); rec.Code {
		case http.StatusOK:
			ok++
		case http.StatusServiceUnavailable:
			refused++
		default:
			t.Errorf("unexpected status %d", rec.Code)
		}
	}
	close(stop)
	<-done
	if peak.Load() > pool {
		t.Fatalf("the response pool held %d bytes, over its %d", peak.Load(), int64(pool))
	}
	// Twelve responses of 9 MiB can't all fit a 24 MiB pool. How many are served depends on how the reads interleave (in
	// lockstep they can all stall at 2 MiB each, and all be refused), so only the refusals are required.
	if refused == 0 {
		t.Errorf("%d served, %d refused: expected some refused (3 MiB x 3 = 9 MiB each into a 24 MiB pool)", ok, refused)
	}
	if n := l.srv.responses.inUse(); n != 0 {
		t.Errorf("%d bytes leaked", n)
	}
}

// ---- Request bodies and responses are separate pools ----

// Eight stalled chunked uploads across four apps filled the one 128 MiB budget, and then a victim's body-less GET
// invoked its function and got 503 when its response didn't fit. Uploads can't take what responses need any more.
func TestStalledUploadsCannotStarveResponses(t *testing.T) {
	lam := newLambdaRecorder()
	var routes []state.RouteRecord
	var acls []state.ACLRecord
	for _, id := range []string{"app_1", "app_2", "app_3", "app_4", "victim"} {
		routes = append(routes, lambdaRoute(id, id+".localhost"))
		acls = append(acls, acl(id, "public"))
	}
	l := newLaunch(t, Config{RequestBufferBytes: 4 << 20, RequestBufferAppPercent: noShare, ResponseBufferBytes: 4 << 20, ResponseBufferAppPercent: noShare}, lam, routes, acls)
	lam.replyBytes = 300 << 10

	var writers []*io.PipeWriter
	for i := 0; i < 8; i++ {
		pr, pw := io.Pipe()
		writers = append(writers, pw)
		req := httptest.NewRequest(http.MethodPost, "http://app_"+string(rune('1'+i%4))+".localhost/upload", pr)
		req.ContentLength = -1
		l.doAsync(req)
		go func() { _, _ = pw.Write([]byte(strings.Repeat("u", 300_000))) }() // a 512 KiB buffer each: 4 MiB in all
	}
	t.Cleanup(func() {
		for _, pw := range writers {
			pw.Close()
		}
	})
	waitFor(t, "the request pool full of stalled uploads", func() bool { return l.srv.requests.inUse() == 8*(512<<10) })

	// Another upload has nowhere to go...
	if rec := l.do(newReq(http.MethodPost, "victim.localhost", "/upload", "x")); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("an upload into a full request pool: got %d, want 503", rec.Code)
	}
	// ...but the victim's GET is invoked and its response held and served.
	rec := l.do(newReq(http.MethodGet, "victim.localhost", "/page", ""))
	if rec.Code != http.StatusOK || rec.Body.Len() != 300<<10 {
		t.Fatalf("a body-less GET while uploads fill the request pool: got %d with %d bytes", rec.Code, rec.Body.Len())
	}
}

// A body is charged for the buffer holding it while it is received (1x), and topped up to what the invocation holds
// when the request is about to be invoked.
func TestRequestBodiesAreChargedOnceWhileReceivedAndToppedUpAtInvoke(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{})
	gate := lam.gate("arn:app_a")
	pr, pw := io.Pipe()
	req := httptest.NewRequest(http.MethodPost, "http://a.localhost/upload", pr)
	req.ContentLength = -1
	done := l.doAsync(req)
	go func() { _, _ = pw.Write([]byte(strings.Repeat("u", 100_000))) }()
	waitFor(t, "the first 100 KB buffered", func() bool { return l.srv.requests.inUse() == 128<<10 })
	if l.srv.limiter.count("app_a") != 0 {
		t.Error("a slot is held while the body is being received")
	}
	pw.Close()
	waitFor(t, "invoked", func() bool { return len(lam.seen()) == 1 })
	const capacity, length = 128 << 10, 100_000
	if got, want := l.srv.requests.inUse(), int64(capacity+(lambdaBodyCost-1)*length); got != want {
		t.Errorf("charged %d while invoked, want %d (the buffer, plus %d x the body)", got, want, lambdaBodyCost-1)
	}
	close(gate)
	result(t, done)
	waitFor(t, "released", func() bool { return l.srv.requests.inUse() == 0 })
}

// The top-up is refused before the function is invoked, not after.
func TestTopUpThatDoesntFitIsRefusedBeforeInvoking(t *testing.T) {
	l, lam := twoLambdaApps(t, Config{RequestBufferBytes: 3 << 20, RequestBufferAppPercent: noShare})
	rec := l.do(newReq(http.MethodPost, "a.localhost", "/upload", strings.Repeat("x", 1<<20))) // 1 MiB fits; x4 doesn't
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") == "" || rec.Header().Get(undeliveredHeader) != "1" {
		t.Fatalf("got %d %v, want 503 with Retry-After, undelivered", rec.Code, rec.Header())
	}
	if len(lam.seen()) != 0 {
		t.Error("the function ran")
	}
	if n := l.srv.requests.inUse() + int64(l.srv.limiter.count("app_a")) + int64(l.srv.lambdaLimiter.count("")); n != 0 {
		t.Errorf("%d leaked", n)
	}
}

// With the defaults, an app's five concurrent 3 MB uploads (declared or chunked) all go through: with the old 128 MB
// budget and a 25% share, the third got 429.
func TestFiveConcurrentThreeMBUploadsPerAppFit(t *testing.T) {
	for _, chunked := range []bool{false, true} {
		name := "declared length"
		if chunked {
			name = "chunked"
		}
		t.Run(name, func(t *testing.T) {
			l, lam := twoLambdaApps(t, Config{})
			gate := lam.gate("arn:app_a")
			body := strings.Repeat("m", 3_000_000)
			var chans []<-chan *httptest.ResponseRecorder
			for i := 0; i < 5; i++ {
				req := httptest.NewRequest(http.MethodPost, "http://a.localhost/upload", strings.NewReader(body))
				if chunked {
					req.Body = io.NopCloser(strings.NewReader(body))
					req.ContentLength = -1
				}
				chans = append(chans, l.doAsync(req))
			}
			waitFor(t, "five uploads invoked", func() bool { return len(lam.seen()) == 5 })
			close(gate)
			for i, ch := range chans {
				if rec := result(t, ch); rec.Code != http.StatusOK {
					t.Errorf("upload %d: got %d %q", i, rec.Code, rec.Body.String())
				}
			}
		})
	}
}

// ---- A per-owner cap, and the SQLite queue before the task's slot ----

func TestPerOwnerCapCountsAllTheOwnersApps(t *testing.T) {
	lam := newLambdaRecorder()
	other := lambdaRoute("app_c", "c.localhost")
	other.OwnerEmail = "someone-else@acme.com"
	routes := []state.RouteRecord{lambdaRoute("app_a", "a.localhost"), lambdaRoute("app_b", "b.localhost"), other}
	l := newLaunch(t, Config{MaxInFlightPerOwner: 2, MaxInFlightPerApp: 20}, lam, routes,
		[]state.ACLRecord{acl("app_a", "public"), acl("app_b", "public"), acl("app_c", "public")})
	gateA, gateB := lam.gate("arn:app_a"), lam.gate("arn:app_b")
	a1 := l.doAsync(newReq(http.MethodGet, "a.localhost", "/", ""))
	b1 := l.doAsync(newReq(http.MethodGet, "b.localhost", "/", ""))
	waitFor(t, "the owner's two invocations", func() bool { return len(lam.seen()) == 2 })

	over := l.do(newReq(http.MethodGet, "a.localhost", "/", ""))
	if over.Code != http.StatusTooManyRequests || over.Header().Get("Retry-After") == "" || over.Header().Get(undeliveredHeader) != "1" {
		t.Fatalf("third request of the owner: got %d %v, want 429 with Retry-After, undelivered", over.Code, over.Header())
	}
	if !strings.Contains(over.Body.String(), "owner") {
		t.Errorf("the message doesn't say it is the owner's cap: %q", over.Body.String())
	}
	if rec := l.do(newReq(http.MethodGet, "c.localhost", "/", "")); rec.Code != http.StatusOK {
		t.Fatalf("another owner's app: got %d, want 200", rec.Code)
	}
	close(gateA)
	close(gateB)
	result(t, a1)
	result(t, b1)
	waitFor(t, "owner slots released", func() bool { return l.srv.ownerLimiter.count(ownerKey(routes[0])) == 0 })
	if rec := l.do(newReq(http.MethodGet, "a.localhost", "/", "")); rec.Code != http.StatusOK {
		t.Fatalf("after completion: got %d", rec.Code)
	}
}

// Requests queued behind an app's SQLite lock hold no slot of the task: they used to take one each while they waited.
func TestRequestsQueuedForSQLiteDontHoldTaskSlots(t *testing.T) {
	lam := newLambdaRecorder()
	sqliteApp := lambdaRoute("app_a", "a.localhost")
	sqliteApp.DBEngine = "sqlite"
	l := newLaunch(t, Config{MaxLambdaInFlight: 2}, lam,
		[]state.RouteRecord{sqliteApp, lambdaRoute("app_b", "b.localhost")},
		[]state.ACLRecord{acl("app_a", "public"), acl("app_b", "public")})
	gate := lam.gate("arn:app_a")
	first := l.doAsync(newReq(http.MethodGet, "a.localhost", "/", ""))
	waitFor(t, "the first request running", func() bool { return len(lam.seen()) == 1 })
	var queued []<-chan *httptest.ResponseRecorder
	for i := 0; i < 5; i++ {
		queued = append(queued, l.doAsync(newReq(http.MethodGet, "a.localhost", "/", "")))
	}
	waitFor(t, "the others queued on the app's slot", func() bool { return l.srv.limiter.count("app_a") == 6 })
	if n := l.srv.lambdaLimiter.count(""); n != 1 {
		t.Fatalf("%d task slots held, want 1: the queued requests hold the task's slots", n)
	}
	if rec := l.do(newReq(http.MethodGet, "b.localhost", "/", "")); rec.Code != http.StatusOK {
		t.Fatalf("another app while a SQLite queue waits: got %d, want 200", rec.Code)
	}
	close(gate)
	result(t, first)
	for _, ch := range queued {
		if rec := result(t, ch); rec.Code != http.StatusOK {
			t.Errorf("queued request: got %d", rec.Code)
		}
	}
}

// ---- Webhook rules that fold to the same path ----

func sigWith(secret, body string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(body))
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

// `GET /Hooks/Events` (key A) and `POST /hooks/events` (key B) used to be accepted together, and a request matched the
// first rule's spelling with the second's method and verifier. Each request is bound to one rule now.
func TestWebhookRulesThatFoldTogetherAreNeverMixed(t *testing.T) {
	lam := newLambdaRecorder()
	route := lambdaRoute("app_l", "l.localhost")
	route.Webhooks = []state.WebhookRule{
		{Path: "/Hooks/Events", Methods: []string{"GET"}, Verify: &state.WebhookVerify{Type: "hmac-sha256", Header: "X-A-Sig", SecretEnv: "A_SECRET", Prefix: "sha256="}},
		{Path: "/hooks/events", Methods: []string{"POST"}, Verify: &state.WebhookVerify{Type: "hmac-sha256", Header: "X-B-Sig", SecretEnv: "B_SECRET", Prefix: "sha256="}},
	}
	l := newLaunch(t, Config{}, lam, []state.RouteRecord{route}, []state.ACLRecord{acl("app_l", "public")})
	l.srv.cfg.Secrets = &stubSecrets{app: map[string]string{"A_SECRET": "secret-a", "B_SECRET": "secret-b"}}

	send := func(method, path, header, secret, body string) int {
		req := newReq(method, "l.localhost", path, body)
		if header != "" {
			req.Header.Set(header, sigWith(secret, body))
		}
		return l.do(req).Code
	}
	// Each rule works with its own spelling, method and verifier.
	if got := send("POST", "/hooks/events", "X-B-Sig", "secret-b", `{"b":1}`); got != 200 {
		t.Errorf("rule B's own request: got %d", got)
	}
	if got := send("GET", "/Hooks/Events", "X-A-Sig", "secret-a", ""); got != 200 {
		t.Errorf("rule A's own request: got %d", got)
	}
	// A's key doesn't open B's rule, nor the other way round.
	if got := send("POST", "/hooks/events", "X-A-Sig", "secret-a", `{"b":1}`); got != 401 {
		t.Errorf("rule B's request signed with A's key: got %d, want 401", got)
	}
	if got := send("GET", "/Hooks/Events", "X-B-Sig", "secret-b", ""); got != 401 {
		t.Errorf("rule A's request signed with B's key: got %d, want 401", got)
	}
	// The spelling is the selected rule's: POST is B's method, so /Hooks/Events is the wrong spelling for it, and GET is
	// A's.
	if got := send("POST", "/Hooks/Events", "X-B-Sig", "secret-b", `{"b":1}`); got != 400 {
		t.Errorf("POST in A's spelling: got %d, want 400", got)
	}
	if got := send("GET", "/hooks/events", "X-A-Sig", "secret-a", ""); got != 400 {
		t.Errorf("GET in B's spelling: got %d, want 400", got)
	}
	if n := len(lam.seen()); n != 2 {
		t.Errorf("%d requests reached the app, want the 2 correct ones", n)
	}
}

func TestMatchWebhookBindsOneRule(t *testing.T) {
	rules := []state.WebhookRule{
		{Path: "/Hooks/Events", Methods: []string{"GET"}},
		{Path: "/hooks/events", Methods: []string{"POST", "PUT"}},
	}
	canon := gateKey("/hooks/events")
	cases := []struct {
		method, wantPath string
		ok               bool
	}{
		{"GET", "/Hooks/Events", true},
		{"HEAD", "/Hooks/Events", true},
		{"POST", "/hooks/events", true},
		{"PUT", "/hooks/events", true},
		{"DELETE", "/Hooks/Events", false}, // no rule lists it: the first rule's spelling, 405
	}
	for _, c := range cases {
		m := matchWebhook(rules, c.method, canon)
		if !m.pathMatched || m.methodOK != c.ok || m.path != c.wantPath {
			t.Errorf("%s: %+v, want path %q ok=%v", c.method, m, c.wantPath, c.ok)
		}
		if c.ok && m.rule.Path != m.path {
			t.Errorf("%s: path %q isn't the selected rule's (%q)", c.method, m.path, m.rule.Path)
		}
	}
	if got := strings.Join(matchWebhook(rules, "DELETE", canon).allowed, ","); got != "GET,POST,PUT" {
		t.Errorf("Allow = %q", got)
	}
}

// ---- The unsigned GET handshake of webhook providers ----

func TestBodylessGetToAWebhookPathIsTheProvidersHandshake(t *testing.T) {
	for tier, build := range tierFixtures(t) {
		t.Run(tier, func(t *testing.T) {
			l, be, host := build()
			for _, method := range []string{"GET", "HEAD"} {
				rec := l.do(newReq(method, host, hookPath+"?hub.mode=subscribe&hub.challenge=42", ""))
				if rec.Code != http.StatusOK {
					t.Errorf("%s handshake: got %d, want 200", method, rec.Code)
				}
			}
			got := be.seen()
			if len(got) != 2 {
				t.Fatalf("the app saw %d requests, want 2", len(got))
			}
			for _, g := range got {
				if g.header["x-easier-actor-type"] != "anonymous" || g.header["x-easier-user-role"] != "public" {
					t.Errorf("the handshake reached the app as %v / %v, want an anonymous visitor", g.header["x-easier-actor-type"], g.header["x-easier-user-role"])
				}
			}
			// Everything else the rule doesn't list is still refused, signed or not; so is the wrong spelling.
			for name, req := range map[string]*http.Request{
				"GET with a body":  newReq("GET", host, hookPath, "x"),
				"PUT":              newReq("PUT", host, hookPath, ""),
				"DELETE":           newReq("DELETE", host, hookPath, ""),
				"POST (unsigned)":  newReq("POST", host, hookPath, "{}"),
				"GET, other case":  newReq("GET", host, "/Hooks/Stripe", ""),
				"GET with chunked": chunkedGet(host, hookPath),
			} {
				rec := l.do(req)
				want := http.StatusMethodNotAllowed
				switch name {
				case "POST (unsigned)":
					want = http.StatusUnauthorized
				case "GET, other case":
					want = http.StatusBadRequest
				}
				if rec.Code != want {
					t.Errorf("%s: got %d, want %d", name, rec.Code, want)
				}
			}
			if n := len(be.seen()); n != 2 {
				t.Errorf("a refused request reached the app (%d requests)", n)
			}
		})
	}
}

func chunkedGet(host, target string) *http.Request {
	req := httptest.NewRequest("GET", "http://"+host+target, io.NopCloser(strings.NewReader("")))
	req.ContentLength = -1
	return req
}

// The handshake is an ordinary request to the app, not a way around its sign-in: on a private app it is sent to sign in.
func TestHandshakeOnAPrivateAppStillNeedsASession(t *testing.T) {
	lam := newLambdaRecorder()
	l := newLaunch(t, Config{ControlPlaneURL: "http://cp.invalid"}, lam,
		[]state.RouteRecord{lambdaRoute("app_p", "p.localhost")},
		[]state.ACLRecord{acl("app_p", "restricted", state.ACLGrant{PrincipalType: "user", PrincipalID: "usr_ann", Role: "user"})})
	rec := l.do(newReq("GET", "p.localhost", hookPath, ""))
	if rec.Code != http.StatusFound || len(lam.seen()) != 0 {
		t.Fatalf("got %d, app reached %d times; want a redirect to sign in", rec.Code, len(lam.seen()))
	}
	signed := newReq("POST", "p.localhost", hookPath, `{"x":1}`)
	signed.Header.Set("X-Hub-Signature-256", hmacSig(`{"x":1}`))
	if rec := l.do(signed); rec.Code != http.StatusOK {
		t.Fatalf("a signed POST to a private app's webhook: got %d", rec.Code)
	}
}

// A webhook on "/" mustn't make the app's home page answer 405.
func TestWebhookOnTheRootDoesNotBreakGetOfTheRoot(t *testing.T) {
	lam := newLambdaRecorder()
	route := lambdaRoute("app_r", "r.localhost")
	route.Webhooks[0].Path = "/"
	route.Crons = nil
	l := newLaunch(t, Config{}, lam, []state.RouteRecord{route}, []state.ACLRecord{acl("app_r", "public")})
	for _, p := range []string{"/", "/about", "/?x=1"} {
		if rec := l.do(newReq("GET", "r.localhost", p, "")); rec.Code != http.StatusOK {
			t.Errorf("GET %s: got %d, want 200", p, rec.Code)
		}
	}
	if rec := l.do(newReq("POST", "r.localhost", "/", `{}`)); rec.Code != http.StatusUnauthorized {
		t.Errorf("unsigned POST /: got %d, want 401", rec.Code)
	}
	if rec := l.do(newReq("PUT", "r.localhost", "/", "")); rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("PUT /: got %d, want 405", rec.Code)
	}
}

// ---- Gate near misses: the same checks on the canonical and the param-stripped form, any non-name character ----

func TestNearMissOfCanonicalAndParamStrippedForms(t *testing.T) {
	keys := []string{gateKey("/hooks/events")}
	near := []string{
		"/hooks;v=1/events.json", // strips to /hooks/events.json
		"/hooks;v=1/events/sub",
		"/hooks;v=1/events",
		"/hooks/events.json",
		"/hooks/events;v=1",
		"/hooks/events/sub",
		"/hooks/events,x",
		"/hooks/events:x",
		"/hooks/events@x",
		"/hooks/events!",
		"/hooks/events%",
		"/hooks/events ",
		"/hooks/events\n",
		"/hooks/events\t",
		"/hooks/events\u00e9",
		"/hooks/events;v=1/sub;w=2",
	}
	for _, p := range near {
		if !nearMiss(foldPath(p), keys) {
			t.Errorf("nearMiss(%q) = false, want true", p)
		}
	}
	notNear := []string{"/hooks/events2", "/hooks/events-x", "/hooks/events_x", "/hooks/events~x", "/hooks/event", "/hooks", "/x/hooks/events", "/hooks/eventsX"}
	for _, p := range notNear {
		if nearMiss(foldPath(p), keys) {
			t.Errorf("nearMiss(%q) = true, want false (a different route)", p)
		}
	}
	if nearMiss("/", []string{"/"}) || nearMiss("/about", []string{"/"}) || nearMiss("/.well-known/x", []string{"/"}) {
		t.Error("a gate on / treats ordinary paths as near misses")
	}
	if !nearMiss("/;x=1", []string{"/"}) {
		t.Error("/;x=1 isn't a near miss of a gate on /")
	}
}

// The same on both tiers, through the whole handler: every one of these used to reach the app (or a signed replay on
// another route) as a plain visitor.
func TestCombinedNormalisationAndOddSeparatorsNeverReachTheApp(t *testing.T) {
	paths := []string{
		"/hooks;v=1/stripe.json", "/hooks;v=1/stripe/sub", "/hooks;v=1/stripe;w=2",
		"/hooks/stripe%0A", "/hooks/stripe%0a", "/hooks/stripe%20", "/hooks/stripe%09", "/hooks/stripe,x", "/hooks/stripe%2Cx",
		"/hooks/stripe:x", "/hooks/stripe@x", "/hooks/stripe!", "/hooks/stripe%25", "/hooks/stripe%C3%A9",
	}
	for tier, build := range tierFixtures(t) {
		t.Run(tier, func(t *testing.T) {
			for _, p := range paths {
				l, be, host := build()
				for _, method := range []string{"GET", "POST"} {
					req := newReq(method, host, p, "")
					if method == "POST" {
						req = newReq(method, host, p, `{"x":1}`)
						req.Header.Set("X-Hub-Signature-256", hmacSig(`{"x":1}`))
					}
					rec := l.do(req)
					if rec.Code != http.StatusBadRequest {
						t.Errorf("%s %q: got %d, want 400", method, p, rec.Code)
					}
					if !strings.Contains(rec.Body.String(), "reserved") {
						t.Errorf("%s %q: the message doesn't say the path is reserved: %q", method, p, rec.Body.String())
					}
				}
				if n := len(be.seen()); n != 0 {
					t.Errorf("%q reached the app %d time(s)", p, n)
				}
			}
			// And for a cron path.
			l, be, host := build()
			appID := map[string]string{"lambda": "app_l", "container": "app_c"}[tier]
			for _, p := range []string{"/cron;x=1/daily.json", "/cron/daily%0A", "/cron/daily,x", "/cron/daily%20"} {
				req := newReq("POST", host, p, "")
				req.Header.Set("X-Easier-Cron-Signature", cronSig(appID, cronPath))
				if rec := l.do(req); rec.Code != http.StatusBadRequest {
					t.Errorf("cron %q: got %d, want 400", p, rec.Code)
				}
			}
			if n := len(be.seen()); n != 0 {
				t.Errorf("a cron near miss reached the app %d time(s)", n)
			}
		})
	}
}

// A request to the gated path itself in the wrong spelling gets the other message (the path is configured exactly).
func TestSpellingOfTheGatedPathItselfStillSaysSo(t *testing.T) {
	l, _, host := tierFixtures(t)["lambda"]()
	rec := l.do(newReq("POST", host, "/Hooks/Stripe", `{}`))
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "exactly as configured") {
		t.Fatalf("got %d %q", rec.Code, rec.Body.String())
	}
}

// A gate path with a trailing slash (Django's path('webhooks/stripe/')) is matched in exactly that form.
func TestGatePathWithATrailingSlashIsMatchedExactly(t *testing.T) {
	for tier, build := range tierFixtures(t) {
		t.Run(tier, func(t *testing.T) {
			l, be, host := build()
			routes := l.st
			_ = routes
			// Rebuild the route with a trailing-slash webhook path.
			route, _ := l.st.RouteForHost(host)
			route.Webhooks[0].Path = hookPath + "/"
			snapshot := state.Snapshot{EnvID: "test", Routes: []state.RouteRecord{route}, ACLs: []state.ACLRecord{acl(route.AppID, "public")}}
			l.st.ApplySnapshot(snapshot)

			signed := newReq("POST", host, hookPath+"/", `{"x":1}`)
			signed.Header.Set("X-Hub-Signature-256", hmacSig(`{"x":1}`))
			if rec := l.do(signed); rec.Code != http.StatusOK {
				t.Fatalf("exact form: got %d %q", rec.Code, rec.Body.String())
			}
			bare := newReq("POST", host, hookPath, `{"x":1}`)
			bare.Header.Set("X-Hub-Signature-256", hmacSig(`{"x":1}`))
			if rec := l.do(bare); rec.Code != http.StatusBadRequest {
				t.Fatalf("without the slash: got %d, want 400", rec.Code)
			}
			if got := be.seen(); len(got) != 1 || got[0].path != hookPath+"/" {
				t.Fatalf("the app saw %+v", got)
			}
		})
	}
}

// ---- Cross-site: any cookie counts for a same-site request ----

func TestSameSiteWritesWithAnyCookieAreRefused(t *testing.T) {
	type tc struct {
		name   string
		method string
		hdr    map[string]string
		cookie string
		want   int
	}
	cases := []tc{
		{"same-site POST with an app cookie", "POST", map[string]string{"Sec-Fetch-Site": "same-site"}, "theme=dark", 403},
		{"same-site PUT with cookies", "PUT", map[string]string{"Sec-Fetch-Site": "same-site"}, "a=1; b=2", 403},
		{"same-site WebSocket with an app cookie", "GET", map[string]string{"Sec-Fetch-Site": "same-site", "Connection": "Upgrade", "Upgrade": "websocket"}, "sid=x", 403},
		{"same-site POST without cookies", "POST", map[string]string{"Sec-Fetch-Site": "same-site"}, "", 200},
		{"same-site GET with an app cookie", "GET", map[string]string{"Sec-Fetch-Site": "same-site"}, "theme=dark", 200},
		{"same-origin POST with an app cookie", "POST", map[string]string{"Sec-Fetch-Site": "same-origin"}, "theme=dark", 200},
		{"cross-site POST with an app cookie only (browser's SameSite rules decide)", "POST", map[string]string{"Sec-Fetch-Site": "cross-site"}, "theme=dark", 200},
		// Safari before 16.4 sends no Sec-Fetch-Site: the Origin rule covers the app's own cookies, not only the session.
		{"no Sec-Fetch-Site, sibling Origin, app cookie only", "POST", map[string]string{"Origin": "https://evil.localhost"}, "theme=dark", 403},
		{"no Sec-Fetch-Site, Origin null, app cookie only", "POST", map[string]string{"Origin": "null"}, "theme=dark", 403},
		{"no Sec-Fetch-Site, sibling Origin, app cookie only, PATCH", "PATCH", map[string]string{"Origin": "https://evil.localhost"}, "a=1; b=2", 403},
		{"no Sec-Fetch-Site, sibling Origin, app cookie only, WebSocket", "GET", map[string]string{"Origin": "https://evil.localhost", "Connection": "Upgrade", "Upgrade": "websocket"}, "sid=x", 403},
		{"no Sec-Fetch-Site, own Origin, app cookie", "POST", map[string]string{"Origin": "https://{host}"}, "theme=dark", 200},
		{"no Sec-Fetch-Site, no Origin, app cookie", "POST", nil, "theme=dark", 200},
		{"no Sec-Fetch-Site, sibling Origin, no cookie at all (curl)", "POST", map[string]string{"Origin": "https://evil.localhost"}, "", 200},
		{"no Sec-Fetch-Site, sibling Origin, app cookie only, GET is safe", "GET", map[string]string{"Origin": "https://evil.localhost"}, "theme=dark", 200},
		{"curl with a cookie", "POST", nil, "theme=dark", 200},
		// A genuinely foreign origin with only the app's own cookies is left to SameSite, as with cross-site: Sign in with
		// Apple's form_post on iOS 15, SAML POST bindings, payment returns.
		{"no Sec-Fetch-Site, Apple form_post, app cookie only", "POST", map[string]string{"Origin": "https://appleid.apple.com"}, "connect.sid=s%3Aabc", 200},
		{"no Sec-Fetch-Site, SAML IdP POST, app cookie only", "POST", map[string]string{"Origin": "https://idp.example.com"}, "state=xyz", 200},
		{"no Sec-Fetch-Site, the parent domain itself, app cookie only", "POST", map[string]string{"Origin": "https://localhost"}, "theme=dark", 403},
		{"no Sec-Fetch-Site, unparseable Origin, app cookie only", "POST", map[string]string{"Origin": "://"}, "theme=dark", 403},
	}
	for tier, build := range tierFixtures(t) {
		t.Run(tier, func(t *testing.T) {
			for _, c := range cases {
				l, be, host := build()
				req := newReq(c.method, host, "/api", "")
				for k, v := range c.hdr {
					req.Header.Set(k, strings.ReplaceAll(v, "{host}", host))
				}
				if c.cookie != "" {
					req.Header.Set("Cookie", c.cookie)
				}
				before := len(be.seen())
				rec := l.do(req)
				if rec.Code != c.want {
					t.Errorf("%s: got %d, want %d", c.name, rec.Code, c.want)
				}
				if c.want == 403 && len(be.seen()) != before {
					t.Errorf("%s: a refused request reached the app", c.name)
				}
			}
		})
	}
}

func TestOptOutAlsoCoversAppCookies(t *testing.T) {
	lam := newLambdaRecorder()
	route := lambdaRoute("app_o", "o.localhost")
	route.AllowCrossSiteRequests = true
	l := newLaunch(t, Config{}, lam, []state.RouteRecord{route}, []state.ACLRecord{acl("app_o", "public")})
	req := newReq("POST", "o.localhost", "/api", "")
	req.Header.Set("Sec-Fetch-Site", "same-site")
	req.Header.Set("Cookie", "theme=dark")
	if rec := l.do(req); rec.Code != http.StatusOK {
		t.Fatalf("with allow_cross_site_requests: got %d", rec.Code)
	}
	// The Origin fallback (no Sec-Fetch-Site) is the app's to opt out of too.
	req = newReq("POST", "o.localhost", "/api", "")
	req.Header.Set("Origin", "https://evil.localhost")
	req.Header.Set("Cookie", "theme=dark")
	if rec := l.do(req); rec.Code != http.StatusOK {
		t.Fatalf("with allow_cross_site_requests, Origin rule: got %d", rec.Code)
	}
}

// ---- return_to: the path is judged strictly, the query is the app's own ----

func TestReturnToKeepsAnEncodedBackslashInTheQuery(t *testing.T) {
	keep := map[string]string{
		"/files?path=C%3A%5CUsers":         "/files?path=C%3A%5CUsers",
		"/files?path=C%3A%5cUsers&x=1":     "/files?path=C%3A%5cUsers&x=1",
		"/files?path=%255C":                "/files?path=%255C",
		"/files/x?next=%2F%2Fevil.test":    "/files/x?next=%2F%2Fevil.test",
		"/doc#section%5C1":                 "/doc#section%5C1",
		"/files?path=C%3A%5CUsers#a%5Cb":   "/files?path=C%3A%5CUsers#a%5Cb",
		"/a/b/?q=%5C&r=%0A":                "/a/b/?q=%5C&r=%0A",
		"/search?q=a%5Cb%2F..%2Fc":         "/search?q=a%5Cb%2F..%2Fc",
		"/files?path=..%5C..%5Cwindows":    "/files?path=..%5C..%5Cwindows",
		"/files?path=%2e%2e%2f%2e%2e/etc/": "/files?path=%2e%2e%2f%2e%2e/etc/",
	}
	for in, want := range keep {
		if got := sanitizeReturnTo(in); got != want {
			t.Errorf("sanitizeReturnTo(%q) = %q, want it kept as %q", in, got, want)
		}
	}
	// The attacks are all in the path, or raw: still sent to /.
	for _, in := range []string{
		"/x/../%5Cevil.example", "/%5Cevil.example", "/a%5Cb?x=1", "/%255Cevil.example", "/\\evil.example", "//evil.example",
		"/%2F/evil.example", "/%09/evil.example", "/%0d%0aSet-Cookie:x=1", "/a/../b?x=1", "/a/%2e%2e/b?x=1",
		"/files?path=C:\\Users", "/files?x=1\r\nSet-Cookie: a=b", "/ok?x=1\x00", "/a\tb?x=1", "/a?x=1#\x7f",
	} {
		if got := sanitizeReturnTo(in); got != "/" {
			t.Errorf("sanitizeReturnTo(%q) = %q, want /", in, got)
		}
	}
}

var _ = context.Background
