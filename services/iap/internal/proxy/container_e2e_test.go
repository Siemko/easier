package proxy

import (
	"bufio"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

var (
	shimOnce sync.Once
	shimBin  string
	shimErr  error
)

// runtimeShim builds services/runtime-shim once per test run.
func runtimeShim(t *testing.T) string {
	t.Helper()
	shimOnce.Do(func() {
		dir, err := os.MkdirTemp("", "easier-shim-")
		if err != nil {
			shimErr = err
			return
		}
		shimBin = filepath.Join(dir, "runtime-shim")
		cmd := exec.Command("go", "build", "-o", shimBin, "./cmd/runtime-shim")
		cmd.Dir = filepath.Join("..", "..", "..", "runtime-shim")
		if out, err := cmd.CombinedOutput(); err != nil {
			shimErr = fmt.Errorf("building runtime-shim: %v\n%s", err, out)
		}
	})
	if shimErr != nil {
		t.Fatal(shimErr)
	}
	return shimBin
}

var listening = regexp.MustCompile(`listening on \S*:(\d+) `)

// startShimProxy runs `runtime-shim proxy` for app_c (token tok1) in front of upstream; returns its host:port.
func startShimProxy(t *testing.T, upstream string) string {
	t.Helper()
	cmd := exec.Command(runtimeShim(t), "proxy")
	cmd.Env = append(os.Environ(),
		"EASIER_APP_ID=app_c", "EASIER_SERVING_TOKEN=tok1", "EASIER_PROXY_UPSTREAM="+upstream, "EASIER_PROXY_PORT=0")
	stderr, _ := cmd.StderrPipe()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	port := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stderr)
		for sc.Scan() {
			if m := listening.FindStringSubmatch(sc.Text()); m != nil {
				port <- m[1]
			}
		}
	}()
	select {
	case p := <-port:
		return "127.0.0.1:" + p
	case <-time.After(10 * time.Second):
		t.Fatal("runtime-shim proxy didn't start")
		return ""
	}
}

// IAP → sidecar → app: a POST reaches the app at most once, whatever its headers and body, when the app drops the idle
// connection the sidecar would have reused (and the IAP's pool to the sidecar is warm too).
func TestPostsReachTheAppAtMostOnceThroughTheSidecar(t *testing.T) {
	for _, header := range []string{"", "Idempotency-Key", "X-Idempotency-Key"} {
		for _, body := range []string{"", `{"amount":1}`} {
			t.Run(fmt.Sprintf("%q/body=%d", header, len(body)), func(t *testing.T) {
				app := startRawUpstream(t, 1)
				srv := containerServer(t, startShimProxy(t, app.ln.Addr().String()), "running")
				if rec := send(srv, http.MethodGet, "/", nil); rec.Code != 200 {
					t.Fatalf("warm-up GET: %d %s", rec.Code, rec.Body.String())
				}
				req := httptest.NewRequest(http.MethodPost, "http://c-app.localhost/charge", strings.NewReader(body))
				if header != "" {
					req.Header.Set(header, "key-1")
				}
				srv.ServeHTTP(httptest.NewRecorder(), req)
				if n := app.count(http.MethodPost); n != 1 {
					t.Fatalf("the app saw the POST %d times", n)
				}
			})
		}
	}
}
