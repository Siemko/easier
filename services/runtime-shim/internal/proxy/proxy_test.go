package proxy

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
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
