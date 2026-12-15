package proxy

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	iapcrypto "github.com/Siemko/easier/services/iap/internal/crypto"
	"github.com/Siemko/easier/services/iap/internal/state"
	"github.com/aws/aws-sdk-go-v2/service/lambda"
)

func TestStripIAPCookies(t *testing.T) {
	h := http.Header{}
	h.Add("Cookie", "__Host-easier_sess=s; app_pref=dark; easier_state=a1")
	h.Add("Cookie", "EASIER_SESS=x; theme=light; __host-Easier_State=r2; easier_session_id=keep")
	stripIAPCookies(h)
	if got := h.Values("Cookie"); len(got) != 1 || got[0] != "app_pref=dark; theme=light; easier_session_id=keep" {
		t.Fatalf("app cookies only, as one header: got %q", got)
	}

	only := http.Header{"Cookie": {"__Host-easier_sess=s; __Host-easier_state=a"}}
	stripIAPCookies(only)
	if _, ok := only["Cookie"]; ok {
		t.Fatalf("a request carrying only the IAP's cookies must reach the app with none, got %q", only.Values("Cookie"))
	}
}

func TestDropIAPSetCookies(t *testing.T) {
	h := http.Header{}
	for _, c := range []string{
		"__Host-easier_sess=forged; Path=/; Secure; HttpOnly",
		"app_pref=dark; Path=/",
		"easier_sess=; Max-Age=0",
		"__Host-EASIER_STATE=aAAAA; Path=/; Secure",
		"easier_sess",
		"session=abc; HttpOnly",
		// Nameless cookies: browsers send these back as `__Host-easier_sess=forged` / `easier_state=x`.
		"=__Host-easier_sess=forged; Path=/; Secure",
		" =easier_state=x",
		"=theme=dark",
		"=plainvalue",
	} {
		h.Add("Set-Cookie", c)
	}
	dropIAPSetCookies(h)
	want := []string{"app_pref=dark; Path=/", "session=abc; HttpOnly", "=theme=dark", "=plainvalue"}
	if got := h.Values("Set-Cookie"); strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("expected only the app's own cookies %q, got %q", want, got)
	}
}

func TestLimitClearSiteData(t *testing.T) {
	cases := map[string]string{
		`"cookies"`:                     "",
		`"cache", "cookies", "storage"`: `"cache", "storage"`,
		`"*"`:                           `"cache", "storage", "executionContexts", "clientHints"`,
		`"cache"`:                       `"cache"`,
		`"COOKIES", "unknown"`:          "",
	}
	for in, want := range cases {
		h := http.Header{"Clear-Site-Data": {in}}
		limitClearSiteData(h)
		if got := h.Get("Clear-Site-Data"); got != want {
			t.Fatalf("Clear-Site-Data %s: got %q, want %q", in, got, want)
		}
		if _, present := h["Clear-Site-Data"]; want == "" && present {
			t.Fatalf("Clear-Site-Data %s: expected the header to go", in)
		}
	}
}

type capturingLambda struct {
	payload []byte
	event   map[string]any
}

func (c *capturingLambda) Invoke(_ context.Context, in *lambda.InvokeInput, _ ...func(*lambda.Options)) (*lambda.InvokeOutput, error) {
	_ = json.Unmarshal(in.Payload, &c.event)
	return &lambda.InvokeOutput{Payload: c.payload}, nil
}

// End to end, for both server runtimes and both cookie names (production's __Host- ones, development's): the viewer's
// IAP session and sign-in state cookies never reach the app, and the app can't set nor clear them; the app's own
// cookies pass both ways.
func TestAppsNeverSeeNorSetTheIAPsCookies(t *testing.T) {
	for _, secure := range []bool{true, false} {
		t.Run(map[bool]string{true: "secure", false: "development"}[secure], func(t *testing.T) {
			testAppsNeverSeeNorSetTheIAPsCookies(t, secure)
		})
	}
}

func testAppsNeverSeeNorSetTheIAPsCookies(t *testing.T, secure bool) {
	prefix := ""
	if secure {
		prefix = "__Host-"
	}
	var containerSaw string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		containerSaw = strings.Join(r.Header.Values("Cookie"), " | ")
		w.Header().Add("Set-Cookie", "easier_sess=forged; Path=/; HttpOnly")
		w.Header().Add("Set-Cookie", "__Host-easier_state=aForged; Path=/; Secure")
		w.Header().Add("Set-Cookie", "=__Host-easier_sess=forged; Path=/; Secure")
		w.Header().Add("Set-Cookie", "app_pref=dark; Path=/")
		w.Header().Set("Clear-Site-Data", `"cookies", "cache"`)
		_, _ = w.Write([]byte("container"))
	}))
	defer up.Close()

	lambdaResp, _ := json.Marshal(map[string]any{
		"statusCode": 200,
		"headers": map[string]string{
			"Content-Type":    "text/plain",
			"Set-Cookie":      "easier_sess=forged-by-header",
			"clear-site-data": `"*"`,
		},
		"cookies": []string{"easier_sess=forged; Path=/", "app_pref=dark; Path=/"},
		"body":    "lambda",
	})
	lam := &capturingLambda{payload: lambdaResp}

	grants := []state.ACLGrant{{PrincipalType: "invite_email", PrincipalID: "alice@acme.com", Role: "owner"}}
	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID: "test",
		Routes: []state.RouteRecord{
			{AppID: "app_c", Slug: "c", Hostname: "c.localhost", RuntimeTier: "container", ActiveReleaseID: "rel_1", State: "active",
				ContainerHost: strings.TrimPrefix(up.URL, "http://"), ContainerState: "running", ServingToken: "tok"},
			{AppID: "app_l", Slug: "l", Hostname: "l.localhost", RuntimeTier: "dynamic", State: "active",
				LambdaArn: "arn:aws:lambda:eu-west-1:123:function:l"},
		},
		ACLs: []state.ACLRecord{
			{AppID: "app_c", Visibility: "restricted", OrgDomain: "acme.com", Grants: grants},
			{AppID: "app_l", Visibility: "restricted", OrgDomain: "acme.com", Grants: grants},
		},
	})
	kr, _ := iapcrypto.NewKeyring("test-key")
	srv := NewServer(Config{
		EnvID: "test", ControlPlaneURL: "https://cp.easier.example", LambdaClient: lam, SecureCookies: secure,
	}, st, kr)
	defer srv.Close()

	request := func(host, appID string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "http://"+host+"/", nil)
		session := mintSessionCookie(t, kr, appID, "alice@acme.com", "acme.com")
		session.Name = prefix + "easier_sess"
		req.AddCookie(session)
		req.AddCookie(&http.Cookie{Name: prefix + "easier_state", Value: newSignInState(false)})
		req.AddCookie(&http.Cookie{Name: "app_pref", Value: "light"})
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec
	}
	checkResponse := func(name string, rec *httptest.ResponseRecorder) {
		t.Helper()
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: expected 200 (the viewer is signed in), got %d %q", name, rec.Code, rec.Body.String())
		}
		got := rec.Header().Values("Set-Cookie")
		if len(got) != 1 || got[0] != "app_pref=dark; Path=/" {
			t.Fatalf("%s: the app may set only its own cookies, got %q", name, got)
		}
		if csd := rec.Header().Values("Clear-Site-Data"); len(csd) > 1 || strings.Contains(strings.Join(csd, ","), "cookies") ||
			strings.Contains(strings.Join(csd, ","), "*") {
			t.Fatalf("%s: the app can't clear cookies, got Clear-Site-Data %q", name, csd)
		}
	}

	checkResponse("container", request("c.localhost", "app_c"))
	if containerSaw != "app_pref=light" {
		t.Fatalf("container: the app must see only its own cookies, got %q", containerSaw)
	}

	checkResponse("lambda", request("l.localhost", "app_l"))
	headers, _ := lam.event["headers"].(map[string]any)
	if got := headers["cookie"]; got != "app_pref=light" {
		t.Fatalf("lambda: the app must see only its own cookies, got %v", got)
	}
}

// A real WebSocket upgrade through the container proxy: ReverseProxy hands the 101 to ModifyResponse and hijacks
// before WriteHeader, so the upstream policy must hold there (the app's 101 can't set nor clear the IAP's cookies).
func TestUpgradeResponsesCantSetTheIAPsCookies(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, brw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = brw.WriteString("HTTP/1.1 101 Switching Protocols\r\n" +
			"Connection: Upgrade\r\n" +
			"Upgrade: websocket\r\n" +
			"Set-Cookie: __Host-easier_sess=forged; Path=/; Secure\r\n" +
			"Set-Cookie: =easier_state=forged\r\n" +
			"Set-Cookie: ws_room=1\r\n" +
			"Clear-Site-Data: \"cookies\"\r\n" +
			"\r\n")
		_ = brw.Flush()
		_, _ = brw.ReadByte()
	}))
	defer up.Close()

	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID: "test",
		Routes: []state.RouteRecord{{
			AppID: "app_ws", Slug: "ws", Hostname: "ws.localhost", RuntimeTier: "container", ActiveReleaseID: "rel_1",
			State: "active", ContainerHost: strings.TrimPrefix(up.URL, "http://"), ContainerState: "running", ServingToken: "tok",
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
	if _, err := conn.Write([]byte("GET /ws HTTP/1.1\r\nHost: ws.localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")); err != nil {
		t.Fatal(err)
	}
	res, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101, got %d", res.StatusCode)
	}
	if got := res.Header.Values("Set-Cookie"); len(got) != 1 || got[0] != "ws_room=1" {
		t.Fatalf("expected only the app's cookie on the upgrade, got %q", got)
	}
	if csd := res.Header.Values("Clear-Site-Data"); len(csd) != 0 {
		t.Fatalf("the upgrade can't clear cookies, got Clear-Site-Data %q", csd)
	}
}
