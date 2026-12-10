package writerlock

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/Siemko/easier/services/runtime-shim/internal/fakeclock"
)

func cfg(stall time.Duration) Config {
	return Config{Path: "/unused", Timeout: time.Second, Stall: stall, Heartbeat: 10 * time.Second, Task: "t"}
}

type fatalRecorder struct {
	mu   sync.Mutex
	errs []error
}

func (r *fatalRecorder) record(err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.errs = append(r.errs, err)
}

func (r *fatalRecorder) get() []error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]error(nil), r.errs...)
}

func TestWatchdogQuietWhileHeartbeatsComplete(t *testing.T) {
	clock := fakeclock.New()
	var rec fatalRecorder
	var beats int
	var mu sync.Mutex
	stop := Watch(cfg(30*time.Second), clock, func(time.Time) error {
		mu.Lock()
		beats++
		mu.Unlock()
		return nil
	}, rec.record)
	defer stop()
	for i := 0; i < 120; i++ {
		clock.WaitForTimers(t, 2)
		clock.Advance(time.Second)
	}
	clock.WaitForTimers(t, 2)
	mu.Lock()
	defer mu.Unlock()
	if beats != 12 || len(rec.get()) != 0 {
		t.Fatalf("beats=%d fatal=%v", beats, rec.get())
	}
}

// The heartbeat blocks (a hung fsync on a `hard` NFS mount); the independent watchdog still fires once the threshold
// passes, and not before.
func TestWatchdogFiresWhenTheHeartbeatBlocks(t *testing.T) {
	for _, stall := range []time.Duration{30 * time.Second, 45 * time.Second} {
		t.Run(stall.String(), func(t *testing.T) {
			clock := fakeclock.New()
			var rec fatalRecorder
			unblock := make(chan struct{})
			defer close(unblock)
			stop := Watch(cfg(stall), clock, func(time.Time) error {
				<-unblock
				return nil
			}, rec.record)
			defer stop()

			elapsed := time.Duration(0)
			for ; elapsed < 10*time.Second; elapsed += time.Second {
				clock.WaitForTimers(t, 2)
				clock.Advance(time.Second)
			}
			// The heartbeat goroutine is now stuck in beat; only the watchdog's timer is left.
			for len(rec.get()) == 0 {
				clock.WaitForTimers(t, 1)
				if elapsed > stall {
					t.Fatalf("no kill %s after the last heartbeat (threshold %s)", elapsed, stall)
				}
				clock.Advance(time.Second)
				elapsed += time.Second
				fakeclock.WaitFor(t, func() bool { return len(rec.get()) > 0 || clock.Pending() == 1 })
			}
			if elapsed <= stall {
				t.Fatalf("killed after %s, before the %s threshold", elapsed, stall)
			}
			if errs := rec.get(); len(errs) != 1 || !errors.Is(errs[0], ErrStalled) {
				t.Fatalf("fatal = %v", errs)
			}
		})
	}
}

func TestHeartbeatIOErrorIsFatalAtOnce(t *testing.T) {
	for _, errno := range []syscall.Errno{syscall.EIO, syscall.ENOLCK} {
		clock := fakeclock.New()
		var rec fatalRecorder
		stop := Watch(cfg(30*time.Second), clock, func(time.Time) error {
			return &os.PathError{Op: "write", Path: "/data/.easier/writer.lock", Err: errno}
		}, rec.record)
		clock.WaitForTimers(t, 2)
		clock.Advance(10 * time.Second)
		fakeclock.WaitFor(t, func() bool { return len(rec.get()) == 1 })
		if !errors.Is(rec.get()[0], errno) {
			t.Fatalf("fatal = %v", rec.get())
		}
		stop()
	}
}

func TestOtherHeartbeatErrorsLeaveItToTheWatchdog(t *testing.T) {
	clock := fakeclock.New()
	var rec fatalRecorder
	stop := Watch(cfg(30*time.Second), clock, func(time.Time) error { return syscall.ENOSPC }, rec.record)
	defer stop()
	for i := 0; i < 30; i++ {
		clock.WaitForTimers(t, 2)
		clock.Advance(time.Second)
	}
	if len(rec.get()) != 0 {
		t.Fatalf("fatal before the threshold: %v", rec.get())
	}
	for len(rec.get()) == 0 {
		clock.WaitForTimers(t, 2)
		clock.Advance(time.Second)
		fakeclock.WaitFor(t, func() bool { return len(rec.get()) > 0 || clock.Pending() == 2 })
	}
	if !errors.Is(rec.get()[0], ErrStalled) {
		t.Fatalf("fatal = %v", rec.get())
	}
}

func TestParseHolderAcrossVersions(t *testing.T) {
	if h, ok := ParseHolder([]byte(`{"v":1,"task":"ip-10-42-1-5","hb":1700000000}`)); !ok || h.Task != "ip-10-42-1-5" || h.HB != 1700000000 {
		t.Fatalf("v1: %+v %v", h, ok)
	}
	// A newer shim's file (more fields) is still read by this one.
	if h, ok := ParseHolder([]byte(`{"v":1,"task":"a","hb":5,"pid":42,"lease":{"x":1}}`)); !ok || h.Task != "a" {
		t.Fatalf("v1 with unknown fields: %+v %v", h, ok)
	}
	// Unknown versions, empty files and garbage are ignored, never an error.
	for _, raw := range []string{`{"v":2,"owner":"b"}`, ``, `not json`, `{"task":"no version"}`} {
		if _, ok := ParseHolder([]byte(raw)); ok {
			t.Fatalf("%q parsed as v1", raw)
		}
	}
}

func TestBeatWritesTheVersionedFormat(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".easier", "writer.lock")
	// A file left by another shim version doesn't stop this one from taking the lock and rewriting it.
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"v":2,"owner":"future","padding":"`+strings.Repeat("x", 200)+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	clock := fakeclock.New()
	l, err := Acquire(Config{Path: path, Timeout: time.Second, Stall: 30 * time.Second, Heartbeat: 10 * time.Second, Task: "me"}, clock, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Release()
	data, _ := os.ReadFile(path)
	h, ok := ParseHolder(data)
	if !ok || h.Task != "me" || h.HB != clock.Now().Unix() {
		t.Fatalf("lock file = %q", data)
	}
}

func TestConfigFromEnv(t *testing.T) {
	c, err := ConfigFromEnv([]string{"EASIER_WRITER_LOCK=/data/.easier/writer.lock", "EASIER_WRITER_LOCK_STALL=45", "EASIER_WRITER_LOCK_TIMEOUT=2m"})
	if err != nil || c.Stall != 45*time.Second || c.Timeout != 2*time.Minute || c.Heartbeat != DefaultHeartbeat {
		t.Fatalf("%+v %v", c, err)
	}
	if c, err := ConfigFromEnv(nil); err != nil || c.Path != "" {
		t.Fatalf("disabled: %+v %v", c, err)
	}
	for _, bad := range [][]string{
		{"EASIER_WRITER_LOCK=relative/lock"},
		{"EASIER_WRITER_LOCK=/l", "EASIER_WRITER_LOCK_STALL=5"},
		{"EASIER_WRITER_LOCK=/l", "EASIER_WRITER_LOCK_TIMEOUT=-3"},
	} {
		if _, err := ConfigFromEnv(bad); err == nil {
			t.Fatalf("%v accepted", bad)
		}
	}
}

// Helper process: holds the lock until its stdin closes.
func TestHelperHoldLock(t *testing.T) {
	path := os.Getenv("WRITERLOCK_HELPER_PATH")
	if path == "" {
		t.Skip("helper process only")
	}
	l, err := Acquire(Config{Path: path, Timeout: time.Second, Stall: 30 * time.Second, Heartbeat: 10 * time.Second, Task: "helper"}, RealClock{}, os.Stderr)
	if err != nil {
		fmt.Println("error", err)
		os.Exit(1)
	}
	fmt.Println("locked")
	_, _ = io.Copy(io.Discard, os.Stdin)
	l.Release()
	os.Exit(0)
}

// fcntl locks are per process, so contention needs a second process.
func TestLockContentionBetweenTwoProcesses(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".easier", "writer.lock")
	helper := exec.Command(os.Args[0], "-test.run=^TestHelperHoldLock$")
	helper.Env = append(os.Environ(), "WRITERLOCK_HELPER_PATH="+path)
	stdin, _ := helper.StdinPipe()
	stdout, _ := helper.StdoutPipe()
	if err := helper.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = helper.Process.Kill(); _ = helper.Wait() }()
	if line, _ := bufio.NewReader(stdout).ReadString('\n'); line != "locked\n" {
		t.Fatalf("helper: %q", line)
	}

	var log strings.Builder
	c := Config{Path: path, Timeout: 300 * time.Millisecond, Stall: 30 * time.Second, Heartbeat: 10 * time.Second, Task: "second"}
	if _, err := Acquire(c, RealClock{}, &log); !errors.Is(err, ErrTimeout) {
		t.Fatalf("second process got the lock: %v", err)
	}
	if !strings.Contains(log.String(), `task "helper"`) {
		t.Fatalf("waiting log doesn't name the holder: %q", log.String())
	}

	// Once the holder is gone, a waiting process gets the lock.
	c.Timeout = 10 * time.Second
	got := make(chan error, 1)
	go func() {
		l, err := Acquire(c, RealClock{}, io.Discard)
		if err == nil {
			l.Release()
		}
		got <- err
	}()
	time.Sleep(200 * time.Millisecond)
	_ = stdin.Close()
	select {
	case err := <-got:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("lock not acquired after the holder exited")
	}
}
