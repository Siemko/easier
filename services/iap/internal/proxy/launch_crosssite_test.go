package proxy

import (
	"net/http"
	"strings"
	"testing"

	"github.com/Siemko/easier/services/iap/internal/state"
)

func TestCrossSiteRequestsWithTheSessionAreRefused(t *testing.T) {
	const own = "https://{host}" // the app under test
	cases := []struct {
		name   string
		method string
		hdr    map[string]string
		cookie bool
		ws     bool
		want   int
	}{
		{"same-site POST", "POST", map[string]string{"Sec-Fetch-Site": "same-site"}, true, false, 403},
		{"cross-site POST", "POST", map[string]string{"Sec-Fetch-Site": "cross-site"}, true, false, 403},
		{"cross-site PUT", "PUT", map[string]string{"Sec-Fetch-Site": "cross-site"}, true, false, 403},
		{"same-site PATCH", "PATCH", map[string]string{"Sec-Fetch-Site": "same-site"}, true, false, 403},
		{"same-site DELETE", "DELETE", map[string]string{"Sec-Fetch-Site": "same-site"}, true, false, 403},
		{"lower-case patch", "patch", map[string]string{"Sec-Fetch-Site": "same-site"}, true, false, 403},
		{"lower-case post", "post", map[string]string{"Sec-Fetch-Site": "cross-site"}, true, false, 403},
		{"custom verb", "PURGE", map[string]string{"Sec-Fetch-Site": "cross-site"}, true, false, 403},
		{"custom verb, Origin only", "MKCOL", map[string]string{"Origin": "https://evil.localhost"}, true, false, 403},
		{"TRACE", "TRACE", map[string]string{"Sec-Fetch-Site": "same-site"}, true, false, 403},
		{"Sec-Fetch-Site wins over a matching Origin", "POST", map[string]string{"Sec-Fetch-Site": "same-site", "Origin": own}, true, false, 403},
		{"no Sec-Fetch-Site, sibling Origin", "POST", map[string]string{"Origin": "https://evil.localhost"}, true, false, 403},
		{"no Sec-Fetch-Site, Origin null", "POST", map[string]string{"Origin": "null"}, true, false, 403},
		{"no Sec-Fetch-Site, Origin with another scheme", "POST", map[string]string{"Origin": "http://{host}"}, true, false, 403},
		{"WebSocket from a sibling (Sec-Fetch-Site)", "GET", map[string]string{"Sec-Fetch-Site": "same-site", "Origin": "https://evil.localhost"}, true, true, 403},
		{"WebSocket from a sibling (Origin only)", "GET", map[string]string{"Origin": "https://evil.localhost"}, true, true, 403},

		{"same-origin POST", "POST", map[string]string{"Sec-Fetch-Site": "same-origin", "Origin": own}, true, false, 200},
		{"user-initiated POST (none)", "POST", map[string]string{"Sec-Fetch-Site": "none"}, true, false, 200},
		{"own Origin, no Sec-Fetch-Site", "POST", map[string]string{"Origin": own}, true, false, 200},
		{"own Origin in another case", "POST", map[string]string{"Origin": "HTTPS://{host}"}, true, false, 200},
		{"neither header (curl)", "POST", nil, true, false, 200},
		{"cross-site GET is safe", "GET", map[string]string{"Sec-Fetch-Site": "cross-site"}, true, false, 200},
		{"cross-site HEAD is safe", "HEAD", map[string]string{"Sec-Fetch-Site": "same-site"}, true, false, 200},
		{"cross-site OPTIONS is safe", "OPTIONS", map[string]string{"Sec-Fetch-Site": "cross-site"}, true, false, 200},
		{"lower-case get is safe", "get", map[string]string{"Sec-Fetch-Site": "cross-site"}, true, false, 200},
		{"cross-site POST without the session cookie", "POST", map[string]string{"Sec-Fetch-Site": "cross-site"}, false, false, 200},
	}
	for tier, build := range tierFixtures(t) {
		t.Run(tier, func(t *testing.T) {
			for _, c := range cases {
				l, be, host := build()
				before := len(be.seen())
				req := newReq(c.method, host, "/api", "")
				req.Host = host
				if c.cookie {
					req.AddCookie(&http.Cookie{Name: "__Host-easier_sess", Value: "whatever"})
				}
				for k, v := range c.hdr {
					req.Header.Set(k, strings.ReplaceAll(v, "{host}", host))
				}
				if c.ws {
					req.Header.Set("Connection", "Upgrade")
					req.Header.Set("Upgrade", "websocket")
				}
				rec := l.do(req)
				if rec.Code != c.want {
					t.Errorf("%s: got %d, want %d", c.name, rec.Code, c.want)
				}
				if c.want == 403 && len(be.seen()) != before {
					t.Errorf("%s: the refused request reached the app", c.name)
				}
				if c.want == 403 && !strings.Contains(rec.Body.String(), "[security] allow_cross_site_requests = true") {
					t.Errorf("%s: the 403 doesn't name the opt-out: %q", c.name, rec.Body.String())
				}
			}
		})
	}
}

func TestWebhooksAndCronsAreExemptFromTheCrossSiteCheck(t *testing.T) {
	for tier, build := range tierFixtures(t) {
		t.Run(tier, func(t *testing.T) {
			l, _, host := build()
			appID := map[string]string{"lambda": "app_l", "container": "app_c"}[tier]
			hook := newReq(http.MethodPost, host, hookPath, `{"x":1}`)
			hook.Header.Set("X-Hub-Signature-256", hmacSig(`{"x":1}`))
			hook.Header.Set("Sec-Fetch-Site", "cross-site")
			hook.Header.Set("Origin", "https://evil.example")
			hook.AddCookie(&http.Cookie{Name: "__Host-easier_sess", Value: "x"})
			if rec := l.do(hook); rec.Code != http.StatusOK {
				t.Errorf("webhook: got %d", rec.Code)
			}
			cron := newReq(http.MethodPost, host, cronPath, "")
			cron.Header.Set("X-Easier-Cron-Signature", cronSig(appID, cronPath))
			cron.Header.Set("Sec-Fetch-Site", "cross-site")
			cron.AddCookie(&http.Cookie{Name: "__Host-easier_sess", Value: "x"})
			if rec := l.do(cron); rec.Code != http.StatusOK {
				t.Errorf("cron: got %d", rec.Code)
			}
		})
	}
}

func TestAppsCanOptOutOfTheCrossSiteCheck(t *testing.T) {
	lam := newLambdaRecorder()
	route := lambdaRoute("app_l", "l-app.localhost")
	route.AllowCrossSiteRequests = true
	l := newLaunch(t, Config{}, lam, []state.RouteRecord{route}, []state.ACLRecord{acl("app_l", "public")})
	req := newReq(http.MethodPost, "l-app.localhost", "/api", "")
	req.Header.Set("Sec-Fetch-Site", "cross-site")
	req.AddCookie(&http.Cookie{Name: "__Host-easier_sess", Value: "x"})
	if rec := l.do(req); rec.Code != http.StatusOK {
		t.Fatalf("opted-out app: got %d, want 200", rec.Code)
	}
}

func TestRouteRecordCarriesTheOptOutFromTheWire(t *testing.T) {
	st := state.NewStore()
	if err := st.ApplyEvent("snapshot", []byte(`{"env_id":"e","routes":[{"app_id":"a","hostname":"a.example.com","allow_cross_site_requests":true},{"app_id":"b","hostname":"b.example.com"}],"acls":[],"revoked_users":{}}`)); err != nil {
		t.Fatal(err)
	}
	a, _ := st.RouteForHost("a.example.com")
	b, _ := st.RouteForHost("b.example.com")
	if !a.AllowCrossSiteRequests || b.AllowCrossSiteRequests {
		t.Fatalf("a=%v b=%v", a.AllowCrossSiteRequests, b.AllowCrossSiteRequests)
	}
}
