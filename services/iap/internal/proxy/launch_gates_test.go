package proxy

import (
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/Siemko/easier/services/iap/internal/state"
)

// tierFixture is one public app per tier (webhook and cron rules on both) with its recording backend. Public, so that
// a request that gets past the gates reaches the app as an ordinary visitor: that is the bypass.
func tierFixtures(t *testing.T) map[string]func() (*launch, backend, string) {
	return map[string]func() (*launch, backend, string){
		"lambda": func() (*launch, backend, string) {
			lam := newLambdaRecorder()
			l := newLaunch(t, Config{}, lam, []state.RouteRecord{lambdaRoute("app_l", "l-app.localhost")},
				[]state.ACLRecord{acl("app_l", "public")})
			return l, lam, "l-app.localhost"
		},
		"container": func() (*launch, backend, string) {
			c := newContainerRecorder(t)
			l := newLaunch(t, Config{}, nil, []state.RouteRecord{containerRoute("app_c", "c-app.localhost", c.srv.Listener.Addr().String())},
				[]state.ACLRecord{acl("app_c", "public")})
			return l, c, "c-app.localhost"
		},
	}
}

func TestGatedPathsCantBeReachedInAnotherSpelling(t *testing.T) {
	// Every one of these used to reach the app as an unsigned, ordinary visitor (or as another route's signed replay).
	variants := []struct {
		name, path string
		want       int
	}{
		{"case", "/Hooks/Stripe", 400},
		{"upper", "/HOOKS/STRIPE", 400},
		{"double-encoded letter", "/hooks/strip%2565", 400},
		{"single-encoded letter", "/hooks/strip%65", 400},
		{"double-encoded slash", "/hooks%252Fstripe", 400},
		{"encoded slash", "/hooks%2Fstripe", 400},
		{"encoded slash, lower hex", "/hooks%2fstripe", 400},
		{"traversal via encoded slash", "/admin/x/..%2F..%2Fhooks/stripe", 400},
		{"encoded dot segments", "/admin/%2e%2e/hooks/stripe", 400},
		{"double-encoded dot segments", "/admin/%252e%252e/hooks/stripe", 400},
		{"mixed case and encoding", "/Hooks/%73tripe", 400},
		{"trailing slash", "/hooks/stripe/", 400},
		{"doubled slash", "//hooks/stripe", 400},
		{"doubled slash inside", "/hooks//stripe", 400},
		{"encoded backslash", "/hooks%5Cstripe", 400},
		{"encoded NUL", "/hooks/stripe%00", 400},
		{"kelvin sign folds to k", "/hoo\u212As/stripe", 400},
		{"three rounds of encoding", "/hooks/strip%252565", 400},
	}
	crons := []struct{ name, path string }{
		{"case", "/Cron/Daily"},
		{"encoded", "/cron/dail%79"},
		{"double-encoded", "/cron/dail%2579"},
		{"trailing slash", "/cron/daily/"},
		{"traversal", "/x/..%2Fcron/daily"},
	}
	for tier, build := range tierFixtures(t) {
		t.Run(tier, func(t *testing.T) {
			for _, v := range variants {
				l, be, host := build()
				// Unsigned: must not reach the app.
				req := newReq(http.MethodPost, host, v.path, `{"x":1}`)
				if rec := l.do(req); rec.Code != v.want {
					t.Errorf("%s %q unsigned: got %d, want %d", v.name, v.path, rec.Code, v.want)
				}
				// A *signed* replay under the other spelling mustn't reach the app either (the signature is over the body only).
				signed := newReq(http.MethodPost, host, v.path, `{"x":1}`)
				signed.Header.Set("X-Hub-Signature-256", hmacSig(`{"x":1}`))
				if rec := l.do(signed); rec.Code != v.want {
					t.Errorf("%s %q signed: got %d, want %d", v.name, v.path, rec.Code, v.want)
				}
				if n := len(be.seen()); n != 0 {
					t.Errorf("%s %q: the app was reached %d time(s)", v.name, v.path, n)
				}
			}
			for _, c := range crons {
				l, be, host := build()
				appID := map[string]string{"lambda": "app_l", "container": "app_c"}[tier]
				req := newReq(http.MethodPost, host, c.path, "")
				req.Header.Set("X-Easier-Cron-Signature", cronSig(appID, cronPath))
				if rec := l.do(req); rec.Code != http.StatusBadRequest {
					t.Errorf("cron %s %q: got %d, want 400", c.name, c.path, rec.Code)
				}
				if n := len(be.seen()); n != 0 {
					t.Errorf("cron %s %q: the app was reached %d time(s)", c.name, c.path, n)
				}
			}
		})
	}
}

func TestExactGatedPathsStillWork(t *testing.T) {
	for tier, build := range tierFixtures(t) {
		t.Run(tier, func(t *testing.T) {
			l, be, host := build()
			appID := map[string]string{"lambda": "app_l", "container": "app_c"}[tier]

			if rec := l.do(newReq(http.MethodPost, host, hookPath, `{"x":1}`)); rec.Code != http.StatusUnauthorized {
				t.Fatalf("unsigned webhook: got %d, want 401", rec.Code)
			}
			signed := newReq(http.MethodPost, host, hookPath+"?a=1", `{"x":1}`)
			signed.Header.Set("X-Hub-Signature-256", hmacSig(`{"x":1}`))
			signed.Header.Set("X-Easier-Actor-Type", "user") // a client's claim is stripped, the gate sets its own
			if rec := l.do(signed); rec.Code != http.StatusOK {
				t.Fatalf("signed webhook: got %d %q", rec.Code, rec.Body.String())
			}
			cron := newReq(http.MethodPost, host, cronPath, "")
			cron.Header.Set("X-Easier-Cron-Signature", cronSig(appID, cronPath))
			if rec := l.do(cron); rec.Code != http.StatusOK {
				t.Fatalf("signed cron: got %d %q", rec.Code, rec.Body.String())
			}
			if rec := l.do(newReq(http.MethodPost, host, cronPath, "")); rec.Code != http.StatusUnauthorized {
				t.Fatalf("unsigned cron: got %d, want 401", rec.Code)
			}

			got := be.seen()
			if len(got) != 2 {
				t.Fatalf("app saw %d requests, want 2 (the signed webhook and the signed cron)", len(got))
			}
			if got[0].path != hookPath || got[0].header["x-easier-actor-type"] != "webhook" {
				t.Errorf("webhook reached the app as %+v", got[0])
			}
			if got[1].path != cronPath || got[1].header["x-easier-actor-type"] != "cron" {
				t.Errorf("cron reached the app as %+v", got[1])
			}
		})
	}
}

// Other methods of a webhook's path aren't the gate's business (the rule lists POST): they reach the app as a visitor.
func TestWebhookGateOnlyCoversItsMethods(t *testing.T) {
	l, be, host := tierFixtures(t)["lambda"]()
	if rec := l.do(newReq(http.MethodGet, host, hookPath, "")); rec.Code != http.StatusOK {
		t.Fatalf("GET of a POST-only webhook path: got %d", rec.Code)
	}
	if len(be.seen()) != 1 {
		t.Fatalf("app saw %d requests", len(be.seen()))
	}
}

// Dot segments and encoded slashes are refused for every path of every app, gated or not.
func TestHiddenSlashesAndDotSegmentsAreRefusedEverywhere(t *testing.T) {
	bad := []string{
		"/api/%2e%2e/admin", "/api/..%2Fadmin", "/files/a%2Fb", "/a/%252e%252e/b", "/a%5Cb", "/a/%00", "/a/./b",
		"/a/%2e/b", "/%252F", "/a/%25252e%25252e/b",
	}
	for tier, build := range tierFixtures(t) {
		t.Run(tier, func(t *testing.T) {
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
	}
}

// Ordinary paths pass through, and the app sees the path as it was sent (escaped), not a decoded one.
func TestOrdinaryPathsReachTheAppAsSent(t *testing.T) {
	cases := map[string]string{
		"/":                    "/",
		"/api/items":           "/api/items",
		"/files/a%20b.txt":     "/files/a%20b.txt",
		"/caf%C3%A9":           "/caf%C3%A9",
		"/50%25-off":           "/50%25-off",
		"/.well-known/x":       "/.well-known/x",
		"/a..b/..c/d..":        "/a..b/..c/d..",
		"/assets/app.v1.2.js":  "/assets/app.v1.2.js",
		"/hooks/stripe-events": "/hooks/stripe-events",
	}
	for tier, build := range tierFixtures(t) {
		t.Run(tier, func(t *testing.T) {
			for sent, want := range cases {
				l, be, host := build()
				if rec := l.do(newReq(http.MethodGet, host, sent, "")); rec.Code != http.StatusOK {
					t.Errorf("%q: got %d", sent, rec.Code)
					continue
				}
				if got := be.seen(); len(got) != 1 || got[0].path != want {
					t.Errorf("%q: app saw %+v, want path %q", sent, got, want)
				}
			}
		})
	}
}

func TestEveryForwardedRequestSaysWhatItIs(t *testing.T) {
	lam := newLambdaRecorder()
	l := newLaunch(t, Config{}, lam,
		[]state.RouteRecord{lambdaRoute("app_pub", "pub.localhost"), lambdaRoute("app_res", "res.localhost")},
		[]state.ACLRecord{
			acl("app_pub", "public"),
			acl("app_res", "restricted", state.ACLGrant{PrincipalType: "user", PrincipalID: "usr_ann", Role: "user"}),
		})

	anon := newReq(http.MethodGet, "pub.localhost", "/", "")
	anon.Header.Set("X-Easier-Actor-Type", "cron") // forged
	if rec := l.do(anon); rec.Code != http.StatusOK {
		t.Fatal(rec.Code)
	}
	user := newReq(http.MethodGet, "res.localhost", "/", "")
	user.AddCookie(l.sessionCookie(t, "app_res", "usr_ann"))
	user.Header.Set("X-Easier-Actor-Type", "webhook") // forged
	if rec := l.do(user); rec.Code != http.StatusOK {
		t.Fatal(rec.Code)
	}
	got := lam.seen()
	if len(got) != 2 {
		t.Fatalf("saw %d requests", len(got))
	}
	if a := got[0].header["x-easier-actor-type"]; a != "anonymous" {
		t.Errorf("visitor of a public app: actor type %q", a)
	}
	if a := got[1].header["x-easier-actor-type"]; a != "user" {
		t.Errorf("signed-in person: actor type %q", a)
	}
}

func TestForwardedHeadersAreSetByTheIAP(t *testing.T) {
	for tier, build := range tierFixtures(t) {
		t.Run(tier, func(t *testing.T) {
			l, be, host := build()
			req := newReq(http.MethodGet, host, "/", "")
			req.Header.Set("X-Forwarded-Host", "evil.example")
			req.Header.Set("X-Forwarded-Proto", "http")
			req.Header.Set("Forwarded", "for=6.6.6.6;host=evil.example;proto=http")
			req.Header.Set("X-Forwarded-For", "6.6.6.6, 203.0.113.9") // the ALB appended the last one
			if rec := l.do(req); rec.Code != http.StatusOK {
				t.Fatal(rec.Code)
			}
			got := be.seen()
			if len(got) != 1 {
				t.Fatalf("saw %d requests", len(got))
			}
			h := got[0].header
			if h["x-forwarded-host"] != host {
				t.Errorf("X-Forwarded-Host = %q, want %q", h["x-forwarded-host"], host)
			}
			if h["x-forwarded-proto"] != "https" {
				t.Errorf("X-Forwarded-Proto = %q, want https", h["x-forwarded-proto"])
			}
			if v, ok := h["forwarded"]; ok {
				t.Errorf("Forwarded reached the app: %q", v)
			}
			if !strings.HasSuffix(h["x-forwarded-for"], "203.0.113.9") {
				t.Errorf("X-Forwarded-For lost the ALB's entry: %q", h["x-forwarded-for"])
			}
		})
	}
}

func TestSanitizeReturnTo(t *testing.T) {
	safe := map[string]string{
		"/":                      "/",
		"/dashboard":             "/dashboard",
		"/dashboard?tab=1#top":   "/dashboard?tab=1#top",
		"/a/":                    "/a/",
		"/a//b":                  "/a/b",
		"/search?q=a%20b&r=/x":   "/search?q=a%20b&r=/x",
		"/caf%C3%A9":             "/caf%C3%A9",
		"/search?next=//x.test/": "/search?next=//x.test/",
	}
	for in, want := range safe {
		if got := sanitizeReturnTo(in); got != want {
			t.Errorf("sanitizeReturnTo(%q) = %q, want %q", in, got, want)
		}
	}
	unsafe := []string{
		"/x/../%5Cevil.example", // the reported payload: http.Redirect cleaned it to /\evil.example
		"/x/../%5cevil.example",
		"/x/..%5Cevil.example",
		"/\\evil.example",
		"/\\\\evil.example",
		"/%5Cevil.example",
		"/%255Cevil.example",
		"/a%5Cb",
		"//evil.example",
		"///evil.example",
		"/%2F/evil.example",
		"/%2f%2fevil.example",
		"/\t/evil.example",
		"/\n/evil.example",
		"/a\rb",
		"/%09/evil.example",
		"/%0d%0aSet-Cookie:x=1",
		"/..",
		"/a/../b",
		"/a/%2e%2e/b",
		"/a/%252e%252e/b",
		"/a/./b",
		"https://evil.example/",
		"https:",
		"http://evil.example",
		"javascript:alert(1)",
		"evil.example",
		"",
		"?x=1",
		"/a?x=\\evil",
	}
	for _, in := range unsafe {
		if got := sanitizeReturnTo(in); got != "/" {
			t.Errorf("sanitizeReturnTo(%q) = %q, want fallback /", in, got)
		}
	}
}

// The callback sets Location itself: whatever return_to says, the browser is sent to a path on the app.
func TestCallbackNeverRedirectsOffTheApp(t *testing.T) {
	cp := newExchangeServer(t)
	lam := newLambdaRecorder()
	lw := newLaunch(t, Config{ControlPlaneURL: cp.URL}, lam,
		[]state.RouteRecord{lambdaRoute("app_r", "r-app.localhost")},
		[]state.ACLRecord{acl("app_r", "restricted", state.ACLGrant{PrincipalType: "user", PrincipalID: "usr_bob", Role: "user"})})

	payloads := []string{
		"/x/../%5Cevil.example", "/\\evil.example", "/%5Cevil.example", "//evil.example", "/\t/evil.example",
		"https:", "https://evil.example", "/%2F/evil.example",
	}
	for _, p := range payloads {
		first := lw.do(newReq(http.MethodGet, "r-app.localhost", "/", ""))
		st, cookie := signInStateOf(t, first)
		cb := newReq(http.MethodGet, "r-app.localhost", "/__easier/callback?code=c1&state="+st+"&return_to="+url.QueryEscape(p), "")
		cb.AddCookie(cookie)
		rec := lw.do(cb)
		if rec.Code != http.StatusFound {
			t.Fatalf("return_to %q: got %d %q", p, rec.Code, rec.Body.String())
		}
		if loc := rec.Header().Get("Location"); loc != "/" {
			t.Errorf("return_to %q redirected to %q, want /", p, loc)
		}
	}
	// A good one is honoured.
	first := lw.do(newReq(http.MethodGet, "r-app.localhost", "/", ""))
	st, cookie := signInStateOf(t, first)
	cb := newReq(http.MethodGet, "r-app.localhost", "/__easier/callback?code=c1&state="+st+"&return_to="+url.QueryEscape("/reports/q3?x=1"), "")
	cb.AddCookie(cookie)
	if loc := lw.do(cb).Header().Get("Location"); loc != "/reports/q3?x=1" {
		t.Errorf("good return_to redirected to %q", loc)
	}
}
