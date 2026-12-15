package proxy

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	iapcrypto "github.com/Siemko/easier/services/iap/internal/crypto"
	"github.com/Siemko/easier/services/iap/internal/state"
)

// The app domain move (apps.easier.sh -> easierapps.online): the IAP routes by the hostnames the control plane
// sends, so the resync snapshot after the move serves the new hosts, stops serving the old ones, and sessions stay
// host-only __Host- cookies on whatever host the app is on.
func TestAppDomainMoveRoutesNewHostsWithHostOnlyCookies(t *testing.T) {
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/auth/exchange" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"user_id": "usr_bob", "email": "bob@acme.com", "org_domain": "acme.com", "session_ver": 1,
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer cp.Close()

	storageDir := t.TempDir()
	relDir := filepath.Join(storageDir, "apps", "app_1", "static", "rel_1")
	if err := os.MkdirAll(relDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(relDir, "index.html"), []byte("<h1>Board</h1>"), 0o644); err != nil {
		t.Fatal(err)
	}

	snapshot := func(host string) string {
		return `{"env_id":"hosted-dev","routes":[{"app_id":"app_1","slug":"board","hostname":"` + host +
			`","runtime_tier":"static","active_release_id":"rel_1","spa_fallback":true,"state":"active"}],` +
			`"acls":[{"app_id":"app_1","visibility":"restricted","org_domain":"acme.com","acl_epoch":1,` +
			`"grants":[{"principal_type":"invite_email","principal_id":"bob@acme.com","role":"user"}]}],"revoked_users":{}}`
	}
	st := state.NewStore()
	if err := st.ApplyEvent("snapshot", json.RawMessage(snapshot("board.apps.easier.sh"))); err != nil {
		t.Fatal(err)
	}
	kr, _ := iapcrypto.NewKeyring("test-key")
	srv := NewServer(Config{EnvID: "hosted-dev", ControlPlaneURL: cp.URL, StorageDir: storageDir, SecureCookies: true}, st, kr)
	serve := func(req *http.Request) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec
	}

	// The control plane moved the app and resynced its IAPs: the reconnect's snapshot carries the new hostname.
	if err := st.ApplyEvent("snapshot", json.RawMessage(snapshot("board.easierapps.online"))); err != nil {
		t.Fatal(err)
	}
	if rec := serve(httptest.NewRequest(http.MethodGet, "https://board.apps.easier.sh/", nil)); rec.Code != http.StatusNotFound {
		t.Fatalf("old hostname: expected 404 (no redirect), got %d", rec.Code)
	}

	rec := serve(httptest.NewRequest(http.MethodGet, "https://board.easierapps.online/x?y=1", nil))
	if rec.Code != http.StatusFound {
		t.Fatalf("new hostname, signed out: expected a redirect to sign in, got %d", rec.Code)
	}
	signInState, stateCookie := signInStateOf(t, rec)
	if loc := rec.Header().Get("Location"); loc != cp.URL+"/auth/authorize?app=app_1&return_to=%2Fx%3Fy%3D1&state="+signInState {
		t.Fatalf("unexpected sign-in redirect %q", loc)
	}
	if !strings.HasPrefix(stateCookie.Raw, "__Host-easier_state=") {
		t.Fatalf("expected a __Host- sign-in state cookie, got %q", stateCookie.Raw)
	}

	cbReq := httptest.NewRequest(http.MethodGet, "https://board.easierapps.online/__easier/callback?code=c&return_to=/x&state="+signInState, nil)
	cbReq.AddCookie(stateCookie)
	cb := serve(cbReq)
	if cb.Code != http.StatusFound || cb.Header().Get("Location") != "/x" {
		t.Fatalf("callback: expected 302 to /x, got %d %q", cb.Code, cb.Header().Get("Location"))
	}
	setCookie := cb.Header().Get("Set-Cookie")
	if !strings.HasPrefix(setCookie, "__Host-easier_sess=") || !strings.Contains(setCookie, "; Path=/") ||
		!strings.Contains(setCookie, "; Secure") || strings.Contains(strings.ToLower(setCookie), "domain=") {
		t.Fatalf("expected a host-only __Host- cookie, got %q", setCookie)
	}
	sess := cb.Result().Cookies()[0]

	authed := httptest.NewRequest(http.MethodGet, "https://board.easierapps.online/", nil)
	authed.AddCookie(sess)
	if rec := serve(authed); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Board") {
		t.Fatalf("new hostname, signed in: expected 200, got %d", rec.Code)
	}
}
