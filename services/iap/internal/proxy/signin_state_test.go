package proxy

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	iapcrypto "github.com/Siemko/easier/services/iap/internal/crypto"
	"github.com/Siemko/easier/services/iap/internal/state"
)

// signInStateOf returns the state of a redirect to sign in and the state cookie it set.
func signInStateOf(t *testing.T, rec *httptest.ResponseRecorder) (string, *http.Cookie) {
	t.Helper()
	loc, err := url.Parse(rec.Header().Get("Location"))
	if err != nil || loc.Path != "/auth/authorize" {
		t.Fatalf("expected a redirect to /auth/authorize, got %d %q", rec.Code, rec.Header().Get("Location"))
	}
	st := loc.Query().Get("state")
	for _, c := range rec.Result().Cookies() {
		if c.Name == "easier_state" || c.Name == "__Host-easier_state" {
			if c.Value != st {
				t.Fatalf("state cookie %q differs from the redirect's state %q", c.Value, st)
			}
			return st, c
		}
	}
	t.Fatalf("no sign-in state cookie in %v", rec.Header().Values("Set-Cookie"))
	return "", nil
}

type signInFixture struct {
	srv       *Server
	exchanges *atomic.Int32
}

func newSignInFixture(t *testing.T, secure bool) signInFixture {
	t.Helper()
	var exchanges atomic.Int32
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/auth/exchange" {
			exchanges.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"user_id": "usr_bob", "email": "bob@acme.com", "org_domain": "acme.com", "session_ver": 1,
			})
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(cp.Close)
	storageDir := t.TempDir()
	relDir := filepath.Join(storageDir, "apps", "app_1", "static", "rel_1")
	if err := os.MkdirAll(relDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(relDir, "index.html"), []byte("<h1>Board</h1>"), 0o644); err != nil {
		t.Fatal(err)
	}
	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID: "local",
		Routes: []state.RouteRecord{{
			AppID: "app_1", Slug: "board", Hostname: "board.localhost", RuntimeTier: "static",
			ActiveReleaseID: "rel_1", SPAFallback: true, State: "active",
		}},
		ACLs: []state.ACLRecord{{
			AppID: "app_1", Visibility: "restricted", OrgDomain: "acme.com", ACLEpoch: 1,
			Grants: []state.ACLGrant{{PrincipalType: "invite_email", PrincipalID: "bob@acme.com", Role: "user"}},
		}},
	})
	kr, _ := iapcrypto.NewKeyring("test-key")
	srv := NewServer(Config{EnvID: "local", ControlPlaneURL: cp.URL, StorageDir: storageDir, SecureCookies: secure}, st, kr)
	return signInFixture{srv: srv, exchanges: &exchanges}
}

func (f signInFixture) get(target string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, target, nil)
	for _, c := range cookies {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	f.srv.ServeHTTP(rec, req)
	return rec
}

func sessionCookieOf(rec *httptest.ResponseRecorder) *http.Cookie {
	for _, c := range rec.Result().Cookies() {
		if (c.Name == "easier_sess" || c.Name == "__Host-easier_sess") && c.Value != "" {
			return c
		}
	}
	return nil
}

func TestSignInStateCookieIsHostOnlyAndReused(t *testing.T) {
	f := newSignInFixture(t, true)
	first := f.get("https://board.localhost/x")
	st, cookie := signInStateOf(t, first)
	if !strings.HasPrefix(st, "a") || len(st) != 44 {
		t.Fatalf("unexpected state %q", st)
	}
	raw := cookie.Raw
	for _, want := range []string{"__Host-easier_state=", "Path=/", "Max-Age=600", "HttpOnly", "Secure", "SameSite=Lax"} {
		if !strings.Contains(raw, want) {
			t.Fatalf("state cookie %q lacks %q", raw, want)
		}
	}
	if strings.Contains(strings.ToLower(raw), "domain=") {
		t.Fatalf("state cookie must be host-only, got %q", raw)
	}
	if cc := first.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("the redirect must not be cached, got %q", cc)
	}

	// Further signed-out requests (another tab, an app polling its API) reuse the browser's state: one cookie, not
	// renewed (a state lives 10 minutes from when it was minted).
	poll := f.get("https://board.localhost/api/poll", cookie)
	loc, _ := url.Parse(poll.Header().Get("Location"))
	if again := loc.Query().Get("state"); again != st {
		t.Fatalf("expected the state to be reused, got %q then %q", st, again)
	}
	for _, c := range poll.Header().Values("Set-Cookie") {
		if strings.HasPrefix(c, "__Host-easier_state=") {
			t.Fatalf("reusing the state must not renew its cookie, got %q", c)
		}
	}
}

func TestCallbackRedeemsOnlyWithThisBrowsersState(t *testing.T) {
	f := newSignInFixture(t, false)
	st, cookie := signInStateOf(t, f.get("http://board.localhost/x"))

	cb := f.get("http://board.localhost/__easier/callback?code=c1&return_to=/x&state="+st, cookie)
	if cb.Code != http.StatusFound || cb.Header().Get("Location") != "/x" || sessionCookieOf(cb) == nil {
		t.Fatalf("matching state: expected 302 to /x with a session, got %d %q", cb.Code, cb.Header().Get("Location"))
	}
	// Two tabs that were sent to sign in at once share the state: the second callback works too.
	if cb2 := f.get("http://board.localhost/__easier/callback?code=c2&return_to=/&state="+st, cookie); sessionCookieOf(cb2) == nil {
		t.Fatalf("second tab: expected a session, got %d", cb2.Code)
	}
	if n := f.exchanges.Load(); n != 2 {
		t.Fatalf("expected 2 code exchanges, got %d", n)
	}
}

// Login CSRF: someone with access to the app sends a victim a callback link carrying the sender's own code. The code is
// never redeemed in the victim's browser; the victim is sent to sign in as themselves instead.
func TestForeignCallbackIsNeverRedeemedAndRestartsSignIn(t *testing.T) {
	f := newSignInFixture(t, false)
	_, victimCookie := signInStateOf(t, f.get("http://board.localhost/"))
	attackerState := newSignInState(false)

	for name, cookies := range map[string][]*http.Cookie{"no state cookie": nil, "another state": {victimCookie}} {
		rec := f.get("http://board.localhost/__easier/callback?code=attacker&return_to=/x&state="+attackerState, cookies...)
		if sessionCookieOf(rec) != nil {
			t.Fatalf("%s: the foreign code must not sign the browser in", name)
		}
		restart, _ := signInStateOf(t, rec)
		if !strings.HasPrefix(restart, "r") {
			t.Fatalf("%s: expected a restart state, got %q", name, restart)
		}
		if loc, _ := url.Parse(rec.Header().Get("Location")); loc.Query().Get("return_to") != "/x" {
			t.Fatalf("%s: the restart must keep return_to, got %q", name, rec.Header().Get("Location"))
		}
	}
	if n := f.exchanges.Load(); n != 0 {
		t.Fatalf("expected no code exchange, got %d", n)
	}
}

// A magic link opened in another browser: its callback carries the first browser's state; this browser restarts the
// sign-in once (the control plane session it just got answers at once) and the restart's callback matches.
func TestRestartedSignInCompletes(t *testing.T) {
	f := newSignInFixture(t, false)
	otherBrowserState := newSignInState(false)
	restart := f.get("http://board.localhost/__easier/callback?code=c1&return_to=/x&state=" + otherBrowserState)
	st, cookie := signInStateOf(t, restart)
	cb := f.get("http://board.localhost/__easier/callback?code=c2&return_to=/x&state="+st, cookie)
	if sessionCookieOf(cb) == nil || cb.Header().Get("Location") != "/x" {
		t.Fatalf("expected the restarted sign-in to complete, got %d %q", cb.Code, cb.Header().Get("Location"))
	}
	if n := f.exchanges.Load(); n != 1 {
		t.Fatalf("expected only the restart's code to be exchanged, got %d", n)
	}
}

// A restart that doesn't match either (the browser keeps no cookies, or a crafted link) ends on an error page: no loop.
func TestRestartThatDoesNotMatchStops(t *testing.T) {
	f := newSignInFixture(t, false)
	rec := f.get("http://board.localhost/__easier/callback?code=c&return_to=/x&state=" + newSignInState(true))
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "Allow cookies") {
		t.Fatalf("expected the error page, got %d %q", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Location") != "" || f.exchanges.Load() != 0 {
		t.Fatalf("expected no redirect and no exchange")
	}
}

func TestMalformedStateCookiesAreIgnored(t *testing.T) {
	f := newSignInFixture(t, false)
	for _, bad := range []string{"", "short", "x" + strings.Repeat("A", 43), "a" + strings.Repeat("*", 43)} {
		rec := f.get("http://board.localhost/", &http.Cookie{Name: "easier_state", Value: bad})
		if st, _ := signInStateOf(t, rec); st == bad {
			t.Fatalf("malformed state cookie %q was reused", bad)
		}
	}
	// Two different values under the name (one tossed next to ours) count as none: the callback can't match either.
	a, b := newSignInState(false), newSignInState(false)
	rec := f.get("http://board.localhost/__easier/callback?code=c&return_to=/&state="+a,
		&http.Cookie{Name: "easier_state", Value: a}, &http.Cookie{Name: "easier_state", Value: b})
	if sessionCookieOf(rec) != nil || f.exchanges.Load() != 0 {
		t.Fatalf("ambiguous state cookies must not redeem a code")
	}
}
