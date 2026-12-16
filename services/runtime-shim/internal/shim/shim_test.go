package shim

import (
	"bytes"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/Siemko/easier/services/runtime-shim/internal/fakeclock"
	"github.com/Siemko/easier/services/runtime-shim/internal/redact"
	"github.com/Siemko/easier/services/runtime-shim/internal/writerlock"
)

// syncBuffer is a bytes.Buffer safe to read while the shim writes to it.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

const secret = "sk_live_supersecret12345"

func env(extra ...string) []string {
	return append([]string{"PATH=" + os.Getenv("PATH"), "STRIPE_KEY=" + secret, "EASIER_REDACT_KEYS=STRIPE_KEY,MISSING"}, extra...)
}

func run(t *testing.T, script, stdin string) (int, string, string) {
	t.Helper()
	var stdout, stderr syncBuffer
	code := Run([]string{"sh", "-c", script}, env(), strings.NewReader(stdin), &stdout, &stderr, make(chan os.Signal))
	return code, stdout.String(), stderr.String()
}

func TestRedactsStdoutAndStderrAndKeepsExitCode(t *testing.T) {
	code, out, errOut := run(t, `echo "key=$STRIPE_KEY"; echo "err $STRIPE_KEY" >&2; printf 'tail %s' "$STRIPE_KEY"; exit 3`, "")
	if code != 3 {
		t.Fatalf("exit code = %d, want 3", code)
	}
	for _, s := range []string{out, errOut} {
		if strings.Contains(s, secret) {
			t.Fatalf("secret leaked: %q", s)
		}
	}
	if out != "key=[REDACTED:STRIPE_KEY]\ntail [REDACTED:STRIPE_KEY]" {
		t.Fatalf("stdout = %q", out)
	}
	if errOut != "err [REDACTED:STRIPE_KEY]\n" {
		t.Fatalf("stderr = %q", errOut)
	}
}

func TestPassesStdinThrough(t *testing.T) {
	code, out, _ := run(t, "cat", "hello "+secret+"\n")
	if code != 0 || out != "hello [REDACTED:STRIPE_KEY]\n" {
		t.Fatalf("code=%d stdout=%q", code, out)
	}
}

func TestForwardsSignalsToTheChild(t *testing.T) {
	var stdout, stderr syncBuffer
	signals := make(chan os.Signal, 1)
	result := make(chan int, 1)
	go func() {
		script := `trap 'echo got-term; exit 7' TERM; echo ready; while :; do sleep 0.05; done`
		result <- Run([]string{"sh", "-c", script}, env(), strings.NewReader(""), &stdout, &stderr, signals)
	}()
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(stdout.String(), "ready") {
		if time.Now().After(deadline) {
			t.Fatal("child never became ready")
		}
		time.Sleep(10 * time.Millisecond)
	}
	signals <- syscall.SIGTERM
	select {
	case code := <-result:
		if code != 7 || !strings.Contains(stdout.String(), "got-term") {
			t.Fatalf("code=%d stdout=%q", code, stdout.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("shim did not exit after SIGTERM")
	}
}

func TestReportsDeathBySignalAs128PlusSignal(t *testing.T) {
	if code, _, _ := run(t, `kill -TERM $$`, ""); code != 128+int(syscall.SIGTERM) {
		t.Fatalf("exit code = %d", code)
	}
}

func TestUnstartableCommandExits127WithoutLeakingTheKeyList(t *testing.T) {
	var stdout, stderr syncBuffer
	code := Run([]string{"/nonexistent/app"}, env(), strings.NewReader(""), &stdout, &stderr, make(chan os.Signal))
	if code != 127 {
		t.Fatalf("exit code = %d", code)
	}
	if strings.Contains(stderr.String(), "STRIPE_KEY") || strings.Contains(stderr.String(), secret) {
		t.Fatalf("stderr mentions secrets: %q", stderr.String())
	}
}

func TestSecretsFromEnv(t *testing.T) {
	got := SecretsFromEnv([]string{"A=alpha-secret", "B=beta=with=equals", "C=not-listed", "EASIER_REDACT_KEYS=A, B,,MISSING"})
	if len(got) != 2 || got["A"] != "alpha-secret" || got["B"] != "beta=with=equals" {
		t.Fatalf("got %v", got)
	}
}

// The shim's own lines never land in the middle of the app's.
func TestLineWriterWriteLineEndsAPartialAppLineFirst(t *testing.T) {
	var out bytes.Buffer
	w := &lineWriter{out: &out}
	_, _ = w.Write([]byte("app line\npartial"))
	w.WriteLine("runtime-shim: forwarding")
	_, _ = w.Write([]byte("rest\n"))
	w.WriteLine("runtime-shim: again")
	w.Flush()
	want := "app line\npartial\nruntime-shim: forwarding\nrest\nruntime-shim: again\n"
	if out.String() != want {
		t.Fatalf("got %q, want %q", out.String(), want)
	}
}

func TestLineWriterSplitsVeryLongLines(t *testing.T) {
	var out bytes.Buffer
	w := &lineWriter{out: &out}
	chunk := strings.Repeat("x", maxLine)
	if _, err := w.Write([]byte(chunk + "y")); err != nil {
		t.Fatal(err)
	}
	if out.Len() != maxLine+1 {
		t.Fatalf("buffered %d bytes past the limit", maxLine+1-out.Len())
	}
	w.Flush()
}

// A secret straddling the forced split of a line longer than maxLine is still redacted, however the output arrives.
func TestLineWriterRedactsSecretsStraddlingTheForcedSplit(t *testing.T) {
	r := redact.New(map[string]string{"STRIPE_KEY": secret})
	for _, offset := range []int{1, 5, len(secret) - 1} {
		for _, chunkSize := range []int{maxLine + 64, 64 << 10, 4096} {
			var out bytes.Buffer
			w := &lineWriter{out: &out, r: r}
			line := []byte(strings.Repeat("x", maxLine-offset) + secret + " tail\n")
			for len(line) > 0 {
				n := min(chunkSize, len(line))
				if _, err := w.Write(line[:n]); err != nil {
					t.Fatal(err)
				}
				line = line[n:]
			}
			w.Flush()
			got := out.String()
			if strings.Contains(got, secret[:len(secret)/2]) || strings.Contains(got, secret[len(secret)/2:]) {
				t.Fatalf("offset %d, chunks of %d: part of the secret leaked", offset, chunkSize)
			}
			if !strings.HasSuffix(got, "[REDACTED:STRIPE_KEY] tail\n") || len(got) != maxLine-offset+len("[REDACTED:STRIPE_KEY] tail\n") {
				t.Fatalf("offset %d, chunks of %d: unexpected output tail %q", offset, chunkSize, got[max(0, len(got)-40):])
			}
		}
	}
}

func lockEnv(dir string) []string {
	return env("EASIER_WRITER_LOCK="+filepath.Join(dir, ".easier", "writer.lock"), "EASIER_WRITER_LOCK_STALL=30")
}

func TestRunsTheAppUnderTheWriterLock(t *testing.T) {
	dir := t.TempDir()
	var stdout, stderr syncBuffer
	var released atomic.Bool
	hooks := lockHooks{clock: writerlock.RealClock{}, released: func() { released.Store(true) }}
	code := runApp([]string{"sh", "-c", "cat " + filepath.Join(dir, ".easier", "writer.lock") + "; exit 4"}, lockEnv(dir), strings.NewReader(""), &stdout, &stderr, make(chan os.Signal), hooks)
	if code != 4 {
		t.Fatalf("exit code = %d, stderr %q", code, stderr.String())
	}
	if h, ok := writerlock.ParseHolder([]byte(stdout.String())); !ok || h.HB == 0 {
		t.Fatalf("the app started before the lock file was written: %q", stdout.String())
	}
	if !released.Load() {
		t.Fatal("the lock wasn't released after the app exited")
	}
}

func TestRefusesABadWriterLockConfiguration(t *testing.T) {
	var stdout, stderr syncBuffer
	code := Run([]string{"sh", "-c", "echo started"}, env("EASIER_WRITER_LOCK=relative"), strings.NewReader(""), &stdout, &stderr, make(chan os.Signal))
	if code != 2 || strings.Contains(stdout.String(), "started") {
		t.Fatalf("code=%d stdout=%q", code, stdout.String())
	}
}

// The heartbeat blocks (a hung fsync); the watchdog kills the app's whole process group, including a process it
// started in the background.
func TestWatchdogKillsTheAppsProcessGroup(t *testing.T) {
	dir := t.TempDir()
	clock := fakeclock.New()
	unblock := make(chan struct{})
	defer close(unblock)
	exited := make(chan int, 1)
	var released atomic.Bool
	hooks := lockHooks{
		clock: clock,
		beat: func(beat func(time.Time) error) func(time.Time) error {
			return func(now time.Time) error {
				<-unblock
				return beat(now)
			}
		},
		exit:     func(code int) { exited <- code },
		released: func() { released.Store(true) },
	}
	pidFile := filepath.Join(dir, "background.pid")
	script := `sleep 300 & echo $! > ` + pidFile + `; echo ready; wait`
	var stdout, stderr syncBuffer
	result := make(chan int, 1)
	go func() {
		result <- runApp([]string{"sh", "-c", script}, lockEnv(dir), strings.NewReader(""), &stdout, &stderr, make(chan os.Signal), hooks)
	}()
	fakeclock.WaitFor(t, func() bool { return strings.Contains(stdout.String(), "ready") })
	data, _ := os.ReadFile(pidFile)
	background, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil {
		t.Fatalf("pid file: %q", data)
	}

	clock.WaitForTimers(t, 2)
	clock.Advance(29 * time.Second)
	clock.WaitForTimers(t, 1)
	select {
	case code := <-result:
		t.Fatalf("killed before the threshold (exit %d)", code)
	case <-time.After(100 * time.Millisecond):
	}
	clock.Advance(2 * time.Second)
	select {
	case code := <-result:
		if code != 128+int(syscall.SIGKILL) {
			t.Fatalf("exit code = %d", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the app was not killed")
	}
	if !strings.Contains(stderr.String(), "writer lock heartbeat stalled") {
		t.Fatalf("stderr = %q", stderr.String())
	}
	// The shim exits right away (the test's exit hook returns, so Run goes on), and never closes the lock.
	select {
	case code := <-exited:
		if code != 128+int(syscall.SIGKILL) {
			t.Fatalf("exit code = %d", code)
		}
	default:
		t.Fatal("the shim didn't exit after the watchdog kill")
	}
	if released.Load() {
		t.Fatal("the lock was released after a watchdog kill")
	}
	fakeclock.WaitFor(t, func() bool { return syscall.Kill(background, 0) == syscall.ESRCH })
}
