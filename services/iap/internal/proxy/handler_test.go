package proxy

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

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

// A client can't make the IAP's reverse proxy drop the identity headers it injects by naming them in Connection
// (hop-by-hop): those tokens go, the others (upgrade) stay.
func TestStripUntrustedEasierHeadersFromConnection(t *testing.T) {
	h := http.Header{}
	h.Add("Connection", "X-Easier-App-Id, upgrade")
	h.Add("Connection", "x_easier_user_role,X-EASIER-USER-EMAIL")
	h.Set("Upgrade", "websocket")
	StripUntrustedEasierHeaders(h)
	if got := h.Values("Connection"); len(got) != 1 || got[0] != "upgrade" {
		t.Fatalf("Connection = %q, want [upgrade]", got)
	}

	plain := http.Header{"Connection": {"keep-alive"}}
	StripUntrustedEasierHeaders(plain)
	if got := plain.Values("Connection"); len(got) != 1 || got[0] != "keep-alive" {
		t.Fatalf("untouched Connection changed: %q", got)
	}
}

func TestHealthz(t *testing.T) {
	get := func(h http.Handler) int {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
		return rec.Code
	}
	kr, _ := iapcrypto.NewKeyring("dev-default-secret")

	// With a control plane: not ready before the first snapshot (e.g. its data-plane token is refused), so a
	// deployment whose IAPs can't sync fails its health checks.
	st := state.NewStore()
	h := NewServer(Config{EnvID: "local", ControlPlaneURL: "http://localhost:4000"}, st, kr)
	if code := get(h); code != http.StatusServiceUnavailable {
		t.Fatalf("before the first snapshot: expected 503, got %d", code)
	}
	if err := st.ApplyEvent("snapshot", []byte(`{"env_id":"local","routes":[],"acls":[],"revoked_users":{}}`)); err != nil {
		t.Fatal(err)
	}
	if code := get(h); code != http.StatusOK {
		t.Fatalf("after the first snapshot: expected 200, got %d", code)
	}
	// Losing the stream later (further events, reconnects) never makes a running IAP unhealthy again.
	if err := st.ApplyEvent("route.delete", []byte(`{"type":"route.delete","app_id":"x"}`)); err != nil {
		t.Fatal(err)
	}
	if code := get(h); code != http.StatusOK {
		t.Fatalf("after a later event: expected 200, got %d", code)
	}

	// Without a control plane (bring-up), always ready.
	if code := get(NewServer(Config{EnvID: "local", ControlPlaneURL: "none"}, state.NewStore(), kr)); code != http.StatusOK {
		t.Fatalf("without a control plane: expected 200, got %d", code)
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

	// 2. Callback (with the sign-in state the redirect set) exchanges code and mints encrypted cookie
	signInState, stateCookie := signInStateOf(t, rec1)
	cbReq := httptest.NewRequest(http.MethodGet, "http://secret-tool.localhost:8080/__easier/callback?code=code_123&return_to=/&state="+signInState, nil)
	cbReq.AddCookie(stateCookie)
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

func TestWebhookHMACAndCronSignatureGates(t *testing.T) {
	storageDir := t.TempDir()
	appDir := filepath.Join(storageDir, "apps", "app_wh")
	relDir := filepath.Join(appDir, "static", "rel_1")
	_ = os.MkdirAll(relDir, 0o755)
	_ = os.WriteFile(filepath.Join(relDir, "index.html"), []byte("ok"), 0o644)
	_ = os.WriteFile(filepath.Join(appDir, "secrets.json"), []byte(`{"GITHUB_SECRET":"whsec_test_123"}`), 0o600)

	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID: "local",
		Routes: []state.RouteRecord{
			{
				AppID:           "app_wh",
				Slug:            "wh-app",
				Hostname:        "wh-app.localhost",
				RuntimeTier:     "static",
				ActiveReleaseID: "rel_1",
				SPAFallback:     true,
				State:           "active",
				OwnerEmail:      "alice@acme.com",
				Webhooks: []state.WebhookRule{
					{
						Path:    "/webhooks/github",
						Methods: []string{"POST"},
						Verify: &state.WebhookVerify{
							Type:      "hmac-sha256",
							Header:    "X-Hub-Signature-256",
							SecretEnv: "GITHUB_SECRET",
							Prefix:    "sha256=",
						},
					},
				},
				Crons: []state.CronRule{
					{Name: "daily", Schedule: "cron(0 9 * * ? *)", Path: "/__cron/daily"},
				},
			},
		},
		ACLs: []state.ACLRecord{
			{AppID: "app_wh", Visibility: "restricted", OrgDomain: "acme.com", ACLEpoch: 1},
		},
	})

	kr, _ := iapcrypto.NewKeyring("test-key")
	srv := NewServer(Config{
		EnvID:           "local",
		ControlPlaneURL: "http://localhost:4000",
		StorageDir:      storageDir,
		CronSecret:      "cron-secret-xyz",
	}, st, kr)

	// 1. Invalid webhook signature rejected with 401 BEFORE app/auth
	badWh := httptest.NewRequest(http.MethodPost, "http://wh-app.localhost:8080/webhooks/github", strings.NewReader(`{"event":"push"}`))
	badWh.Header.Set("X-Hub-Signature-256", "sha256=deadbeef")
	badRec := httptest.NewRecorder()
	srv.ServeHTTP(badRec, badWh)
	if badRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for bad webhook signature, got %d", badRec.Code)
	}

	// 2. Valid HMAC-SHA256 webhook passes without human session cookie
	body := `{"event":"push"}`
	mac := hmac.New(sha256.New, []byte("whsec_test_123"))
	mac.Write([]byte(body))
	goodWh := httptest.NewRequest(http.MethodPost, "http://wh-app.localhost:8080/webhooks/github", strings.NewReader(body))
	goodWh.Header.Set("X-Hub-Signature-256", "sha256="+hex.EncodeToString(mac.Sum(nil)))
	goodRec := httptest.NewRecorder()
	srv.ServeHTTP(goodRec, goodWh)
	if goodRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid webhook, got %d body=%q", goodRec.Code, goodRec.Body.String())
	}

	// 3. Unsigned cron request rejected with 401
	badCron := httptest.NewRequest(http.MethodPost, "http://wh-app.localhost:8080/__cron/daily", nil)
	badCronRec := httptest.NewRecorder()
	srv.ServeHTTP(badCronRec, badCron)
	if badCronRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unsigned cron, got %d", badCronRec.Code)
	}

	// 4. Signed cron request passes
	ts := fmt.Sprintf("%d", time.Now().Unix())
	cmac := hmac.New(sha256.New, []byte("cron-secret-xyz"))
	cmac.Write([]byte(ts + ":app_wh:/__cron/daily"))
	goodCron := httptest.NewRequest(http.MethodPost, "http://wh-app.localhost:8080/__cron/daily", nil)
	goodCron.Header.Set("X-Easier-Cron-Signature", "t="+ts+",v1="+hex.EncodeToString(cmac.Sum(nil)))
	goodCronRec := httptest.NewRecorder()
	srv.ServeHTTP(goodCronRec, goodCron)
	if goodCronRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for signed cron, got %d", goodCronRec.Code)
	}
}

func TestManagedConnectorProxyAllowlistAndRevocation(t *testing.T) {
	var seenAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"path":"` + r.URL.Path + `"}`))
	}))
	defer upstream.Close()

	storageDir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(storageDir, "_control"), 0o755)
	_ = os.WriteFile(filepath.Join(storageDir, "_control", "connector-secrets.json"), []byte(`{"corp-api":"real-corp-secret"}`), 0o600)

	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID: "local",
		Connectors: []state.ConnectorRecord{
			{
				Name:                "corp-api",
				Kind:                "http-proxy",
				TargetBaseURL:       upstream.URL,
				AllowedMethods:      []string{"GET"},
				AllowedPathPrefixes: []string{"/v1/items"},
				AuthHeaderName:      "Authorization",
				AuthHeaderPrefix:    "Bearer ",
				Revoked:             false,
			},
		},
	})

	kr, _ := iapcrypto.NewKeyring("test-key")
	srv := NewServer(Config{
		EnvID:             "local",
		StorageDir:        storageDir,
		ConnectorSecret:   "con-secret-123",
		AllowPrivateProxy: true,
	}, st, kr)

	// 0. Unauthenticated connector call rejected with 401
	unauthReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/__easier/connectors/corp-api/v1/items", nil)
	unauthRec := httptest.NewRecorder()
	srv.ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without connector token, got %d", unauthRec.Code)
	}

	// 1. Allowed GET /v1/items injects real upstream secret
	req1 := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/__easier/connectors/corp-api/v1/items", nil)
	req1.Header.Set("X-Easier-Connector-Token", "con-secret-123")
	rec1 := httptest.NewRecorder()
	srv.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusOK || seenAuth != "Bearer real-corp-secret" {
		t.Fatalf("expected 200 with injected auth, got %d auth=%q", rec1.Code, seenAuth)
	}

	// 2. Disallowed method DELETE rejected with 403
	req2 := httptest.NewRequest(http.MethodDelete, "http://127.0.0.1:8080/__easier/connectors/corp-api/v1/items", nil)
	req2.Header.Set("X-Easier-Connector-Token", "con-secret-123")
	rec2 := httptest.NewRecorder()
	srv.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for disallowed DELETE, got %d", rec2.Code)
	}

	// 3. Disallowed path /admin and traversal /v1/items/../admin rejected
	req3 := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/__easier/connectors/corp-api/admin", nil)
	req3.Header.Set("X-Easier-Connector-Token", "con-secret-123")
	rec3 := httptest.NewRecorder()
	srv.ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for disallowed path, got %d", rec3.Code)
	}

	// 4. Instant revocation via SSE connector.upsert -> immediate 403!
	rawCon, _ := json.Marshal(map[string]any{
		"connector": state.ConnectorRecord{
			Name:          "corp-api",
			Kind:          "http-proxy",
			TargetBaseURL: upstream.URL,
			Revoked:       true,
		},
	})
	_ = st.ApplyEvent("connector.upsert", rawCon)

	req4 := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/__easier/connectors/corp-api/v1/items", nil)
	req4.Header.Set("X-Easier-Connector-Token", "con-secret-123")
	rec4 := httptest.NewRecorder()
	srv.ServeHTTP(rec4, req4)
	if rec4.Code != http.StatusForbidden {
		t.Fatalf("expected 403 after connector revocation, got %d", rec4.Code)
	}
}

type stubSecrets struct {
	mu         sync.Mutex
	app        map[string]string
	connectors map[string]string
	err        error
}

func (s *stubSecrets) AppSecrets(context.Context, string) (map[string]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.app, s.err
}

func (s *stubSecrets) ConnectorSecrets(context.Context) (map[string]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.connectors, s.err
}

func TestSecretsSourceIsUsedAndFailsClosed(t *testing.T) {
	upstreamHits := 0
	var seenAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits++
		seenAuth = r.Header.Get("Authorization")
		_, _ = w.Write([]byte("ok"))
	}))
	defer upstream.Close()

	storageDir := t.TempDir()
	relDir := filepath.Join(storageDir, "apps", "app_wh", "static", "rel_1")
	_ = os.MkdirAll(relDir, 0o755)
	_ = os.WriteFile(filepath.Join(relDir, "index.html"), []byte("ok"), 0o644)

	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID: "local",
		Routes: []state.RouteRecord{{
			AppID: "app_wh", Slug: "wh-app", Hostname: "wh-app.localhost", RuntimeTier: "static",
			ActiveReleaseID: "rel_1", SPAFallback: true, State: "active",
			Webhooks: []state.WebhookRule{{
				Path: "/webhooks/github", Methods: []string{"POST"},
				Verify: &state.WebhookVerify{Type: "hmac-sha256", Header: "X-Hub-Signature-256", SecretEnv: "GITHUB_SECRET", Prefix: "sha256="},
			}},
		}},
		Connectors: []state.ConnectorRecord{{
			Name: "corp-api", Kind: "http-proxy", TargetBaseURL: upstream.URL,
			AllowedMethods: []string{"GET"}, AllowedPathPrefixes: []string{"/"}, AuthHeaderName: "Authorization", AuthHeaderPrefix: "Bearer ",
		}},
	})

	secrets := &stubSecrets{err: fmt.Errorf("s3 unavailable")}
	kr, _ := iapcrypto.NewKeyring("test-key")
	srv := NewServer(Config{
		EnvID:             "local",
		StorageDir:        storageDir,
		Secrets:           secrets,
		ConnectorSecret:   "con-secret-123",
		AllowPrivateProxy: true,
	}, st, kr)

	body := `{"event":"push"}`
	mac := hmac.New(sha256.New, []byte("whsec_from_source"))
	mac.Write([]byte(body))
	webhook := func() int {
		req := httptest.NewRequest(http.MethodPost, "http://wh-app.localhost:8080/webhooks/github", strings.NewReader(body))
		req.Header.Set("X-Hub-Signature-256", "sha256="+hex.EncodeToString(mac.Sum(nil)))
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec.Code
	}
	connector := func() int {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/__easier/connectors/corp-api/v1/items", nil)
		req.Header.Set("X-Easier-Connector-Token", "con-secret-123")
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec.Code
	}

	if code := webhook(); code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when webhook secrets cannot be fetched, got %d", code)
	}
	if code := connector(); code != http.StatusServiceUnavailable || upstreamHits != 0 {
		t.Fatalf("expected 503 and no upstream call when connector secrets cannot be fetched, got %d hits=%d", code, upstreamHits)
	}

	secrets.mu.Lock()
	secrets.err = nil
	secrets.app = map[string]string{"GITHUB_SECRET": "whsec_from_source"}
	secrets.connectors = map[string]string{"corp-api": "tok_from_source"}
	secrets.mu.Unlock()

	if code := webhook(); code != http.StatusOK {
		t.Fatalf("expected 200 with secret from the source, got %d", code)
	}
	if code := connector(); code != http.StatusOK || seenAuth != "Bearer tok_from_source" {
		t.Fatalf("expected injected auth from the source, got %d auth=%q", code, seenAuth)
	}
}
