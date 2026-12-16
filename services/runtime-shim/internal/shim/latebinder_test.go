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
	if os.Getenv("SHIM_TEST_APP") == "late-binder" {
		lateBinderApp()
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
// fails, and the shim restarts it once with forwarding off so that it ends up serving $PORT itself.
func TestLateBinderEndsUpServingPortAfterTheRestart(t *testing.T) {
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
	for _, want := range []string{"cannot bind $PORT", "Restarting it once", "EASIER_PORT_FORWARD=0"} {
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
