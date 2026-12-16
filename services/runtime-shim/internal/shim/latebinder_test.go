package shim

import (
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/Siemko/easier/services/runtime-shim/internal/portfwd"
	"github.com/Siemko/easier/services/runtime-shim/internal/writerlock"
)

// TestMain lets the test binary act as the app of the late-binder test below.
func TestMain(m *testing.M) {
	switch os.Getenv("SHIM_TEST_APP") {
	case "late-binder":
		lateBinderApp()
		return
	case "hard-coded":
		hardCodedApp()
		return
	}
	os.Exit(m.Run())
}

// lateBinderApp opens a helper port, and only after SHIM_TEST_LATE_MS binds $PORT; failing to is fatal (a Node app
// crashes the same way on EADDRINUSE).
func lateBinderApp() {
	serve := func(ln net.Listener, reply string) {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				buf := make([]byte, 16)
				_, _ = c.Read(buf)
				_, _ = io.WriteString(c, reply)
			}()
		}
	}
	helper, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fmt.Fprintln(os.Stderr, "helper:", err)
		os.Exit(1)
	}
	go serve(helper, "helper")
	var late int
	fmt.Sscanf(os.Getenv("SHIM_TEST_LATE_MS"), "%d", &late)
	time.Sleep(time.Duration(late) * time.Millisecond)
	ln, err := net.Listen("tcp", ":"+os.Getenv("PORT"))
	if err != nil {
		fmt.Fprintln(os.Stderr, "app: cannot bind $PORT:", err)
		os.Exit(1)
	}
	fmt.Println("app: listening on $PORT")
	serve(ln, "app-on-port")
}

// hardCodedApp listens on SHIM_TEST_FIXED whatever $PORT is (an Express app.listen(3000)). When SHIM_TEST_STATE does not
// exist yet it is the first run: it creates it and, after SHIM_TEST_LIVE_MS, dies with SHIM_TEST_DIE (a line for stderr)
// and exit code SHIM_TEST_CODE. Every later run serves for good.
func hardCodedApp() {
	ln, err := net.Listen("tcp", "127.0.0.1:"+os.Getenv("SHIM_TEST_FIXED"))
	if err != nil {
		fmt.Fprintln(os.Stderr, "hard-coded app:", err)
		os.Exit(1)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				buf := make([]byte, 16)
				_, _ = c.Read(buf)
				_, _ = io.WriteString(c, "hard-coded")
			}()
		}
	}()
	state := os.Getenv("SHIM_TEST_STATE")
	if _, err := os.Stat(state); err != nil {
		_ = os.WriteFile(state, []byte("1"), 0o644)
		var live, code int
		fmt.Sscanf(os.Getenv("SHIM_TEST_LIVE_MS"), "%d", &live)
		fmt.Sscanf(os.Getenv("SHIM_TEST_CODE"), "%d", &code)
		time.Sleep(time.Duration(live) * time.Millisecond)
		fmt.Fprintln(os.Stderr, os.Getenv("SHIM_TEST_DIE"))
		os.Exit(code)
	}
	select {}
}

func ask(addr string) string {
	c, err := net.DialTimeout("tcp", addr, 200*time.Millisecond)
	if err != nil {
		return ""
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(time.Second))
	_, _ = c.Write([]byte("hi"))
	b, _ := io.ReadAll(c)
	return string(b)
}

// An app that opens a helper port, then binds $PORT after the shim has begun forwarding $PORT to the helper: its bind
// fails ("address already in use"), and the shim restarts it once, with the forwarder waiting longer, so that it ends up
// serving $PORT itself.
func TestLateBinderEndsUpServingPortAfterTheRestart(t *testing.T) {
	t.Run("plain", func(t *testing.T) { testLateBinderRestart(t, false) })
	t.Run("as-pid-1", func(t *testing.T) { testLateBinderRestart(t, true) })
}

func testLateBinderRestart(t *testing.T, asInit bool) {
	if !portfwd.ProcAvailable("/proc") {
		t.Skip("needs Linux /proc")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	addr := fmt.Sprintf("127.0.0.1:%d", port)

	var stdout, stderr syncBuffer
	signals := make(chan os.Signal, 1)
	result := make(chan int, 1)
	hooks := lockHooks{
		clock: writerlock.RealClock{},
		tune: func(c *portfwd.Config) {
			c.Interval, c.Settle, c.Window = 20*time.Millisecond, 150*time.Millisecond, 5*time.Second
		},
		restartMargin: 100 * time.Millisecond,
		asInit:        asInit,
	}
	environ := env("PORT="+fmt.Sprint(port), "SHIM_TEST_APP=late-binder", "SHIM_TEST_LATE_MS=1000")
	go func() {
		result <- runApp([]string{exe}, environ, strings.NewReader(""), &stdout, &stderr, signals, hooks)
	}()

	// While the first run is up, $PORT is forwarded to the helper port ...
	deadline := time.Now().Add(10 * time.Second)
	for ask(addr) != "helper" {
		if time.Now().After(deadline) {
			t.Fatalf("never forwarded; stderr %q", stderr.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
	// ... and after the bind failure and the restart the app itself serves it.
	for ask(addr) != "app-on-port" {
		if time.Now().After(deadline) {
			t.Fatalf("the app never served $PORT; stdout %q stderr %q", stdout.String(), stderr.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
	out := stderr.String()
	for _, want := range []string{"cannot bind $PORT", "Starting it once more", "address already in use", "EASIER_PORT_FORWARD=0"} {
		if !strings.Contains(out, want) {
			t.Errorf("stderr lacks %q: %q", want, out)
		}
	}
	signals <- syscall.SIGTERM
	select {
	case code := <-result:
		if code != 128+int(syscall.SIGTERM) {
			t.Fatalf("exit code = %d", code)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("shim did not end after SIGTERM")
	}
}

type hardCoded struct {
	port, fixed int
	state       string
	environ     []string
}

func newHardCoded(t *testing.T, live int, die string, code int) hardCoded {
	t.Helper()
	free := func() int {
		ln, _ := net.Listen("tcp", "127.0.0.1:0")
		defer ln.Close()
		return ln.Addr().(*net.TCPAddr).Port
	}
	h := hardCoded{port: free(), fixed: free(), state: t.TempDir() + "/state"}
	h.environ = env("PORT="+fmt.Sprint(h.port), "SHIM_TEST_APP=hard-coded", "SHIM_TEST_FIXED="+fmt.Sprint(h.fixed),
		"SHIM_TEST_STATE="+h.state, "SHIM_TEST_LIVE_MS="+fmt.Sprint(live), "SHIM_TEST_DIE="+die, "SHIM_TEST_CODE="+fmt.Sprint(code))
	return h
}

func hardCodedHooks() lockHooks {
	return lockHooks{
		clock: writerlock.RealClock{},
		tune: func(c *portfwd.Config) {
			c.Interval, c.Settle, c.Window = 20*time.Millisecond, 150*time.Millisecond, 5*time.Second
		},
		restartMargin: 100 * time.Millisecond,
	}
}

// A hard-coded app (app.listen(3000)) that crashes with an error of its own after it was forwarded is not restarted:
// the shim exits with its code, as it would without the forwarder.
func TestAHardCodedAppThatCrashesWithAnUnrelatedErrorIsNotRestarted(t *testing.T) {
	if !portfwd.ProcAvailable("/proc") {
		t.Skip("needs Linux /proc")
	}
	exe, _ := os.Executable()
	h := newHardCoded(t, 800, "TypeError: Cannot read properties of undefined (reading 'x')", 7)
	var stdout, stderr syncBuffer
	code := runApp([]string{exe}, h.environ, strings.NewReader(""), &stdout, &stderr, make(chan os.Signal), hardCodedHooks())
	if code != 7 {
		t.Fatalf("exit code = %d, want the app's 7; stderr %q", code, stderr.String())
	}
	out := stderr.String()
	if !strings.Contains(out, "forwarding 0.0.0.0:") {
		t.Fatalf("the app was never forwarded (the test is moot): %q", out)
	}
	if strings.Contains(out, "once more") || strings.Count(out, "forwarding 0.0.0.0:") != 1 {
		t.Fatalf("the shim restarted the app: %q", out)
	}
}

// A hard-coded app that dies once with "address already in use" is restarted once, and is then still forwarded to (after
// the longer settle): the restart doesn't leave it unreachable.
func TestAHardCodedAppThatHitsAddressInUseOnceIsRestartedAndStillForwarded(t *testing.T) {
	if !portfwd.ProcAvailable("/proc") {
		t.Skip("needs Linux /proc")
	}
	exe, _ := os.Executable()
	h := newHardCoded(t, 600, "Error: listen EADDRINUSE: address already in use 127.0.0.1:1", 1)
	var stdout, stderr syncBuffer
	signals := make(chan os.Signal, 1)
	result := make(chan int, 1)
	go func() {
		result <- runApp([]string{exe}, h.environ, strings.NewReader(""), &stdout, &stderr, signals, hardCodedHooks())
	}()
	addr := fmt.Sprintf("127.0.0.1:%d", h.port)
	deadline := time.Now().Add(15 * time.Second)
	for {
		// The second forwarding line is logged once the longer settle is over and the shim took $PORT again.
		if ask(addr) == "hard-coded" && strings.Count(stderr.String(), "forwarding 0.0.0.0:") == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the restarted app was never forwarded to; stderr %q", stderr.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !strings.Contains(stderr.String(), "Starting it once more") {
		t.Fatalf("stderr = %q", stderr.String())
	}
	signals <- syscall.SIGTERM
	select {
	case <-result:
	case <-time.After(10 * time.Second):
		t.Fatal("shim did not end after SIGTERM")
	}
}
