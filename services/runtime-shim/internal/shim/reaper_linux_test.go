//go:build linux

package shim

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/Siemko/easier/services/runtime-shim/internal/fakeclock"
	"github.com/Siemko/easier/services/runtime-shim/internal/writerlock"
)

// These tests make the test process what the shim is as PID 1: a subreaper, which the app's orphans are reparented
// to (asSubreaper), and run the shim with lockHooks.asInit, which turns the orphan reaper on.

func initHooks() lockHooks {
	return lockHooks{clock: writerlock.RealClock{}, asInit: true}
}

// zombieChildren counts the zombie children of the test process.
func zombieChildren(t *testing.T) int {
	t.Helper()
	entries, err := os.ReadDir("/proc")
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, e := range entries {
		if _, err := strconv.Atoi(e.Name()); err != nil {
			continue
		}
		b, err := os.ReadFile(filepath.Join("/proc", e.Name(), "stat"))
		if err != nil {
			continue
		}
		s := string(b)
		f := strings.Fields(s[strings.LastIndexByte(s, ')')+1:])
		if len(f) >= 2 && f[0] == "Z" && f[1] == strconv.Itoa(os.Getpid()) {
			n++
		}
	}
	return n
}

func runInit(t *testing.T, hooks lockHooks, script string, signals <-chan os.Signal) (int, string, string) {
	t.Helper()
	var stdout, stderr syncBuffer
	if signals == nil {
		signals = make(chan os.Signal)
	}
	code := runApp([]string{"sh", "-c", script}, env(), strings.NewReader(""), &stdout, &stderr, signals, hooks)
	return code, stdout.String(), stderr.String()
}

// An app that starts a background process every few milliseconds (`sh -c 'sleep &'`: the sleep is orphaned the moment
// the inner shell exits) leaves no zombies behind while it runs: the issue's reproduction, where 39 were counted in 8 s.
// Without the reaper they pile up (the control), which also proves the test would notice.
func TestOrphansOfARunningAppAreReaped(t *testing.T) {
	spawner := `i=0; while [ $i -lt 40 ]; do sh -c 'sleep 0.05 &'; sleep 0.02; i=$((i+1)); done; echo spawned; sleep 2`
	for _, tc := range []struct {
		name   string
		asInit bool
	}{{"control-without-reaper", false}, {"reaper", true}} {
		t.Run(tc.name, func(t *testing.T) {
			asSubreaper(t)
			defer reapAll()
			var stdout, stderr syncBuffer
			hooks := initHooks()
			hooks.asInit = tc.asInit
			result := make(chan int, 1)
			go func() {
				result <- runApp([]string{"sh", "-c", spawner}, env(), strings.NewReader(""), &stdout, &stderr, make(chan os.Signal), hooks)
			}()
			fakeclock.WaitFor(t, func() bool { return strings.Contains(stdout.String(), "spawned") })
			time.Sleep(300 * time.Millisecond) // the last sleeps end
			if tc.asInit {
				deadline := time.Now().Add(2 * time.Second)
				for zombieChildren(t) != 0 {
					if time.Now().After(deadline) {
						t.Fatalf("%d zombies while the app still runs", zombieChildren(t))
					}
					time.Sleep(20 * time.Millisecond)
				}
			} else if n := zombieChildren(t); n == 0 {
				t.Fatal("no zombies without the reaper: the test proves nothing")
			}
			select {
			case code := <-result:
				if code != 0 {
					t.Fatalf("exit code = %d, stderr %q", code, stderr.String())
				}
			case <-time.After(10 * time.Second):
				t.Fatal("the app did not end")
			}
		})
	}
}

// The reaper never takes the app's own status: whatever the app exits with, while it orphans processes at the same
// moment it dies, the shim reports it exactly (the code, or 128+signal).
func TestReaperKeepsTheAppsExitStatus(t *testing.T) {
	asSubreaper(t)
	defer reapAll()
	orphan := `sh -c 'sleep 0.01 &'; `
	for _, tc := range []struct {
		name, script string
		want         int
	}{
		{"zero", orphan + `exit 0`, 0},
		{"three", orphan + `exit 3`, 3},
		{"sigterm", orphan + `kill -TERM $$`, 128 + int(syscall.SIGTERM)},
		{"sigkill", orphan + `kill -KILL $$`, 128 + int(syscall.SIGKILL)},
		{"no-wait-orphan", `sh -c 'sleep 0.01 & sleep 0.01 &'; exit 5`, 5},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Many short runs: a reaper that raced exec.Cmd.Wait would lose the status in some of them.
			for i := 0; i < 40; i++ {
				code, _, errOut := runInit(t, initHooks(), tc.script, nil)
				if code != tc.want {
					t.Fatalf("run %d: exit code = %d, want %d; stderr %q", i, code, tc.want, errOut)
				}
			}
		})
	}
}

// A signal the shim receives reaches the app as before, and its death by it is reported as 128+signal.
func TestSignalRelayStillWorksWithTheReaper(t *testing.T) {
	asSubreaper(t)
	defer reapAll()
	signals := make(chan os.Signal, 1)
	var stdout, stderr syncBuffer
	result := make(chan int, 1)
	go func() {
		result <- runApp([]string{"sh", "-c", `echo up; exec sleep 30`}, env(), strings.NewReader(""), &stdout, &stderr, signals, initHooks())
	}()
	fakeclock.WaitFor(t, func() bool { return strings.Contains(stdout.String(), "up") })
	signals <- syscall.SIGTERM
	select {
	case code := <-result:
		if code != 128+int(syscall.SIGTERM) {
			t.Fatalf("exit code = %d", code)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the app did not end after SIGTERM")
	}
}

// A grandchild that keeps the output pipes open after the app exited can't hold the shim longer than WaitDelay (5 s),
// with the reaper as without it: the app's own status (0) is the exit code.
func TestAGrandchildHoldingTheOutputOpenDelaysTheExitByNoMoreThanWaitDelay(t *testing.T) {
	asSubreaper(t)
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "holder.pid")
	t.Cleanup(func() {
		if data, err := os.ReadFile(pidFile); err == nil {
			if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}
		time.Sleep(50 * time.Millisecond)
		reapAll()
	})
	began := time.Now()
	code, out, errOut := runInit(t, initHooks(), `echo bye; sleep 60 & echo $! > `+pidFile+`; exit 0`, nil)
	took := time.Since(began)
	if code != 0 || out != "bye\n" {
		t.Fatalf("code=%d stdout=%q stderr=%q", code, out, errOut)
	}
	if took < 4*time.Second || took > 8*time.Second {
		t.Fatalf("took %v, want about the 5 s WaitDelay", took)
	}
}

// The reaper's loop ends with the run: nothing is left behind.
func TestReaperLeavesNoGoroutines(t *testing.T) {
	startReaper().close() // the first Notify starts the runtime's signal goroutine for good
	before := runtime.NumGoroutine()
	for i := 0; i < 20; i++ {
		startReaper().close()
	}
	deadline := time.Now().Add(2 * time.Second)
	for runtime.NumGoroutine() > before {
		if time.Now().After(deadline) {
			t.Fatalf("goroutines: %d before, %d after", before, runtime.NumGoroutine())
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// A run that ends (and returns) leaves the reaper stopped too, including when the app could not be started.
func TestRunAppEndsTheReaperLoop(t *testing.T) {
	var stdout, stderr syncBuffer
	runApp([]string{"sh", "-c", "exit 0"}, env(), strings.NewReader(""), &stdout, &stderr, make(chan os.Signal), initHooks())
	before := runtime.NumGoroutine()
	for i := 0; i < 10; i++ {
		runApp([]string{"/nonexistent-" + fmt.Sprint(i)}, env(), strings.NewReader(""), &stdout, &stderr, make(chan os.Signal), initHooks())
		runApp([]string{"sh", "-c", "exit 0"}, env(), strings.NewReader(""), &stdout, &stderr, make(chan os.Signal), initHooks())
	}
	deadline := time.Now().Add(2 * time.Second)
	for runtime.NumGoroutine() > before {
		if time.Now().After(deadline) {
			t.Fatalf("goroutines: %d before, %d after", before, runtime.NumGoroutine())
		}
		time.Sleep(10 * time.Millisecond)
	}
}
