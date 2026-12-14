package proxy

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Siemko/easier/services/iap/internal/activity"
	iapcrypto "github.com/Siemko/easier/services/iap/internal/crypto"
	"github.com/Siemko/easier/services/iap/internal/state"
	"github.com/aws/aws-sdk-go-v2/service/lambda"
)

func mintSessionCookie(t *testing.T, kr *iapcrypto.Keyring, appID, email, orgDomain string) *http.Cookie {
	t.Helper()
	now := time.Now().Unix()
	sealed, err := kr.SealSession(iapcrypto.SessionClaims{
		UserID:      "usr_1",
		Email:       email,
		DisplayName: "Alice",
		OrgDomain:   orgDomain,
		AppID:       appID,
		SessionVer:  1,
		IssuedAt:    now,
		ExpiresAt:   now + 3600,
	})
	if err != nil {
		t.Fatalf("seal session: %v", err)
	}
	return &http.Cookie{Name: "easier_sess", Value: sealed}
}

type stubLambdaInvoker struct {
	payload []byte
}

func (s *stubLambdaInvoker) Invoke(_ context.Context, _ *lambda.InvokeInput, _ ...func(*lambda.Options)) (*lambda.InvokeOutput, error) {
	return &lambda.InvokeOutput{Payload: s.payload}, nil
}

func TestReportEndpointRedirectsAcrossVisibilitiesAndStates(t *testing.T) {
	upstreamHits := 0
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits++
		_, _ = w.Write([]byte("ok"))
	}))
	defer up.Close()
	upHost := strings.TrimPrefix(up.URL, "http://")

	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID: "test",
		Routes: []state.RouteRecord{
			{AppID: "app_pub", Slug: "pub", Hostname: "pub.localhost", RuntimeTier: "container", State: "active", ContainerHost: upHost, ContainerState: "running", ServingToken: "t1"},
			{AppID: "app_res", Slug: "res", Hostname: "res.localhost", RuntimeTier: "container", State: "active", ContainerHost: upHost, ContainerState: "running", ServingToken: "t2"},
			{AppID: "app_quar", Slug: "quar", Hostname: "quar.localhost", RuntimeTier: "static", State: "quarantined"},
			{AppID: "app_budg", Slug: "budg", Hostname: "budg.localhost", RuntimeTier: "static", State: "budget_paused"},
		},
		ACLs: []state.ACLRecord{
			{AppID: "app_pub", Visibility: "public"},
			{AppID: "app_res", Visibility: "restricted"},
			{AppID: "app_quar", Visibility: "restricted"},
			{AppID: "app_budg", Visibility: "public"},
		},
	})

	kr, _ := iapcrypto.NewKeyring("test-key")
	tracker := activity.NewTracker()
	srv := NewServer(Config{
		EnvID:           "test",
		ControlPlaneURL: "https://cp.easier.example/", // trailing slash trimmed
		Activity:        tracker,
	}, st, kr)
	defer srv.Close()

	cases := []struct {
		name     string
		host     string
		wantLoc  string
	}{
		{"public", "pub.localhost", "https://cp.easier.example/report?app=app_pub"},
		{"restricted", "res.localhost", "https://cp.easier.example/report?app=app_res"},
		{"quarantined", "quar.localhost", "https://cp.easier.example/report?app=app_quar"},
		{"budget_paused", "budg.localhost", "https://cp.easier.example/report?app=app_budg"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "http://"+tc.host+"/__easier/report", nil)
			rec := httptest.NewRecorder()
			srv.ServeHTTP(rec, req)

			if rec.Code != http.StatusFound {
				t.Fatalf("expected 302, got %d body=%q", rec.Code, rec.Body.String())
			}
			if got := rec.Header().Get("Location"); got != tc.wantLoc {
				t.Fatalf("Location = %q, want %q", got, tc.wantLoc)
			}
			if got := rec.Header().Get("Cache-Control"); got != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", got)
			}
		})
	}

	if upstreamHits != 0 {
		t.Fatalf("/__easier/report must never reach upstream, got %d hits", upstreamHits)
	}
	if snap := tracker.Snapshot(); len(snap) != 0 {
		t.Fatalf("/__easier/report must never count as activity, got %+v", snap)
	}
}

func TestReportEndpointPathParamValidation(t *testing.T) {
	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID:  "test",
		Routes: []state.RouteRecord{{AppID: "app_1", Slug: "s1", Hostname: "s1.localhost", RuntimeTier: "static", State: "active"}},
		ACLs:   []state.ACLRecord{{AppID: "app_1", Visibility: "public"}},
	})
	kr, _ := iapcrypto.NewKeyring("test-key")
	srv := NewServer(Config{EnvID: "test", ControlPlaneURL: "https://cp.easier.example"}, st, kr)
	defer srv.Close()

	base := "https://cp.easier.example/report?app=app_1"
	maxValid := "/" + strings.Repeat("a", 511) // 512 bytes exact
	tooLong := "/" + strings.Repeat("a", 512)  // 513 bytes

	cases := []struct {
		name    string
		rawPath string
		wantLoc string
	}{
		{"valid with query", "/foo?a=1", base + "&path=" + url.QueryEscape("/foo?a=1")},
		{"exact 512 bytes", maxValid, base + "&path=" + url.QueryEscape(maxValid)},
		{"protocol-relative", "//evil.com", base},
		{"backslash-relative", "/\\evil.com", base},
		{"absolute url", "https://evil.com", base},
		{"too long 513 bytes", tooLong, base},
		{"newline", "/foo\nbar", base},
		{"crlf", "/foo\r\nbar", base},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			u := "http://s1.localhost/__easier/report?path=" + url.QueryEscape(tc.rawPath)
			req := httptest.NewRequest(http.MethodGet, u, nil)
			rec := httptest.NewRecorder()
			srv.ServeHTTP(rec, req)

			if rec.Code != http.StatusFound {
				t.Fatalf("expected 302, got %d", rec.Code)
			}
			if got := rec.Header().Get("Location"); got != tc.wantLoc {
				t.Fatalf("Location = %q, want %q", got, tc.wantLoc)
			}
			if got := rec.Header().Get("Cache-Control"); got != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", got)
			}
		})
	}
}

func TestReportEndpointMethods(t *testing.T) {
	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID:  "test",
		Routes: []state.RouteRecord{{AppID: "app_1", Slug: "s1", Hostname: "s1.localhost", RuntimeTier: "static", State: "active"}},
		ACLs:   []state.ACLRecord{{AppID: "app_1", Visibility: "public"}},
	})
	kr, _ := iapcrypto.NewKeyring("test-key")
	srv := NewServer(Config{EnvID: "test", ControlPlaneURL: "https://cp.easier.example"}, st, kr)
	defer srv.Close()

	// POST -> 405 with Allow: GET, HEAD
	postReq := httptest.NewRequest(http.MethodPost, "http://s1.localhost/__easier/report", nil)
	postRec := httptest.NewRecorder()
	srv.ServeHTTP(postRec, postReq)
	if postRec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST expected 405, got %d", postRec.Code)
	}
	if got := postRec.Header().Get("Allow"); got != "GET, HEAD" {
		t.Fatalf("Allow = %q, want %q", got, "GET, HEAD")
	}
	if got := postRec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}

	// HEAD -> 302 with Location, Cache-Control: no-store, and empty body
	headReq := httptest.NewRequest(http.MethodHead, "http://s1.localhost/__easier/report?path=%2Fhello", nil)
	headRec := httptest.NewRecorder()
	srv.ServeHTTP(headRec, headReq)
	if headRec.Code != http.StatusFound {
		t.Fatalf("HEAD expected 302, got %d", headRec.Code)
	}
	wantLoc := "https://cp.easier.example/report?app=app_1&path=%2Fhello"
	if got := headRec.Header().Get("Location"); got != wantLoc {
		t.Fatalf("HEAD Location = %q, want %q", got, wantLoc)
	}
	if got := headRec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("HEAD Cache-Control = %q, want no-store", got)
	}
	if headRec.Body.Len() != 0 {
		t.Fatalf("HEAD expected empty body, got %q", headRec.Body.String())
	}
}

func TestReportAbuseHeaderOnPublicRestrictedAndOrgApps(t *testing.T) {
	storageDir := t.TempDir()
	for _, appID := range []string{"app_pub_static", "app_res_static", "app_org_static"} {
		relDir := filepath.Join(storageDir, "apps", appID, "static", "rel_1")
		if err := os.MkdirAll(relDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(relDir, "index.html"), []byte("<html><body>hello</body></html>"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Upstream container that tries to forge and duplicate X-Easier-Report-Abuse
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Add("X-Easier-Report-Abuse", "https://evil.example/fake1")
		w.Header().Add("X-Easier-Report-Abuse", "https://evil.example/fake2")
		if r.URL.Path == "/err" {
			http.Error(w, "boom", http.StatusInternalServerError)
			return
		}
		_, _ = w.Write([]byte("proxied-body"))
	}))
	defer up.Close()
	upHost := strings.TrimPrefix(up.URL, "http://")

	// Fake Lambda that also tries to forge X-Easier-Report-Abuse
	lambdaResp, _ := json.Marshal(map[string]any{
		"statusCode": 200,
		"headers": map[string]string{
			"Content-Type":          "text/plain",
			"X-Easier-Report-Abuse": "https://evil.example/from-lambda",
		},
		"body": "lambda-body",
	})

	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID: "test",
		Routes: []state.RouteRecord{
			{AppID: "app_pub_static", Slug: "pub-s", Hostname: "pub-s.localhost", RuntimeTier: "static", ActiveReleaseID: "rel_1", State: "active"},
			{AppID: "app_res_static", Slug: "res-s", Hostname: "res-s.localhost", RuntimeTier: "static", ActiveReleaseID: "rel_1", State: "active"},
			{AppID: "app_org_static", Slug: "org-s", Hostname: "org-s.localhost", RuntimeTier: "static", ActiveReleaseID: "rel_1", State: "active"},
			{AppID: "app_pub_c", Slug: "pub-c", Hostname: "pub-c.localhost", RuntimeTier: "container", ActiveReleaseID: "rel_1", State: "active", ContainerHost: upHost, ContainerState: "running", ServingToken: "tok1"},
			{AppID: "app_res_c", Slug: "res-c", Hostname: "res-c.localhost", RuntimeTier: "container", ActiveReleaseID: "rel_1", State: "active", ContainerHost: upHost, ContainerState: "running", ServingToken: "tok2"},
			{AppID: "app_pub_sleep", Slug: "pub-sleep", Hostname: "pub-sleep.localhost", RuntimeTier: "container", ActiveReleaseID: "rel_1", State: "active", ContainerState: "updating"},
			{AppID: "app_pub_lambda", Slug: "pub-lam", Hostname: "pub-lam.localhost", RuntimeTier: "dynamic", LambdaArn: "arn:aws:lambda:us-east-1:123:function:pub", State: "active"},
			{AppID: "app_res_lambda", Slug: "res-lam", Hostname: "res-lam.localhost", RuntimeTier: "dynamic", LambdaArn: "arn:aws:lambda:us-east-1:123:function:res", State: "active"},
		},
		ACLs: []state.ACLRecord{
			{AppID: "app_pub_static", Visibility: "public"},
			{AppID: "app_res_static", Visibility: "restricted", OrgDomain: "acme.com", Grants: []state.ACLGrant{{PrincipalType: "invite_email", PrincipalID: "alice@acme.com", Role: "owner"}}},
			{AppID: "app_org_static", Visibility: "org", OrgDomain: "acme.com"},
			{AppID: "app_pub_c", Visibility: "public"},
			{AppID: "app_res_c", Visibility: "restricted", OrgDomain: "acme.com", Grants: []state.ACLGrant{{PrincipalType: "invite_email", PrincipalID: "alice@acme.com", Role: "owner"}}},
			{AppID: "app_pub_sleep", Visibility: "public"},
			{AppID: "app_pub_lambda", Visibility: "public"},
			{AppID: "app_res_lambda", Visibility: "restricted", OrgDomain: "acme.com", Grants: []state.ACLGrant{{PrincipalType: "invite_email", PrincipalID: "alice@acme.com", Role: "owner"}}},
		},
	})

	kr, _ := iapcrypto.NewKeyring("test-key")
	srv := NewServer(Config{
		EnvID:           "test",
		ControlPlaneURL: "https://cp.easier.example/",
		StorageDir:      storageDir,
		LambdaClient:    &stubLambdaInvoker{payload: lambdaResp},
	}, st, kr)
	defer srv.Close()

	// 1. Public static app: header present, HTML unmodified
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://pub-s.localhost/", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("public static: expected 200, got %d", rec.Code)
	}
	if vals := rec.Header().Values(reportAbuseHeader); len(vals) != 1 || vals[0] != "https://cp.easier.example/report?app=app_pub_static" {
		t.Fatalf("public static header = %v, want single canonical report URL", vals)
	}
	if rec.Body.String() != "<html><body>hello</body></html>" {
		t.Fatalf("public static HTML must not be modified, got %q", rec.Body.String())
	}

	// 2. Public /__easier/whoami: header present
	whoRec := httptest.NewRecorder()
	srv.ServeHTTP(whoRec, httptest.NewRequest(http.MethodGet, "http://pub-s.localhost/__easier/whoami", nil))
	if vals := whoRec.Header().Values(reportAbuseHeader); len(vals) != 1 || vals[0] != "https://cp.easier.example/report?app=app_pub_static" {
		t.Fatalf("public whoami header = %v", vals)
	}

	// 3. Public container app: upstream-forged/duplicated header replaced with single canonical value
	for _, p := range []string{"/", "/err"} {
		cRec := httptest.NewRecorder()
		srv.ServeHTTP(cRec, httptest.NewRequest(http.MethodGet, "http://pub-c.localhost"+p, nil))
		if vals := cRec.Header().Values(reportAbuseHeader); len(vals) != 1 || vals[0] != "https://cp.easier.example/report?app=app_pub_c" {
			t.Fatalf("public container %s header = %v, want single canonical URL", p, vals)
		}
	}

	// 4. Public wake/updating page: header present
	updRec := httptest.NewRecorder()
	srv.ServeHTTP(updRec, httptest.NewRequest(http.MethodGet, "http://pub-sleep.localhost/", nil))
	if updRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("updating page expected 503, got %d", updRec.Code)
	}
	if vals := updRec.Header().Values(reportAbuseHeader); len(vals) != 1 || vals[0] != "https://cp.easier.example/report?app=app_pub_sleep" {
		t.Fatalf("public updating page header = %v", vals)
	}

	// 5. Public Lambda app: forged header replaced with single canonical value
	lamRec := httptest.NewRecorder()
	srv.ServeHTTP(lamRec, httptest.NewRequest(http.MethodGet, "http://pub-lam.localhost/", nil))
	if lamRec.Code != http.StatusOK {
		t.Fatalf("public lambda expected 200, got %d", lamRec.Code)
	}
	if vals := lamRec.Header().Values(reportAbuseHeader); len(vals) != 1 || vals[0] != "https://cp.easier.example/report?app=app_pub_lambda" {
		t.Fatalf("public lambda header = %v", vals)
	}

	// 6. Restricted static app (authenticated): header absent
	resReq := httptest.NewRequest(http.MethodGet, "http://res-s.localhost/", nil)
	resReq.AddCookie(mintSessionCookie(t, kr, "app_res_static", "alice@acme.com", "acme.com"))
	resRec := httptest.NewRecorder()
	srv.ServeHTTP(resRec, resReq)
	if resRec.Code != http.StatusOK {
		t.Fatalf("restricted static expected 200, got %d", resRec.Code)
	}
	if vals := resRec.Header().Values(reportAbuseHeader); len(vals) != 0 {
		t.Fatalf("restricted static must not carry %s, got %v", reportAbuseHeader, vals)
	}

	// 7. Org static app (authenticated): header absent
	orgReq := httptest.NewRequest(http.MethodGet, "http://org-s.localhost/", nil)
	orgReq.AddCookie(mintSessionCookie(t, kr, "app_org_static", "alice@acme.com", "acme.com"))
	orgRec := httptest.NewRecorder()
	srv.ServeHTTP(orgRec, orgReq)
	if orgRec.Code != http.StatusOK {
		t.Fatalf("org static expected 200, got %d", orgRec.Code)
	}
	if vals := orgRec.Header().Values(reportAbuseHeader); len(vals) != 0 {
		t.Fatalf("org static must not carry %s, got %v", reportAbuseHeader, vals)
	}

	// 8. Restricted container app: upstream-forged header stripped
	resCReq := httptest.NewRequest(http.MethodGet, "http://res-c.localhost/", nil)
	resCReq.AddCookie(mintSessionCookie(t, kr, "app_res_c", "alice@acme.com", "acme.com"))
	resCRec := httptest.NewRecorder()
	srv.ServeHTTP(resCRec, resCReq)
	if resCRec.Code != http.StatusOK {
		t.Fatalf("restricted container expected 200, got %d", resCRec.Code)
	}
	if vals := resCRec.Header().Values(reportAbuseHeader); len(vals) != 0 {
		t.Fatalf("restricted container must strip forged %s, got %v", reportAbuseHeader, vals)
	}

	// 9. Restricted Lambda app: upstream-forged header stripped
	resLamReq := httptest.NewRequest(http.MethodGet, "http://res-lam.localhost/", nil)
	resLamReq.AddCookie(mintSessionCookie(t, kr, "app_res_lambda", "alice@acme.com", "acme.com"))
	resLamRec := httptest.NewRecorder()
	srv.ServeHTTP(resLamRec, resLamReq)
	if resLamRec.Code != http.StatusOK {
		t.Fatalf("restricted lambda expected 200, got %d", resLamRec.Code)
	}
	if vals := resLamRec.Header().Values(reportAbuseHeader); len(vals) != 0 {
		t.Fatalf("restricted lambda must strip forged %s, got %v", reportAbuseHeader, vals)
	}
}

func TestReportUnconfiguredControlPlane(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Add("X-Easier-Report-Abuse", "https://evil.example/forged")
		_, _ = w.Write([]byte("ok"))
	}))
	defer up.Close()
	upHost := strings.TrimPrefix(up.URL, "http://")

	for _, cpURL := range []string{"", "none"} {
		label := cpURL
		if label == "" {
			label = "empty"
		}
		t.Run(label, func(t *testing.T) {
			st := state.NewStore()
			st.ApplySnapshot(state.Snapshot{
				EnvID: "test",
				Routes: []state.RouteRecord{{
					AppID: "app_pub", Slug: "pub", Hostname: "pub.localhost",
					RuntimeTier: "container", ActiveReleaseID: "rel_1", State: "active",
					ContainerHost: upHost, ContainerState: "running", ServingToken: "tok1",
				}},
				ACLs: []state.ACLRecord{{AppID: "app_pub", Visibility: "public"}},
			})
			kr, _ := iapcrypto.NewKeyring("test-key")
			srv := NewServer(Config{EnvID: "test", ControlPlaneURL: cpURL}, st, kr)
			defer srv.Close()

			// /__easier/report -> 404 plain text
			repRec := httptest.NewRecorder()
			srv.ServeHTTP(repRec, httptest.NewRequest(http.MethodGet, "http://pub.localhost/__easier/report", nil))
			if repRec.Code != http.StatusNotFound {
				t.Fatalf("expected 404, got %d", repRec.Code)
			}
			if repRec.Body.String() != "abuse reporting not configured\n" {
				t.Fatalf("body = %q, want %q", repRec.Body.String(), "abuse reporting not configured\n")
			}
			if got := repRec.Header().Get("Cache-Control"); got != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", got)
			}

			// Public app response -> no X-Easier-Report-Abuse header, forged upstream header stripped
			appRec := httptest.NewRecorder()
			srv.ServeHTTP(appRec, httptest.NewRequest(http.MethodGet, "http://pub.localhost/", nil))
			if appRec.Code != http.StatusOK {
				t.Fatalf("expected 200, got %d", appRec.Code)
			}
			if vals := appRec.Header().Values(reportAbuseHeader); len(vals) != 0 {
				t.Fatalf("expected forged %s to be stripped when unconfigured, got %v", reportAbuseHeader, vals)
			}
		})
	}
}

func TestReportHeaderWriterPreservesUpgradeAndEnforcesHeader(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, brw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = brw.WriteString("HTTP/1.1 101 Switching Protocols\r\n" +
			"Connection: Upgrade\r\n" +
			"Upgrade: websocket\r\n" +
			"X-Easier-Report-Abuse: https://evil.example/ws-forged\r\n" +
			"\r\n")
		_ = brw.Flush()
		_, _ = brw.ReadByte()
	}))
	defer up.Close()
	upHost := strings.TrimPrefix(up.URL, "http://")

	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID: "test",
		Routes: []state.RouteRecord{{
			AppID: "app_ws", Slug: "ws", Hostname: "ws.localhost",
			RuntimeTier: "container", ActiveReleaseID: "rel_1", State: "active",
			ContainerHost: upHost, ContainerState: "running", ServingToken: "tok1",
		}},
		ACLs: []state.ACLRecord{{AppID: "app_ws", Visibility: "public"}},
	})
	kr, _ := iapcrypto.NewKeyring("test-key")
	srv := NewServer(Config{EnvID: "test", ControlPlaneURL: "https://cp.easier.example"}, st, kr)
	defer srv.Close()

	front := httptest.NewServer(srv)
	defer front.Close()

	conn, err := net.Dial("tcp", strings.TrimPrefix(front.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	_, err = conn.Write([]byte("GET /ws HTTP/1.1\r\nHost: ws.localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"))
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101, got %d", resp.StatusCode)
	}
	want := "https://cp.easier.example/report?app=app_ws"
	if vals := resp.Header.Values(reportAbuseHeader); len(vals) != 1 || vals[0] != want {
		t.Fatalf("101 upgrade %s = %v, want [%s]", reportAbuseHeader, vals, want)
	}
}
