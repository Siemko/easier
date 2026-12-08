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

func TestStripUntrustedEasierHeaders(t *testing.T) {
	h := http.Header{}
	h.Set("X-Easier-User-Email", "spoofed@evil.com")
	h.Set("x-easier-user-role", "owner")
	h.Set("X-Custom-Keep", "yes")

	StripUntrustedEasierHeaders(h)

	if got := h.Get("X-Easier-User-Email"); got != "" {
		t.Fatalf("expected X-Easier-User-Email to be stripped, got %q", got)
	}
	if got := h.Get("X-Easier-User-Role"); got != "" {
		t.Fatalf("expected X-Easier-User-Role to be stripped, got %q", got)
	}
	if got := h.Get("X-Custom-Keep"); got != "yes" {
		t.Fatalf("expected X-Custom-Keep to be preserved, got %q", got)
	}
}

func TestHealthz(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	rec := httptest.NewRecorder()

	NewHandler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
}

func TestEndToEndAuthShareRevokeAndQuarantine(t *testing.T) {
	// Fake Control Plane backchannel exchange endpoint
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/auth/exchange" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"user_id":      "usr_bob",
				"email":        "bob@acme.com",
				"display_name": "Bob",
				"org_domain":   "acme.com",
				"session_ver":  1,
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
	if err := os.WriteFile(filepath.Join(relDir, "index.html"), []byte("<h1>Top Secret Tool</h1>"), 0o644); err != nil {
		t.Fatal(err)
	}

	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID: "local",
		Routes: []state.RouteRecord{
			{
				AppID:           "app_1",
				Slug:            "secret-tool",
				Hostname:        "secret-tool.localhost",
				RuntimeTier:     "static",
				ActiveReleaseID: "rel_1",
				SPAFallback:     true,
				State:           "active",
				OwnerEmail:      "alice@acme.com",
			},
		},
		ACLs: []state.ACLRecord{
			{
				AppID:      "app_1",
				Visibility: "restricted",
				OrgDomain:  "acme.com",
				ACLEpoch:   1,
				Grants: []state.ACLGrant{
					{PrincipalType: "invite_email", PrincipalID: "alice@acme.com", Role: "owner"},
					{PrincipalType: "invite_email", PrincipalID: "bob@acme.com", Role: "user"},
				},
			},
		},
	})

	kr, _ := iapcrypto.NewKeyring("test-key")
	srv := NewServer(Config{
		EnvID:           "local",
		ControlPlaneURL: cp.URL,
		StorageDir:      storageDir,
		SecureCookies:   false,
	}, st, kr)

	// 1. Unauthenticated request redirects to Auth Broker
	req1 := httptest.NewRequest(http.MethodGet, "http://secret-tool.localhost:8080/", nil)
	rec1 := httptest.NewRecorder()
	srv.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusFound || !strings.Contains(rec1.Header().Get("Location"), "/auth/authorize") {
		t.Fatalf("expected 302 to auth broker, got %d loc=%q", rec1.Code, rec1.Header().Get("Location"))
	}

	// 2. Callback exchanges code and mints encrypted cookie
	cbReq := httptest.NewRequest(http.MethodGet, "http://secret-tool.localhost:8080/__easier/callback?code=code_123&return_to=/", nil)
	cbRec := httptest.NewRecorder()
	srv.ServeHTTP(cbRec, cbReq)
	if cbRec.Code != http.StatusFound || len(cbRec.Result().Cookies()) == 0 {
		t.Fatalf("expected 302 with session cookie, got %d", cbRec.Code)
	}
	sessCookie := cbRec.Result().Cookies()[0]

	// 3. Authenticated request serves static content + security headers
	authedReq := httptest.NewRequest(http.MethodGet, "http://secret-tool.localhost:8080/", nil)
	authedReq.AddCookie(sessCookie)
	authedRec := httptest.NewRecorder()
	srv.ServeHTTP(authedRec, authedReq)
	if authedRec.Code != http.StatusOK || !strings.Contains(authedRec.Body.String(), "Top Secret Tool") {
		t.Fatalf("expected 200 static page, got %d body=%q", authedRec.Code, authedRec.Body.String())
	}

	// 4. Whoami confirms identity injection + Ed25519 JWT
	whoReq := httptest.NewRequest(http.MethodGet, "http://secret-tool.localhost:8080/__easier/whoami", nil)
	whoReq.AddCookie(sessCookie)
	whoReq.Header.Set("X-Easier-User-Role", "owner") // spoof attempt!
	whoRec := httptest.NewRecorder()
	srv.ServeHTTP(whoRec, whoReq)
	var who map[string]string
	_ = json.NewDecoder(whoRec.Body).Decode(&who)
	if who["email"] != "bob@acme.com" || who["role"] != "user" || who["assertion"] == "" {
		t.Fatalf("unexpected whoami payload: %+v", who)
	}

	// 5. Instant revocation via SSE acl.upsert removing Bob -> immediate 302 block!
	rawACL, _ := json.Marshal(map[string]any{
		"acl": state.ACLRecord{
			AppID:      "app_1",
			Visibility: "restricted",
			OrgDomain:  "acme.com",
			ACLEpoch:   2,
			Grants: []state.ACLGrant{
				{PrincipalType: "invite_email", PrincipalID: "alice@acme.com", Role: "owner"},
			},
		},
	})
	_ = st.ApplyEvent("acl.upsert", rawACL)

	revokedReq := httptest.NewRequest(http.MethodGet, "http://secret-tool.localhost:8080/", nil)
	revokedReq.AddCookie(sessCookie)
	revokedRec := httptest.NewRecorder()
	srv.ServeHTTP(revokedRec, revokedReq)
	if revokedRec.Code != http.StatusFound {
		t.Fatalf("expected revoked user to be redirected immediately, got %d", revokedRec.Code)
	}

	// 6. Admin Kill Switch -> immediate 451
	rawState, _ := json.Marshal(map[string]any{"app_id": "app_1", "state": "quarantined"})
	_ = st.ApplyEvent("app.state", rawState)

	qReq := httptest.NewRequest(http.MethodGet, "http://secret-tool.localhost:8080/", nil)
	qRec := httptest.NewRecorder()
	srv.ServeHTTP(qRec, qReq)
	if qRec.Code != http.StatusUnavailableForLegalReasons {
		t.Fatalf("expected 451 quarantined, got %d", qRec.Code)
	}
}
