package proxy

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/Siemko/easier/services/iap/internal/state"
)

func TestStaleSyncFailsClosedForNonPublicAppsAndRecovers(t *testing.T) {
	lam := newLambdaRecorder()
	l := newLaunch(t, Config{ControlPlaneURL: "https://cp.example"}, lam,
		[]state.RouteRecord{
			lambdaRoute("app_pub", "pub.localhost"),
			lambdaRoute("app_res", "res.localhost"),
			lambdaRoute("app_org", "org.localhost"),
		},
		[]state.ACLRecord{
			acl("app_pub", "public"),
			acl("app_res", "restricted", state.ACLGrant{PrincipalType: "user", PrincipalID: "usr_ann", Role: "user"}),
			acl("app_org", "org"),
		})
	logs := &logLines{}
	l.srv.logf = logs.logf
	base := time.Now()
	clock := base
	l.srv.now = func() time.Time { return clock }
	l.st.TouchAt(base)

	user := func() *http.Request {
		r := newReq(http.MethodGet, "res.localhost", "/", "")
		r.AddCookie(l.sessionCookie(t, "app_res", "usr_ann"))
		return r
	}
	signedHook := func(host string) *http.Request {
		r := newReq(http.MethodPost, host, hookPath, `{"x":1}`)
		r.Header.Set("X-Hub-Signature-256", hmacSig(`{"x":1}`))
		return r
	}
	health := func() map[string]any {
		rec := l.do(newReq(http.MethodGet, "pub.localhost", "/healthz", ""))
		if rec.Code != http.StatusOK {
			t.Fatalf("/healthz: got %d, want 200 (a stale IAP must stay healthy for the ALB)", rec.Code)
		}
		var body map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		return body["sync"].(map[string]any)
	}

	// Fresh: everything serves.
	clock = base.Add(9 * time.Minute)
	if rec := l.do(user()); rec.Code != http.StatusOK {
		t.Fatalf("fresh, signed-in: got %d", rec.Code)
	}
	if s := health(); s["stale"] != false {
		t.Fatalf("fresh health: %v", s)
	}

	// Silent for more than 10 minutes: non-public apps answer 503, public ones keep serving.
	clock = base.Add(11 * time.Minute)
	reachedBefore := len(lam.seen())
	for name, req := range map[string]*http.Request{
		"signed-in user of a restricted app": user(),
		"visitor of a restricted app":        newReq(http.MethodGet, "res.localhost", "/", ""),
		"org app":                            newReq(http.MethodGet, "org.localhost", "/", ""),
		"webhook to a restricted app":        signedHook("res.localhost"),
	} {
		rec := l.do(req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Errorf("%s: got %d, want 503", name, rec.Code)
			continue
		}
		if rec.Header().Get("Retry-After") == "" || !strings.Contains(rec.Body.String(), "Temporarily unavailable") {
			t.Errorf("%s: no Retry-After / page: %v %q", name, rec.Header(), rec.Body.String())
		}
	}
	for name, req := range map[string]*http.Request{
		"public app":         newReq(http.MethodGet, "pub.localhost", "/", ""),
		"webhook to public":  signedHook("pub.localhost"),
		"public app, a POST": newReq(http.MethodPost, "pub.localhost", "/api", "x"),
	} {
		if rec := l.do(req); rec.Code != http.StatusOK {
			t.Errorf("%s while stale: got %d, want 200", name, rec.Code)
		}
	}
	for _, e := range lam.seen()[reachedBefore:] {
		if e.header["host"] == "res.localhost" || e.header["host"] == "org.localhost" {
			t.Errorf("a non-public app was reached while stale: %+v", e)
		}
	}
	s := health()
	if s["stale"] != true || s["last_contact_seconds_ago"].(float64) < 600 {
		t.Fatalf("stale health: %v", s)
	}

	// Contact again (an event, a keepalive): recovered.
	l.st.TouchAt(clock)
	if rec := l.do(user()); rec.Code != http.StatusOK {
		t.Fatalf("recovered, signed-in: got %d, want 200", rec.Code)
	}
	if s := health(); s["stale"] != false {
		t.Fatalf("recovered health: %v", s)
	}

	if in, out := logs.matching("STALE"), logs.matching("recovered"); len(in) != 1 || len(out) != 1 {
		t.Errorf("transitions logged %d× in, %d× out (once each, not per request): %q %q", len(in), len(out), in, out)
	}
}

func TestStalenessDoesNotApplyBeforeTheFirstSnapshotOrWithoutAControlPlane(t *testing.T) {
	kr := newLaunch(t, Config{}, nil, nil, nil).kr
	long := func() time.Time { return time.Now().Add(24 * time.Hour) }

	// No control plane configured (local development, bring-up): never stale.
	none := newLaunch(t, Config{ControlPlaneURL: "none"}, newLambdaRecorder(),
		[]state.RouteRecord{lambdaRoute("app_res", "res.localhost")}, []state.ACLRecord{acl("app_res", "restricted")})
	none.srv.now = long
	if none.srv.syncStale() {
		t.Error("stale with no control plane")
	}

	// A control plane but no snapshot yet: /healthz is what fails then, not the stale state.
	fresh := NewServer(Config{ControlPlaneURL: "https://cp.example"}, state.NewStore(), kr)
	fresh.now = long
	if fresh.syncStale() {
		t.Error("stale before the first snapshot")
	}

	// The deadline is configurable, and can be turned off.
	short := newLaunch(t, Config{ControlPlaneURL: "https://cp.example", SyncStaleAfter: time.Minute}, newLambdaRecorder(),
		[]state.RouteRecord{lambdaRoute("app_res", "res.localhost")}, []state.ACLRecord{acl("app_res", "restricted")})
	short.srv.now = func() time.Time { return time.Now().Add(2 * time.Minute) }
	if !short.srv.syncStale() {
		t.Error("a 1-minute deadline didn't apply after 2 minutes")
	}
	off := newLaunch(t, Config{ControlPlaneURL: "https://cp.example", SyncStaleAfter: -1}, newLambdaRecorder(),
		[]state.RouteRecord{lambdaRoute("app_res", "res.localhost")}, []state.ACLRecord{acl("app_res", "restricted")})
	off.srv.now = long
	if off.srv.syncStale() {
		t.Error("stale with the deadline turned off")
	}
}

func TestHealthzKeepsItsContractWithoutAControlPlane(t *testing.T) {
	l := newLaunch(t, Config{ControlPlaneURL: "none"}, nil, nil, nil)
	rec := httptest.NewRecorder()
	l.srv.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	var body map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if rec.Code != 200 || body["ok"] != true || body["service"] != "easier-iap" {
		t.Fatalf("%d %v", rec.Code, body)
	}
	if _, ok := body["sync"]; ok {
		t.Errorf("sync reported without a control plane: %v", body)
	}
}

// While stale, a public app is served as anonymous: the IAP's view of who was revoked, and of who holds which role, is
// out of date, so a session cookie is not read at all. A user revoked during the outage must not keep their identity.
func TestStalePublicAppsAreServedAnonymously(t *testing.T) {
	lam := newLambdaRecorder()
	l := newLaunch(t, Config{ControlPlaneURL: "https://cp.example"}, lam,
		[]state.RouteRecord{lambdaRoute("app_pub", "pub.localhost")},
		[]state.ACLRecord{acl("app_pub", "public", state.ACLGrant{PrincipalType: "user", PrincipalID: "usr_ann", Role: "owner"})})
	base := time.Now()
	clock := base
	l.srv.now = func() time.Time { return clock }
	l.st.TouchAt(base)

	visit := func() seenReq {
		t.Helper()
		before := len(lam.seen())
		req := newReq(http.MethodGet, "pub.localhost", "/", "")
		req.AddCookie(l.sessionCookie(t, "app_pub", "usr_ann"))
		req.Header.Set("X-Easier-User-Id", "usr_forged")
		if rec := l.do(req); rec.Code != http.StatusOK {
			t.Fatalf("got %d", rec.Code)
		}
		got := lam.seen()
		if len(got) != before+1 {
			t.Fatalf("the app saw %d new requests", len(got)-before)
		}
		return got[len(got)-1]
	}

	fresh := visit()
	if fresh.header["x-easier-user-id"] != "usr_ann" || fresh.header["x-easier-actor-type"] != "user" || fresh.header["x-easier-user-role"] != "owner" {
		t.Fatalf("fresh: a signed-in user of a public app should keep their identity: %v", fresh.header)
	}

	clock = base.Add(11 * time.Minute)
	stale := visit()
	for _, h := range []string{"x-easier-user-id", "x-easier-user-email", "x-easier-user-name", "x-easier-assertion"} {
		if v, ok := stale.header[h]; ok {
			t.Errorf("stale: %s reached the app: %q", h, v)
		}
	}
	if stale.header["x-easier-actor-type"] != "anonymous" || stale.header["x-easier-user-role"] != "public" {
		t.Errorf("stale: want anonymous / public, got %v", stale.header)
	}
	// The cookie isn't cleared (nothing is known about it), and recovery restores the identity.
	req := newReq(http.MethodGet, "pub.localhost", "/", "")
	req.AddCookie(l.sessionCookie(t, "app_pub", "usr_ann"))
	if rec := l.do(req); strings.Contains(strings.Join(rec.Header().Values("Set-Cookie"), ";"), "Max-Age=0") {
		t.Errorf("a session cookie was cleared while stale: %v", rec.Header().Values("Set-Cookie"))
	}
	l.st.TouchAt(clock)
	if again := visit(); again.header["x-easier-user-id"] != "usr_ann" {
		t.Errorf("recovered: %v", again.header)
	}
}
