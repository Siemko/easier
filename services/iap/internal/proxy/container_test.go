package proxy

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	iapcrypto "github.com/Siemko/easier/services/iap/internal/crypto"
	"github.com/Siemko/easier/services/iap/internal/state"
)

func containerServer(t *testing.T, host, containerState string) *Server {
	t.Helper()
	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{
		EnvID: "test",
		Routes: []state.RouteRecord{{
			AppID: "app_c", Slug: "c-app", Hostname: "c-app.localhost", RuntimeTier: "container",
			ActiveReleaseID: "rel_1", DBEngine: "sqlite", State: "active",
			ContainerHost: host, ContainerState: containerState, ServingToken: "tok1",
		}},
		ACLs: []state.ACLRecord{{AppID: "app_c", Visibility: "public"}},
	})
	kr, _ := iapcrypto.NewKeyring("test-key")
	srv := NewServer(Config{EnvID: "test"}, st, kr)
	t.Cleanup(srv.Close)
	return srv
}

func send(srv *Server, method, path string, header http.Header) *httptest.ResponseRecorder {
	var body io.Reader
	if method == http.MethodPost {
		body = strings.NewReader(`{"charge":1}`)
	}
	req := httptest.NewRequest(method, "http://c-app.localhost"+path, body)
	for k, v := range header {
		req.Header[k] = v
	}
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	return rec
}

// rawUpstream counts requests by method. On each connection it answers the first `answer` requests (keep-alive) and
// closes the connection, without answering, right after reading the next one.
type rawUpstream struct {
	ln     net.Listener
	answer int
	mu     sync.Mutex
	seen   map[string]int
}

func startRawUpstream(t *testing.T, answer int) *rawUpstream {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	u := &rawUpstream{ln: ln, answer: answer, seen: map[string]int{}}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go u.serve(conn)
		}
	}()
	return u
}

func (u *rawUpstream) serve(conn net.Conn) {
	defer conn.Close()
	br := bufio.NewReader(conn)
	for i := 0; ; i++ {
		req, err := http.ReadRequest(br)
		if err != nil {
			return
		}
		_, _ = io.Copy(io.Discard, req.Body)
		u.mu.Lock()
		u.seen[req.Method]++
		u.mu.Unlock()
		if i >= u.answer {
			return
		}
		_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
	}
}

func (u *rawUpstream) count(method string) int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.seen[method]
}

// Control: what the pool guards against. A keep-alive transport re-sends a POST carrying Idempotency-Key when the
// reused connection it wrote to closes, so the upstream gets it twice.
func TestGoReplaysIdempotencyKeyPostsOnReusedConnections(t *testing.T) {
	up := startRawUpstream(t, 1)
	tr := newContainerTransport((&net.Dialer{}).DialContext, true)
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr}
	res, err := client.Get("http://" + up.ln.Addr().String() + "/")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, res.Body)
	_ = res.Body.Close()
	req, _ := http.NewRequest(http.MethodPost, "http://"+up.ln.Addr().String()+"/charge", strings.NewReader("{}"))
	req.Header.Set("Idempotency-Key", "k1")
	if res, err := client.Do(req); err == nil {
		_ = res.Body.Close()
	}
	if up.count(http.MethodPost) != 2 {
		t.Fatalf("expected Go to replay the POST (control case), upstream saw %d", up.count(http.MethodPost))
	}
}

func TestPostsAreDeliveredAtMostOnce(t *testing.T) {
	for _, header := range []string{"", "Idempotency-Key", "X-Idempotency-Key"} {
		for _, answer := range []int{0, 1} {
			name := header
			if name == "" {
				name = "plain"
			}
			t.Run(name, func(t *testing.T) {
				up := startRawUpstream(t, answer)
				srv := containerServer(t, up.ln.Addr().String(), "running")
				// Warm the app's keep-alive pool: a POST must never ride on that connection.
				send(srv, http.MethodGet, "/", nil)
				h := http.Header{}
				if header != "" {
					h.Set(header, "key-1")
				}
				rec := send(srv, http.MethodPost, "/charge", h)
				if up.count(http.MethodPost) != 1 {
					t.Fatalf("upstream saw the POST %d times (answer=%d)", up.count(http.MethodPost), answer)
				}
				if answer == 0 && rec.Code != http.StatusBadGateway {
					t.Fatalf("a POST that may have been delivered must get 502, got %d", rec.Code)
				}
			})
		}
	}
}

// fakeSidecar answers each method from a script of (status, marker) pairs, repeating the last one.
type fakeSidecar struct {
	mu      sync.Mutex
	script  map[string][][2]any
	seen    map[string]int
	targets []string
}

func startSidecar(t *testing.T, script map[string][][2]any) (*fakeSidecar, string) {
	sc := &fakeSidecar{script: script, seen: map[string]int{}}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sc.mu.Lock()
		steps := sc.script[r.Method]
		step := steps[min(sc.seen[r.Method], len(steps)-1)]
		sc.seen[r.Method]++
		sc.targets = append(sc.targets, r.Header.Get(containerTargetHeader))
		sc.mu.Unlock()
		if step[1].(bool) {
			w.Header().Set(containerMarkerHeader, "mismatch")
		}
		w.WriteHeader(step[0].(int))
		_, _ = io.WriteString(w, "body")
	}))
	t.Cleanup(ts.Close)
	return sc, strings.TrimPrefix(ts.URL, "http://")
}

func TestRetriesOnlyMarkedRejectionsOfReplayableRequests(t *testing.T) {
	sc, host := startSidecar(t, map[string][][2]any{
		http.MethodGet:     {{503, true}, {200, false}},
		http.MethodOptions: {{421, true}, {204, false}},
		http.MethodPost:    {{503, true}, {200, false}},
		http.MethodPut:     {{502, false}},
	})
	srv := containerServer(t, host, "running")

	if rec := send(srv, http.MethodGet, "/", nil); rec.Code != 200 || sc.seen[http.MethodGet] != 2 {
		t.Fatalf("GET: %d after %d tries", rec.Code, sc.seen[http.MethodGet])
	}
	if rec := send(srv, http.MethodOptions, "/", nil); rec.Code != 204 || sc.seen[http.MethodOptions] != 2 {
		t.Fatalf("OPTIONS: %d after %d tries", rec.Code, sc.seen[http.MethodOptions])
	}
	// A marked rejection of a POST is never retried; the client is told to try again.
	rec := send(srv, http.MethodPost, "/", http.Header{"Idempotency-Key": {"k"}})
	if rec.Code != 503 || rec.Header().Get("Retry-After") != "1" || sc.seen[http.MethodPost] != 1 {
		t.Fatalf("POST: %d Retry-After=%q after %d tries", rec.Code, rec.Header().Get("Retry-After"), sc.seen[http.MethodPost])
	}
	if rec.Header().Get(containerMarkerHeader) != "" {
		t.Fatal("the sidecar marker leaked to the client")
	}
	// An error after forwarding (no marker) is passed through, never retried.
	if rec := send(srv, http.MethodPut, "/", nil); rec.Code != 502 || sc.seen[http.MethodPut] != 1 {
		t.Fatalf("PUT: %d after %d tries", rec.Code, sc.seen[http.MethodPut])
	}
	for _, target := range sc.targets {
		if target != "app_c.tok1" {
			t.Fatalf("X-Easier-Target = %q", target)
		}
	}
}

func TestRetriesAtMostOnce(t *testing.T) {
	sc, host := startSidecar(t, map[string][][2]any{http.MethodGet: {{503, true}}})
	srv := containerServer(t, host, "running")
	rec := send(srv, http.MethodGet, "/", nil)
	if rec.Code != 503 || rec.Header().Get("Retry-After") != "1" || sc.seen[http.MethodGet] != 2 {
		t.Fatalf("%d Retry-After=%q after %d tries", rec.Code, rec.Header().Get("Retry-After"), sc.seen[http.MethodGet])
	}
}

func TestClientCannotChooseTheTarget(t *testing.T) {
	sc, host := startSidecar(t, map[string][][2]any{http.MethodGet: {{200, false}}})
	srv := containerServer(t, host, "running")
	send(srv, http.MethodGet, "/", http.Header{"X-Easier-Target": {"app_other.tok9"}})
	if len(sc.targets) != 1 || sc.targets[0] != "app_c.tok1" {
		t.Fatalf("targets %v", sc.targets)
	}
	if rec := send(srv, http.MethodTrace, "/", nil); rec.Code != http.StatusMethodNotAllowed || len(sc.targets) != 1 {
		t.Fatalf("TRACE: %d", rec.Code)
	}
}

func TestDialFailureShowsTheRestartingPage(t *testing.T) {
	// Nothing listens on port 1 (a port freed by the test itself could be taken by a parallel test).
	srv := containerServer(t, "127.0.0.1:1", "running")
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		rec := send(srv, method, "/", nil)
		if rec.Code != 503 || rec.Header().Get("Retry-After") != "5" || !strings.Contains(rec.Body.String(), "restarting") {
			t.Fatalf("%s: %d Retry-After=%q %q", method, rec.Code, rec.Header().Get("Retry-After"), rec.Body.String())
		}
	}
}

func TestPagesForUpdatingRestartingAndFailedApps(t *testing.T) {
	for _, tc := range []struct {
		state, retryAfter, text string
	}{
		{"updating", "30", "Updating c-app"},
		{"restarting", "5", "c-app is restarting"},
		{"failed", "", "c-app is unavailable"},
	} {
		sc, host := startSidecar(t, map[string][][2]any{http.MethodGet: {{200, false}}})
		rec := send(containerServer(t, host, tc.state), http.MethodGet, "/", nil)
		if rec.Code != 503 || rec.Header().Get("Retry-After") != tc.retryAfter || !strings.Contains(rec.Body.String(), tc.text) {
			t.Fatalf("%s: %d Retry-After=%q %q", tc.state, rec.Code, rec.Header().Get("Retry-After"), rec.Body.String())
		}
		if tc.retryAfter != "" && !strings.Contains(rec.Body.String(), `http-equiv="refresh" content="`+tc.retryAfter+`"`) {
			t.Fatalf("%s: the page doesn't refresh itself", tc.state)
		}
		if sc.seen[http.MethodGet] != 0 {
			t.Fatalf("%s: the app was called", tc.state)
		}
	}
}

// End to end through the container proxy: naming the identity headers in Connection doesn't remove them before the
// app sees the request.
func TestConnectionHeaderCannotStripIdentityHeaders(t *testing.T) {
	seen := make(chan http.Header, 1)
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Header.Clone()
		w.WriteHeader(http.StatusOK)
	}))
	defer app.Close()
	srv := containerServer(t, strings.TrimPrefix(app.URL, "http://"), "running")

	rec := send(srv, http.MethodGet, "/answers.csv", http.Header{
		"Connection": {"X-Easier-App-Id, X-Easier-User-Role, X_Easier_Assertion"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	got := <-seen
	if got.Get("X-Easier-App-Id") != "app_c" || got.Get("X-Easier-User-Role") != "public" {
		t.Fatalf("identity headers stripped: app=%q role=%q", got.Get("X-Easier-App-Id"), got.Get("X-Easier-User-Role"))
	}
}
