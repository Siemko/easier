package proxy

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/Siemko/easier/services/iap/internal/activity"
	iapcrypto "github.com/Siemko/easier/services/iap/internal/crypto"
	"github.com/Siemko/easier/services/iap/internal/state"
)

// A static public app and a restricted one, owned by alice and shared with bob.
func visitsServer(t *testing.T) (*Server, *activity.Tracker, *iapcrypto.Keyring) {
	t.Helper()
	storageDir := t.TempDir()
	for _, app := range []string{"app_pub", "app_res"} {
		dir := filepath.Join(storageDir, "apps", app, "static", "rel_1")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("<h1>hi</h1>"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	grants := []state.ACLGrant{
		{PrincipalType: "invite_email", PrincipalID: "alice@acme.com", Role: "owner"},
		{PrincipalType: "invite_email", PrincipalID: "bob@acme.com", Role: "user"},
	}
	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID: "local",
		Routes: []state.RouteRecord{
			{AppID: "app_pub", Slug: "pub", Hostname: "pub.localhost", RuntimeTier: "static", ActiveReleaseID: "rel_1", State: "active", OwnerEmail: "alice@acme.com"},
			{AppID: "app_res", Slug: "res", Hostname: "res.localhost", RuntimeTier: "static", ActiveReleaseID: "rel_1", State: "active", OwnerEmail: "alice@acme.com"},
		},
		ACLs: []state.ACLRecord{
			{AppID: "app_pub", Visibility: "public", OrgDomain: "acme.com", ACLEpoch: 1, Grants: grants},
			{AppID: "app_res", Visibility: "restricted", OrgDomain: "acme.com", ACLEpoch: 1, Grants: grants},
		},
	})
	kr, _ := iapcrypto.NewKeyring("test-key")
	tracker := activity.NewTracker()
	srv := NewServer(Config{EnvID: "local", StorageDir: storageDir, Activity: tracker}, st, kr)
	t.Cleanup(srv.Close)
	return srv, tracker, kr
}

func visitRequest(t *testing.T, srv *Server, kr *iapcrypto.Keyring, host, path, email string, html bool) int {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "http://"+host+path, nil)
	if html {
		req.Header.Set("Accept", "text/html")
	}
	if email != "" {
		appID := map[string]string{"pub.localhost": "app_pub", "res.localhost": "app_res"}[host]
		cookie, err := kr.SealSession(iapcrypto.SessionClaims{
			UserID: "usr_" + email, Email: email, OrgDomain: "acme.com", AppID: appID, SessionVer: 1,
			IssuedAt: time.Now().Unix(), ExpiresAt: time.Now().Add(time.Hour).Unix(),
		})
		if err != nil {
			t.Fatal(err)
		}
		req.AddCookie(&http.Cookie{Name: srv.cookieName(), Value: cookie})
	}
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	return rec.Code
}

func TestVisitsBySignedInNonOwnersAndAnonymousPageLoadsAreCountedForEveryApp(t *testing.T) {
	srv, tracker, kr := visitsServer(t)

	// Not visits: the owner, anonymous API calls, /__easier/ paths, a refused (redirected) anonymous visitor.
	if code := visitRequest(t, srv, kr, "pub.localhost", "/", "alice@acme.com", true); code != http.StatusOK {
		t.Fatalf("owner: %d", code)
	}
	visitRequest(t, srv, kr, "pub.localhost", "/api", "", false)
	visitRequest(t, srv, kr, "pub.localhost", "/__easier/whoami", "bob@acme.com", true)
	if code := visitRequest(t, srv, kr, "res.localhost", "/", "", true); code != http.StatusFound {
		t.Fatalf("anonymous on a restricted app: %d", code)
	}
	if got := tracker.SnapshotVisits(); len(got) != 0 {
		t.Fatalf("counted: %+v", got)
	}

	// Visits: a signed-in viewer (any request), an anonymous page load of a public app.
	if code := visitRequest(t, srv, kr, "res.localhost", "/data.json", "bob@acme.com", false); code == http.StatusFound {
		t.Fatal("bob was redirected")
	}
	visitRequest(t, srv, kr, "pub.localhost", "/", "", true)
	got := tracker.SnapshotVisits()
	if got["app_res"].Viewer != 1 || got["app_res"].Anonymous != 0 || got["app_pub"].Anonymous != 1 || got["app_pub"].Viewer != 0 {
		t.Fatalf("visits: %+v", got)
	}
	// Visits never identify the visitor, and aren't requests (static apps don't take part in sleep).
	if apps := tracker.Snapshot(); len(apps) != 0 {
		t.Fatalf("static apps listed: %+v", apps)
	}
}
