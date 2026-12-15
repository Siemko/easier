package proxy

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Siemko/easier/services/iap/internal/activity"
	iapcrypto "github.com/Siemko/easier/services/iap/internal/crypto"
	"github.com/Siemko/easier/services/iap/internal/state"
)

// fakeWakeCP answers wake calls with `answer` (and `status`), recording them.
type fakeWakeCP struct {
	*httptest.Server
	mu     sync.Mutex
	calls  []map[string]any
	paths  []string
	answer WakeAnswer
	status int
}

func newFakeWakeCP(t *testing.T, answer WakeAnswer, status int) *fakeWakeCP {
	cp := &fakeWakeCP{answer: answer, status: status}
	cp.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		cp.mu.Lock()
		cp.calls = append(cp.calls, body)
		cp.paths = append(cp.paths, r.URL.Path)
		answer, status := cp.answer, cp.status
		cp.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(answer)
	}))
	t.Cleanup(cp.Close)
	return cp
}

func (cp *fakeWakeCP) callCount() int {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	return len(cp.calls)
}

func sleepingServer(t *testing.T, cpURL, containerState string) (*Server, *activity.Tracker) {
	t.Helper()
	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID: "test",
		Routes: []state.RouteRecord{{
			AppID: "app_c", Slug: "c-app", Hostname: "c-app.localhost", RuntimeTier: "container",
			ActiveReleaseID: "rel_1", DBEngine: "sqlite", State: "active",
			ContainerHost: "127.0.0.1:1", ContainerState: containerState, ServingToken: "tok1",
		}},
		ACLs: []state.ACLRecord{{AppID: "app_c", Visibility: "public"}},
	})
	kr, _ := iapcrypto.NewKeyring("test-key")
	tracker := activity.NewTracker()
	srv := NewServer(Config{EnvID: "test", ControlPlaneURL: cpURL, Activity: tracker}, st, kr)
	t.Cleanup(srv.Close)
	return srv, tracker
}

func get(srv *Server, method, path string, header map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, "http://c-app.localhost"+path, nil)
	req.RemoteAddr = "10.0.0.5:4242"
	for k, v := range header {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	return rec
}

func TestASleepingAppIsWokenAndNoRequestIsHeld(t *testing.T) {
	cp := newFakeWakeCP(t, WakeAnswer{State: "starting"}, http.StatusOK)
	srv, tracker := sleepingServer(t, cp.URL, "asleep")

	page := get(srv, http.MethodGet, "/", map[string]string{"Accept": "text/html", "X-Forwarded-For": "1.2.3.4, 203.0.113.9"})
	body := page.Body.String()
	if page.Code != http.StatusServiceUnavailable || page.Header().Get(undeliveredHeader) != "1" ||
		!strings.Contains(body, "Starting c-app") || !strings.Contains(body, "/__easier/status") ||
		strings.Contains(body, `http-equiv="refresh"`) {
		t.Fatalf("browser: %d %v %s", page.Code, page.Header(), body)
	}
	// Wakes take ~2 minutes (the deployment gate included); "taking longer" only after 4.
	if !strings.Contains(body, "usually takes about two minutes") || !strings.Contains(body, "> 240000") {
		t.Fatalf("starting page copy: %s", body)
	}
	if cp.callCount() != 1 || cp.paths[0] != "/v1/dataplane/environments/test/apps/app_c/wake" {
		t.Fatalf("wake calls: %v", cp.paths)
	}
	// An anonymous visitor of a public app, by the address the ALB appended.
	if c := cp.calls[0]; c["trigger"] != "request" || c["class"] != "browser" || c["anonymous"] != true || c["client"] != "203.0.113.9" {
		t.Fatalf("wake call: %v", c)
	}

	for _, tc := range []struct {
		name, method, accept, upgrade string
		retryAfter                    string
		html                          bool
	}{
		{"api", http.MethodPost, "application/json", "", "15", false},
		{"form post from a browser", http.MethodPost, "text/html", "", "15", true},
		{"websocket", http.MethodGet, "text/html", "websocket", "10", false},
	} {
		h := map[string]string{"Accept": tc.accept}
		if tc.upgrade != "" {
			h["Upgrade"], h["Connection"] = tc.upgrade, "Upgrade"
		}
		rec := get(srv, tc.method, "/x", h)
		if rec.Code != http.StatusServiceUnavailable || rec.Header().Get(undeliveredHeader) != "1" ||
			rec.Header().Get("Retry-After") != tc.retryAfter {
			t.Fatalf("%s: %d %v", tc.name, rec.Code, rec.Header())
		}
		if tc.html != strings.Contains(rec.Body.String(), "Starting c-app") {
			t.Fatalf("%s: html=%v body %s", tc.name, tc.html, rec.Body.String())
		}
		if !tc.html && !strings.Contains(rec.Body.String(), `"app_starting"`) {
			t.Fatalf("%s: body %s", tc.name, rec.Body.String())
		}
	}
	// One wake call per app per 10 s while it starts; requests to a sleeping app aren't activity.
	if cp.callCount() != 1 {
		t.Fatalf("wake calls: %d", cp.callCount())
	}
	if snap := tracker.Snapshot(); len(snap) != 0 {
		t.Fatalf("activity: %+v", snap)
	}
}

func TestWebhooksToASleepingAppGet503RetryAfter30(t *testing.T) {
	cp := newFakeWakeCP(t, WakeAnswer{State: "starting"}, http.StatusOK)
	srv, _ := sleepingServer(t, cp.URL, "asleep")
	route, _ := srv.store.RouteForHost("c-app.localhost")
	rec := httptest.NewRecorder()
	srv.dispatchApp(rec, httptest.NewRequest(http.MethodPost, "http://c-app.localhost/hook", nil), route, activity.Webhook, true)
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") != "30" ||
		rec.Header().Get(undeliveredHeader) != "1" {
		t.Fatalf("webhook: %d %v", rec.Code, rec.Header())
	}
	if c := cp.calls[0]; c["trigger"] != "webhook" || c["class"] != "webhook" || c["anonymous"] != false || c["client"] != "" {
		t.Fatalf("wake call: %v", c)
	}
}

func TestAFailedWakeShowsAPageThatDoesntPollAndIsCachedUntilRetryAfter(t *testing.T) {
	cp := newFakeWakeCP(t, WakeAnswer{State: "failed", RetryAfter: 120, Message: "x"}, http.StatusServiceUnavailable)
	srv, _ := sleepingServer(t, cp.URL, "asleep")
	for i := 0; i < 2; i++ {
		rec := get(srv, http.MethodGet, "/", map[string]string{"Accept": "text/html"})
		body := rec.Body.String()
		if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") != "120" ||
			rec.Header().Get(undeliveredHeader) != "1" || strings.Contains(body, "/__easier/status") ||
			strings.Contains(body, `http-equiv="refresh"`) || !strings.Contains(body, "couldn&#39;t start") {
			t.Fatalf("failed page: %d %v %s", rec.Code, rec.Header(), body)
		}
	}
	if cp.callCount() != 1 {
		t.Fatalf("a failed answer is cached until retry_after: %d calls", cp.callCount())
	}
}

func TestARefusedWakeAndAnUnreachableControlPlane(t *testing.T) {
	cp := newFakeWakeCP(t, WakeAnswer{State: "refused", Reason: "too_many_awake_apps", RetryAfter: 300, Message: "25 apps are already awake"}, http.StatusConflict)
	srv, _ := sleepingServer(t, cp.URL, "asleep")
	rec := get(srv, http.MethodGet, "/", map[string]string{"Accept": "text/html"})
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") != "300" ||
		!strings.Contains(rec.Body.String(), "can&#39;t start right now") {
		t.Fatalf("refused: %d %v %s", rec.Code, rec.Header(), rec.Body.String())
	}
	api := get(srv, http.MethodGet, "/api", nil)
	if api.Code != http.StatusServiceUnavailable || !strings.Contains(api.Body.String(), `"too_many_awake_apps"`) {
		t.Fatalf("refused api: %d %s", api.Code, api.Body.String())
	}

	cp.Close()
	down, _ := sleepingServer(t, cp.URL, "asleep")
	rec = get(down, http.MethodGet, "/", map[string]string{"Accept": "text/html"})
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") != "30" ||
		rec.Header().Get(undeliveredHeader) != "1" || !strings.Contains(rec.Body.String(), "temporarily unavailable") {
		t.Fatalf("control plane down: %d %v %s", rec.Code, rec.Header(), rec.Body.String())
	}
}

func TestStatusAsksForAWakeWhileAsleepAndIsNotActivity(t *testing.T) {
	cp := newFakeWakeCP(t, WakeAnswer{State: "starting"}, http.StatusOK)
	srv, tracker := sleepingServer(t, cp.URL, "asleep")
	rec := get(srv, http.MethodGet, "/__easier/status", nil)
	var got map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	if rec.Code != http.StatusOK || got["state"] != "starting" || rec.Header().Get(undeliveredHeader) != "1" {
		t.Fatalf("status: %d %v", rec.Code, got)
	}
	if cp.callCount() != 1 || cp.calls[0]["trigger"] != "status" {
		t.Fatalf("wake calls: %v", cp.calls)
	}

	running, _ := sleepingServer(t, cp.URL, "running")
	rec = get(running, http.MethodGet, "/__easier/status", nil)
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	if got["state"] != "running" || cp.callCount() != 1 {
		t.Fatalf("running: %v, %d calls", got, cp.callCount())
	}
	if snap := tracker.Snapshot(); len(snap) != 0 {
		t.Fatalf("status polls are not activity: %+v", snap)
	}
}

func TestPagesTheIAPServesInsteadOfTheAppAreMarkedUndelivered(t *testing.T) {
	for _, st := range []string{"updating", "restarting", "failed"} {
		srv, _ := sleepingServer(t, "", st)
		if rec := get(srv, http.MethodGet, "/", nil); rec.Header().Get(undeliveredHeader) != "1" {
			t.Fatalf("%s page: %v", st, rec.Header())
		}
	}
	// A dial failure (the task is gone): the restarting page.
	srv, _ := sleepingServer(t, "", "running")
	if rec := get(srv, http.MethodPost, "/", nil); rec.Header().Get(undeliveredHeader) != "1" {
		t.Fatalf("dial failure: %d %v", rec.Code, rec.Header())
	}
}

func TestClientKeyIsTheRightmostForwardedAddressWithIPv6By64(t *testing.T) {
	for _, tc := range []struct{ xff, remote, want string }{
		{"198.51.100.7", "10.0.0.1:1", "198.51.100.7"},
		{"6.6.6.6, 198.51.100.7", "10.0.0.1:1", "198.51.100.7"},
		{"2001:db8:1:2:3:4:5:6", "10.0.0.1:1", "2001:db8:1:2::/64"},
		{"", "[2001:db8:aa:bb::9]:443", "2001:db8:aa:bb::/64"},
		{"", "192.0.2.1:5555", "192.0.2.1"},
		{"garbage", "10.0.0.1:1", "unknown"},
	} {
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		r.RemoteAddr = tc.remote
		if tc.xff != "" {
			r.Header.Set("X-Forwarded-For", tc.xff)
		}
		if got := clientKey(r); got != tc.want {
			t.Errorf("xff=%q remote=%q: %s, want %s", tc.xff, tc.remote, got, tc.want)
		}
	}
}

func TestWakeCallsAreLimitedPerSecond(t *testing.T) {
	cp := newFakeWakeCP(t, WakeAnswer{State: "starting"}, http.StatusOK)
	w := newWaker(cp.URL, "test", "")
	now := time.Unix(1_800_000_000, 0)
	w.now = func() time.Time { return now }
	for i := 0; i < wakeCallsPerSecond; i++ {
		if _, err := w.Wake(context.Background(), "app_"+string(rune('a'+i)), "request", "api", false, ""); err != nil {
			t.Fatalf("call %d: %v", i, err)
		}
	}
	if _, err := w.Wake(context.Background(), "app_z", "request", "api", false, ""); err != errWakeThrottled {
		t.Fatalf("over the limit: %v", err)
	}
	now = now.Add(time.Second)
	if _, err := w.Wake(context.Background(), "app_z", "request", "api", false, ""); err != nil {
		t.Fatalf("next second: %v", err)
	}
	// A starting answer is cached 10 s per app.
	if _, err := w.Wake(context.Background(), "app_z", "request", "api", false, ""); err != nil || cp.callCount() != wakeCallsPerSecond+1 {
		t.Fatalf("cached: %v, %d calls", err, cp.callCount())
	}
}

// Opus review of steps 2–4: anonymous refusals concern one visitor, never the app's other visitors or its editors.
func TestAnonymousRefusalsAreCachedPerClientAndNeverServedToAuthenticatedRequests(t *testing.T) {
	cp := newFakeWakeCP(t, WakeAnswer{State: "refused", Reason: "anonymous_limit", RetryAfter: 3600, Message: "x"}, http.StatusTooManyRequests)
	srv, _ := sleepingServer(t, cp.URL, "asleep")
	visitor := map[string]string{"Accept": "text/html", "X-Forwarded-For": "203.0.113.9"}
	for i := 0; i < 2; i++ {
		if rec := get(srv, http.MethodGet, "/", visitor); !strings.Contains(rec.Body.String(), "can&#39;t start right now") {
			t.Fatalf("refused visitor: %s", rec.Body.String())
		}
	}
	if cp.callCount() != 1 {
		t.Fatalf("the visitor's refusal is cached for that visitor: %d calls", cp.callCount())
	}
	// Another visitor asks again (and is refused too, by the CP).
	get(srv, http.MethodGet, "/", map[string]string{"Accept": "text/html", "X-Forwarded-For": "198.51.100.1"})
	if cp.callCount() != 2 {
		t.Fatalf("another visitor: %d calls", cp.callCount())
	}
	// An authenticated request (here a webhook) never gets an anonymous refusal: it asks, and the app starts.
	cp.mu.Lock()
	cp.answer, cp.status = WakeAnswer{State: "starting"}, http.StatusOK
	cp.mu.Unlock()
	route, _ := srv.store.RouteForHost("c-app.localhost")
	rec := httptest.NewRecorder()
	srv.dispatchApp(rec, httptest.NewRequest(http.MethodGet, "http://c-app.localhost/", nil), route, activity.Browser, true)
	if cp.callCount() != 3 || rec.Header().Get("Retry-After") != "15" {
		t.Fatalf("authenticated: %d calls, %d %v", cp.callCount(), rec.Code, rec.Header())
	}
	// From now on the app is starting, for everyone (a per-app answer).
	if rec := get(srv, http.MethodGet, "/", visitor); !strings.Contains(rec.Body.String(), "Starting c-app") || cp.callCount() != 3 {
		t.Fatalf("after: %d calls, %s", cp.callCount(), rec.Body.String())
	}
}

func TestPerAppRefusalsAreServedToEveryone(t *testing.T) {
	cp := newFakeWakeCP(t, WakeAnswer{State: "refused", Reason: "too_many_awake_apps", RetryAfter: 60, Message: "x"}, http.StatusConflict)
	srv, _ := sleepingServer(t, cp.URL, "asleep")
	get(srv, http.MethodGet, "/", map[string]string{"X-Forwarded-For": "203.0.113.9"})
	get(srv, http.MethodGet, "/", map[string]string{"X-Forwarded-For": "198.51.100.1"})
	if cp.callCount() != 1 {
		t.Fatalf("full caps concern the app: %d calls", cp.callCount())
	}
}

// Only the IAP marks a response undelivered: an app setting the header could make Run Now send its POST again.
func TestAnAppCannotMarkItsResponseUndelivered(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(undeliveredHeader, "1")
		w.Header().Set("X-App", "yes")
		_, _ = w.Write([]byte("ran"))
	}))
	defer up.Close()
	srv, _ := sleepingServer(t, "", "running")
	route, _ := srv.store.RouteForHost("c-app.localhost")
	route.ContainerHost = strings.TrimPrefix(up.URL, "http://")
	rec := httptest.NewRecorder()
	srv.dispatchApp(rec, httptest.NewRequest(http.MethodPost, "http://c-app.localhost/cron-nightly", nil), route, activity.Cron, true)
	if rec.Code != http.StatusOK || rec.Body.String() != "ran" || rec.Header().Get("X-App") != "yes" ||
		rec.Header().Get(undeliveredHeader) != "" {
		t.Fatalf("container app: %d %v %s", rec.Code, rec.Header(), rec.Body.String())
	}
}

// The Starting page (people wait ~2 minutes there) carries the "Shared with Easier" line, a link to the control
// plane's /go/easier; NoSharePromo leaves it off. Either way it is the IAP's own page, never an app response.
func TestTheStartingPageCarriesTheSharePromoUnlessItIsOff(t *testing.T) {
	cp := newFakeWakeCP(t, WakeAnswer{State: "starting"}, http.StatusOK)
	srv, _ := sleepingServer(t, cp.URL, "asleep")
	body := get(srv, http.MethodGet, "/", map[string]string{"Accept": "text/html"}).Body.String()
	want := `href="` + cp.URL + `/go/easier?from=starting"`
	if !strings.Contains(body, want) || !strings.Contains(body, "Deploy and share your own app") {
		t.Fatalf("starting page without the promo line (%s): %s", want, body)
	}

	srv.cfg.NoSharePromo = true
	if body := get(srv, http.MethodGet, "/", map[string]string{"Accept": "text/html"}).Body.String(); strings.Contains(body, "/go/easier") {
		t.Fatalf("promo line shown while off: %s", body)
	}
}

func TestSharePromoURL(t *testing.T) {
	for _, tc := range []struct {
		cp   string
		off  bool
		want string
	}{
		{"https://api.easier.sh", false, "https://api.easier.sh/go/easier?from=starting"},
		{" https://api.easier.sh/ ", false, "https://api.easier.sh/go/easier?from=starting"},
		{"", false, ""},
		{"none", false, ""},
		{"https://api.easier.sh", true, ""},
	} {
		s := &Server{cfg: Config{ControlPlaneURL: tc.cp, NoSharePromo: tc.off}}
		if got := s.sharePromoURL("starting"); got != tc.want {
			t.Errorf("sharePromoURL(cp=%q, off=%v) = %q, want %q", tc.cp, tc.off, got, tc.want)
		}
	}
}
