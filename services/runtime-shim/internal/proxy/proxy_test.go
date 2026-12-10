package proxy

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	appID = "app_7f3a"
	token = "tok123"
)

// startProxy runs the sidecar (with timeouts scaled down to 100ms) in front of app.
func startProxy(t *testing.T, app http.Handler) (string, *atomic.Int32) {
	t.Helper()
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		app.ServeHTTP(w, r)
	}))
	t.Cleanup(upstream.Close)
	return startProxyTo(t, strings.TrimPrefix(upstream.URL, "http://")), &hits
}

func startProxyTo(t *testing.T, upstream string) string {
	t.Helper()
	srv := NewServer("", Config{AppID: appID, Token: token, Upstream: upstream, DialTimeout: time.Second, ResponseHeaderTimeout: 100 * time.Millisecond})
	srv.ReadHeaderTimeout = 100 * time.Millisecond
	srv.IdleTimeout = 100 * time.Millisecond
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return "http://" + ln.Addr().String()
}

func get(t *testing.T, url string, target ...string) *http.Response {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, url, nil)
	for _, v := range target {
		req.Header.Add(TargetHeader, v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = res.Body.Close() })
	return res
}

func TestRejectsOtherAppsAndMalformedTargetsWithTheMarker(t *testing.T) {
	url, hits := startProxy(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	for _, target := range [][]string{{"app_other." + token}, {}, {"garbage"}, {"." + token}, {appID + "."}, {appID + "." + token, appID + "." + token}} {
		res := get(t, url+"/x", target...)
		if res.StatusCode != http.StatusMisdirectedRequest || res.Header.Get(MarkerHeader) != MarkerValue {
			t.Fatalf("target %q: %d marker=%q", target, res.StatusCode, res.Header.Get(MarkerHeader))
		}
	}
	if hits.Load() != 0 {
		t.Fatalf("the app saw %d rejected requests", hits.Load())
	}
}

func TestStaleTokenGets503WithTheMarker(t *testing.T) {
	url, hits := startProxy(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	res := get(t, url+"/x", appID+".oldtoken")
	if res.StatusCode != http.StatusServiceUnavailable || res.Header.Get(MarkerHeader) != MarkerValue || res.Header.Get("Retry-After") != "1" {
		t.Fatalf("%d %v", res.StatusCode, res.Header)
	}
	if hits.Load() != 0 {
		t.Fatal("the app saw a stale-token request")
	}
}

func TestForwardsWithoutTheTargetHeaderAndStripsAForgedMarker(t *testing.T) {
	var seen http.Header
	var host string
	url, _ := startProxy(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen, host = r.Header.Clone(), r.Host
		w.Header().Set(MarkerHeader, MarkerValue)
		w.Header().Set("X-App", "1")
		w.WriteHeader(http.StatusTeapot)
	}))
	req, _ := http.NewRequest(http.MethodGet, url+"/hello", nil)
	req.Host = "demo.apps.example"
	req.Header.Set(TargetHeader, appID+"."+token)
	req.Header.Set("X-Forwarded-For", "203.0.113.9")
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("X-Easier-User", "u_1")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusTeapot || res.Header.Get("X-App") != "1" {
		t.Fatalf("%d %v", res.StatusCode, res.Header)
	}
	if res.Header.Get(MarkerHeader) != "" {
		t.Fatal("the app forged the sidecar marker")
	}
	if seen.Get(TargetHeader) != "" || host != "demo.apps.example" || seen.Get("X-Easier-User") != "u_1" ||
		seen.Get("X-Forwarded-For") != "203.0.113.9" || seen.Get("X-Forwarded-Proto") != "https" {
		t.Fatalf("app saw host %q headers %v", host, seen)
	}
}

// Errors after forwarding may follow a request the app received: no marker, so the IAP never replays it.
func TestErrorsAfterForwardingCarryNoMarker(t *testing.T) {
	t.Run("refused", func(t *testing.T) {
		// Nothing listens on port 1 (a port freed by the test itself could be taken by a parallel test).
		res := get(t, startProxyTo(t, "127.0.0.1:1")+"/", appID+"."+token)
		if res.StatusCode != http.StatusBadGateway || res.Header.Get(MarkerHeader) != "" {
			t.Fatalf("%d marker=%q", res.StatusCode, res.Header.Get(MarkerHeader))
		}
	})
	t.Run("reset after reading the request", func(t *testing.T) {
		url, hits := startProxy(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, _, _ := w.(http.Hijacker).Hijack()
			_ = conn.(*net.TCPConn).SetLinger(0)
			_ = conn.Close()
		}))
		res := get(t, url+"/", appID+"."+token)
		if res.StatusCode != http.StatusBadGateway || res.Header.Get(MarkerHeader) != "" || hits.Load() != 1 {
			t.Fatalf("%d marker=%q hits=%d", res.StatusCode, res.Header.Get(MarkerHeader), hits.Load())
		}
	})
	t.Run("timeout", func(t *testing.T) {
		release := make(chan struct{})
		defer close(release)
		url, _ := startProxy(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-release }))
		res := get(t, url+"/", appID+"."+token)
		if res.StatusCode != http.StatusGatewayTimeout || res.Header.Get(MarkerHeader) != "" {
			t.Fatalf("%d marker=%q", res.StatusCode, res.Header.Get(MarkerHeader))
		}
	})
}

func TestHealthOnlyFromLoopback(t *testing.T) {
	h := Handler(Config{AppID: appID, Token: token, Upstream: "127.0.0.1:1"})
	for remote, want := range map[string]int{"127.0.0.1:5000": 200, "[::1]:5000": 200, "10.42.1.7:5000": http.StatusMisdirectedRequest} {
		req := httptest.NewRequest(http.MethodGet, HealthPath, nil)
		req.RemoteAddr = remote
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Fatalf("%s: %d", remote, rec.Code)
		}
	}
}

// Each event arrives as it is written, and a stream stays open far longer than every timeout of the sidecar (all
// scaled to 100ms here; production's are seconds to minutes, so a 2-minute stream is the same case).
func TestStreamsServerSentEventsWithoutIdleTimeout(t *testing.T) {
	next := make(chan struct{})
	url, _ := startProxy(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		for i := 1; i <= 3; i++ {
			fmt.Fprintf(w, "data: %d\n\n", i)
			w.(http.Flusher).Flush()
			<-next
		}
	}))
	res := get(t, url+"/events", appID+"."+token)
	reader := bufio.NewReader(res.Body)
	for i := 1; i <= 3; i++ {
		line := readLine(t, reader)
		if line != fmt.Sprintf("data: %d\n", i) {
			t.Fatalf("event %d: %q", i, line)
		}
		readLine(t, reader)
		time.Sleep(400 * time.Millisecond)
		next <- struct{}{}
	}
}

func readLine(t *testing.T, r *bufio.Reader) string {
	t.Helper()
	got := make(chan string, 1)
	go func() {
		line, _ := r.ReadString('\n')
		got <- line
	}()
	select {
	case line := <-got:
		return line
	case <-time.After(3 * time.Second):
		t.Fatal("the stream stalled: event not flushed")
		return ""
	}
}

func TestPassesWebSocketUpgradesThroughWithoutIdleTimeout(t *testing.T) {
	url, _ := startProxy(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Upgrade") != "websocket" || r.Header.Get(TargetHeader) != "" {
			http.Error(w, "bad upgrade", 400)
			return
		}
		conn, rw, _ := w.(http.Hijacker).Hijack()
		defer conn.Close()
		_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" + MarkerHeader + ": forged\r\n\r\n")
		_ = rw.Flush()
		_, _ = io.Copy(conn, rw)
	}))
	conn, err := net.Dial("tcp", strings.TrimPrefix(url, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	fmt.Fprintf(conn, "GET /ws HTTP/1.1\r\nHost: demo\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n%s: %s.%s\r\n\r\n", TargetHeader, appID, token)
	reader := bufio.NewReader(conn)
	res, err := http.ReadResponse(reader, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != http.StatusSwitchingProtocols || res.Header.Get(MarkerHeader) != "" {
		t.Fatalf("%d %v", res.StatusCode, res.Header)
	}
	for _, msg := range []string{"ping-1\n", "ping-2\n", "ping-3\n"} {
		time.Sleep(400 * time.Millisecond)
		if _, err := io.WriteString(conn, msg); err != nil {
			t.Fatal(err)
		}
		if got := readLine(t, reader); got != msg {
			t.Fatalf("echo %q, want %q", got, msg)
		}
	}
}

// rawApp counts requests by method. On each connection it answers the first one (keep-alive), then reads the next and
// drops the connection without answering: an idle connection the app closed just as it was reused.
type rawApp struct {
	addr string
	mu   sync.Mutex
	seen map[string]int
}

func startRawApp(t *testing.T) *rawApp {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	a := &rawApp{addr: ln.Addr().String(), seen: map[string]int{}}
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				br := bufio.NewReader(conn)
				for i := 0; ; i++ {
					req, err := http.ReadRequest(br)
					if err != nil {
						return
					}
					_, _ = io.Copy(io.Discard, req.Body)
					a.mu.Lock()
					a.seen[req.Method]++
					a.mu.Unlock()
					if i > 0 {
						return
					}
					_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
				}
			}()
		}
	}()
	return a
}

func (a *rawApp) count(method string) int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.seen[method]
}

// Control: through the reused connections alone, Go re-sends an empty-body POST carrying Idempotency-Key.
func TestReusedConnectionsWouldReplayAMutation(t *testing.T) {
	app := startRawApp(t)
	tr := newAppTransport(Config{DialTimeout: time.Second, ResponseHeaderTimeout: time.Second}).reuse
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr}
	res, err := client.Get("http://" + app.addr + "/")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, res.Body)
	_ = res.Body.Close()
	req, _ := http.NewRequest(http.MethodPost, "http://"+app.addr+"/charge", nil)
	req.Header.Set("Idempotency-Key", "k1")
	if res, err := client.Do(req); err == nil {
		_ = res.Body.Close()
	}
	if app.count(http.MethodPost) != 2 {
		t.Fatalf("control case: expected Go to replay the POST, the app saw %d", app.count(http.MethodPost))
	}
}

// The sidecar delivers a mutation at most once, whatever its headers and body, across a dropped idle connection.
func TestMutationsReachTheAppAtMostOnce(t *testing.T) {
	for _, header := range []string{"", "Idempotency-Key", "X-Idempotency-Key"} {
		for _, body := range []string{"", `{"amount":1}`} {
			t.Run(fmt.Sprintf("%q/body=%d", header, len(body)), func(t *testing.T) {
				app := startRawApp(t)
				url := startProxyTo(t, app.addr)
				get(t, url+"/", appID+"."+token) // leaves an idle connection to the app in the pool
				req, _ := http.NewRequest(http.MethodPost, url+"/charge", strings.NewReader(body))
				if body == "" {
					req.Body = http.NoBody
				}
				req.Header.Set(TargetHeader, appID+"."+token)
				if header != "" {
					req.Header.Set(header, "key-1")
				}
				if res, err := http.DefaultClient.Do(req); err == nil {
					_ = res.Body.Close()
				}
				if n := app.count(http.MethodPost); n != 1 {
					t.Fatalf("the app saw the POST %d times", n)
				}
			})
		}
	}
}
