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
	"github.com/Siemko/easier/services/runtime-shim/internal/portfwd"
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
	t.Run("plain", func(t *testing.T) { testWatchdogKillsTheAppsProcessGroup(t, false) })
	t.Run("as-pid-1", func(t *testing.T) { testWatchdogKillsTheAppsProcessGroup(t, true) })
}

func testWatchdogKillsTheAppsProcessGroup(t *testing.T, asInit bool) {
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
		asInit:   asInit,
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

// fakeForwarder stands in for portfwd: it says it forwarded, and records when it was stopped.
type fakeForwarder struct {
	forwarded bool
	started   *atomic.Int32
	stopped   *atomic.Int32
	// onStop runs inside Stop (the restart gap).
	onStop func()
}

func (f *fakeForwarder) Forwarded() bool { return f.forwarded }
func (f *fakeForwarder) Stop() {
	f.stopped.Add(1)
	if f.onStop != nil {
		f.onStop()
	}
}

type selfHeal struct {
	started, stopped atomic.Int32
	forwarded        bool
	onStop           func()
	window           time.Duration
	margin           time.Duration
	asInit           bool // run the orphan reaper, as when the shim is PID 1
	mu               sync.Mutex
	cfgs             []portfwd.Config // the configuration each forwarder was started with
}

func (s *selfHeal) hooks() lockHooks {
	margin := s.margin
	if margin == 0 {
		margin = time.Millisecond
	}
	return lockHooks{
		clock:         writerlock.RealClock{},
		restartWindow: s.window,
		restartMargin: margin,
		asInit:        s.asInit,
		forward: func(cfg portfwd.Config) forwarder {
			s.started.Add(1)
			s.mu.Lock()
			s.cfgs = append(s.cfgs, cfg)
			s.mu.Unlock()
			return &fakeForwarder{forwarded: s.forwarded, started: &s.started, stopped: &s.stopped, onStop: s.onStop}
		},
	}
}

const addrInUseLine = `echo "Error: listen EADDRINUSE: address already in use :::8080" >&2`

// failsFirst: the first run says it cannot bind and exits 3 (and notes it), later ones print their environment and exit 0.
func failsFirst(dir string) string {
	return `if [ -f ` + dir + `/ran ]; then echo "second forwarding=${EASIER_PORT_FORWARD:-unset} stopped=$([ -f ` + dir + `/stopped ] && echo yes || echo no)"; exit 0; fi; touch ` + dir + `/ran; echo "first"; ` + addrInUseLine + `; exit 3`
}

func runHealing(t *testing.T, h *selfHeal, environ []string, script string, signals chan os.Signal) (int, string, string) {
	t.Helper()
	var stdout, stderr syncBuffer
	if signals == nil {
		signals = make(chan os.Signal)
	}
	code := runApp([]string{"sh", "-c", script}, environ, strings.NewReader(""), &stdout, &stderr, signals, h.hooks())
	return code, stdout.String(), stderr.String()
}

func TestRestartsOnceWithForwardingDelayedWhenTheAppCannotBindBecauseTheShimHoldsPort(t *testing.T) {
	dir := t.TempDir()
	h := &selfHeal{forwarded: true, window: time.Minute, margin: 100 * time.Millisecond}
	h.onStop = func() { _ = os.WriteFile(filepath.Join(dir, "stopped"), nil, 0o644) } // the first forwarder is closed before the restart
	code, out, errOut := runHealing(t, h, env("PORT=8080"), "sleep 0.3; "+failsFirst(dir), nil)
	if code != 0 {
		t.Fatalf("exit code = %d, stderr %q", code, errOut)
	}
	// Forwarding stays on after the restart (the second run is not told to turn it off).
	if out != "first\nsecond forwarding=unset stopped=yes\n" {
		t.Fatalf("stdout = %q", out)
	}
	for _, want := range []string{"exited with code 3", `"EADDRINUSE"`, "forwarding $PORT", "Starting it once more", "EASIER_PORT_FORWARD=0", "bind $PORT first", "run again"} {
		if !strings.Contains(errOut, want) {
			t.Errorf("stderr lacks %q: %q", want, errOut)
		}
	}
	if h.started.Load() != 2 || h.stopped.Load() != 2 {
		t.Fatalf("forwarders started %d, stopped %d; want 2 and 2 (forwarding stays on for the second run)", h.started.Load(), h.stopped.Load())
	}
	// The second run settles for max(default, 2 x the first run's lifetime + margin): a late binder gets $PORT first.
	first, second := h.cfgs[0], h.cfgs[1]
	if first.Settle != 0 {
		t.Fatalf("first run's settle = %v, want the default (unset)", first.Settle)
	}
	if want := 2*300*time.Millisecond + 100*time.Millisecond; second.Settle < want {
		t.Fatalf("second run's settle = %v, want at least 2 x 0.3 s + margin = %v", second.Settle, want)
	}
	if second.Settle < portfwd.DefaultSettle {
		t.Fatalf("second run's settle = %v, below the default %v", second.Settle, portfwd.DefaultSettle)
	}
	if second.Window < second.Settle {
		t.Fatalf("the second watch (%v) is shorter than its settle (%v)", second.Window, second.Settle)
	}
}

// The settle of the second run grows with the first run's lifetime, and never drops below the default.
func TestRestartSettleIsAtLeastTwiceTheFirstRunsLifetime(t *testing.T) {
	dir := t.TempDir()
	h := &selfHeal{forwarded: true, window: time.Minute, margin: 50 * time.Millisecond}
	// The package default is 3 s; the first run lives 1.6 s, so twice that plus the margin (3.25 s) is the larger.
	_, _, errOut := runHealing(t, h, env(), "sleep 1.6; "+failsFirst(dir), nil)
	if len(h.cfgs) != 2 {
		t.Fatalf("forwarders = %d; stderr %q", len(h.cfgs), errOut)
	}
	if got := h.cfgs[1].Settle; got < 3200*time.Millisecond || got > 4*time.Second {
		t.Fatalf("settle = %v, want about 3.25 s (2 x 1.6 s + 50 ms)", got)
	}
}

func TestEveryAddressInUseMarkerTriggersTheRestartAndIsNamed(t *testing.T) {
	for _, marker := range []string{
		"Error: listen EADDRINUSE: address already in use :::8080",
		"OSError: [Errno 98] Address already in use",
		"listen tcp :8080: bind: address already in use",
		"bind() failed: Address already in use",
		"socket.error: [Errno 98] something",
		"address already in use",
	} {
		t.Run(strings.NewReplacer("(", "", ")", "", " ", "_", "[", "", "]", "").Replace(marker), func(t *testing.T) {
			dir := t.TempDir()
			h := &selfHeal{forwarded: true, window: time.Minute}
			script := `echo run >> ` + dir + `/runs; printf '%s\n' '` + marker + `' >&2; exit 1`
			code, _, errOut := runHealing(t, h, env(), script, nil)
			if code != 1 {
				t.Fatalf("exit code = %d", code)
			}
			if runs, _ := os.ReadFile(filepath.Join(dir, "runs")); strings.Count(string(runs), "run") != 2 {
				t.Fatalf("ran %q times, want twice; stderr %q", runs, errOut)
			}
			if !strings.Contains(errOut, "Starting it once more") || !strings.Contains(errOut, "in its output") {
				t.Fatalf("stderr = %q", errOut)
			}
		})
	}
}

func TestRestartsOnlyOnce(t *testing.T) {
	dir := t.TempDir()
	h := &selfHeal{forwarded: true, window: time.Minute}
	code, out, _ := runHealing(t, h, env(), `echo run >> `+dir+`/runs; echo again; `+addrInUseLine+`; exit 3`, nil)
	if code != 3 {
		t.Fatalf("exit code = %d", code)
	}
	if runs, _ := os.ReadFile(filepath.Join(dir, "runs")); strings.Count(string(runs), "run") != 2 {
		t.Fatalf("ran %q times, want twice", runs)
	}
	if strings.Count(out, "again") != 2 {
		t.Fatalf("stdout = %q", out)
	}
}

// Everything but "the shim held $PORT, the app died young, and said it could not bind" is the app's own exit: the shim
// exits with its code, as it did before the forwarder existed.
func TestDoesNotRestartForAnyOtherExit(t *testing.T) {
	for _, tc := range []struct {
		name      string
		forwarded bool
		script    string
		window    time.Duration
		want      int
	}{
		{"not forwarded", false, `echo run >> RUNS; ` + addrInUseLine + `; exit 3`, time.Minute, 3},
		{"clean exit", true, `echo run >> RUNS; ` + addrInUseLine + `; exit 0`, time.Minute, 0},
		{"after the window", true, `echo run >> RUNS; sleep 0.2; ` + addrInUseLine + `; exit 3`, 50 * time.Millisecond, 3},
		{"an unrelated crash", true, `echo run >> RUNS; echo "TypeError: Cannot read properties of undefined" >&2; exit 1`, time.Minute, 1},
		{"an unhandled rejection", true, `echo run >> RUNS; echo "UnhandledPromiseRejection: boom" >&2; exit 7`, time.Minute, 7},
		{"no output at all", true, `echo run >> RUNS; exit 9`, time.Minute, 9},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			h := &selfHeal{forwarded: tc.forwarded, window: tc.window}
			code, _, errOut := runHealing(t, h, env(), strings.ReplaceAll(tc.script, "RUNS", dir+"/runs"), nil)
			if code != tc.want {
				t.Fatalf("exit code = %d, want %d", code, tc.want)
			}
			if runs, _ := os.ReadFile(filepath.Join(dir, "runs")); strings.Count(string(runs), "run") != 1 {
				t.Fatalf("ran %q times", runs)
			}
			if strings.Contains(errOut, "once more") {
				t.Fatalf("stderr = %q", errOut)
			}
		})
	}
}

// The marker has to come from the run that ended, not from the output the shim itself or an earlier run wrote, and
// the default window is short.
func TestTheDefaultRestartWindowIsShort(t *testing.T) {
	if restartWindow > 30*time.Second {
		t.Fatalf("restartWindow = %v: a crash later than start-up is the app's own", restartWindow)
	}
}

func TestNoForwarderIsStartedWhenForwardingIsOff(t *testing.T) {
	h := &selfHeal{forwarded: true, window: time.Minute}
	code, _, _ := runHealing(t, h, env("EASIER_PORT_FORWARD=0"), `exit 3`, nil)
	if code != 3 || h.started.Load() != 0 {
		t.Fatalf("code=%d forwarders=%d", code, h.started.Load())
	}
}

// A signal that arrives in the gap between the failed run and its restart still reaches the app that is started.
func TestSignalsDuringTheRestartAreForwardedToTheNewApp(t *testing.T) {
	dir := t.TempDir()
	signals := make(chan os.Signal, 2)
	h := &selfHeal{forwarded: true, window: time.Minute}
	h.onStop = func() { // the gap: the first app is gone, the second not started yet
		signals <- syscall.SIGUSR1
		time.Sleep(100 * time.Millisecond) // the relay has taken it (no app: held)
	}
	// The held signal is delivered as the second app starts, and (it has no handler yet) ends it.
	script := `if [ -f ` + dir + `/ran ]; then touch ` + dir + `/second; sleep 5; exit 0; fi; touch ` + dir + `/ran; ` + addrInUseLine + `; exit 3`
	code, _, errOut := runHealing(t, h, env(), script, signals)
	if !strings.Contains(errOut, "once more") {
		t.Fatalf("the app was not restarted: stderr %q", errOut)
	}
	if code != 128+int(syscall.SIGUSR1) {
		t.Fatalf("code=%d, want the second app killed by the forwarded SIGUSR1; stderr=%q", code, errOut)
	}
}

// SIGTERM in the gap: the shim ends instead of starting the app again.
func TestATerminationSignalDuringTheRestartPreventsIt(t *testing.T) {
	dir := t.TempDir()
	signals := make(chan os.Signal, 2)
	h := &selfHeal{forwarded: true, window: time.Minute}
	h.onStop = func() {
		signals <- syscall.SIGTERM
		time.Sleep(100 * time.Millisecond)
	}
	code, _, _ := runHealing(t, h, env(), `echo run >> `+dir+`/runs; `+addrInUseLine+`; exit 3`, signals)
	if code == 0 {
		t.Fatal("exit code 0 after a failure")
	}
	if runs, _ := os.ReadFile(filepath.Join(dir, "runs")); strings.Count(string(runs), "run") != 1 {
		t.Fatalf("the app was started again after SIGTERM: %q", runs)
	}
}

// The writer lock is taken once, held across the restart (the second app runs under it too), released once, and the
// first app's whole process group is gone before the second one starts.
func TestRestartKeepsTheWriterLockAndKillsTheFirstGroup(t *testing.T) {
	dir := t.TempDir()
	lockFile := filepath.Join(dir, ".easier", "writer.lock")
	var released atomic.Int32
	h := &selfHeal{forwarded: true, window: time.Minute}
	hooks := h.hooks()
	hooks.released = func() { released.Add(1) }
	pidFile := filepath.Join(dir, "bg.pid")
	// First run: a background process, then fail. Second run: show the lock file is held (written) and the
	// background process of the first run is dead.
	script := `if [ -f ` + dir + `/ran ]; then bg=$(cat ` + pidFile + `); if kill -0 $bg 2>/dev/null && ! grep -q ') Z' /proc/$bg/stat 2>/dev/null; then echo bg-alive; else echo bg-dead; fi; cat ` + lockFile + `; exit 0; fi; touch ` + dir + `/ran; sleep 300 & echo $! > ` + pidFile + `; ` + addrInUseLine + `; exit 3`
	var stdout, stderr syncBuffer
	code := runApp([]string{"sh", "-c", script}, lockEnv(dir), strings.NewReader(""), &stdout, &stderr, make(chan os.Signal), hooks)
	if code != 0 {
		t.Fatalf("exit code = %d, stderr %q", code, stderr.String())
	}
	if !strings.HasPrefix(stdout.String(), "bg-dead\n") {
		t.Fatalf("stdout = %q: the first app's group was still alive when the second started", stdout.String())
	}
	if h, ok := writerlock.ParseHolder([]byte(strings.TrimPrefix(stdout.String(), "bg-dead\n"))); !ok || h.HB == 0 {
		t.Fatalf("the second app ran without the lock: %q", stdout.String())
	}
	if released.Load() != 1 {
		t.Fatalf("lock released %d times, want once", released.Load())
	}
}

// The output of both runs goes through the same redactor, and a line the first run left unfinished doesn't run into
// the second one's.
func TestRestartKeepsRedactingAndSeparatesLines(t *testing.T) {
	dir := t.TempDir()
	h := &selfHeal{forwarded: true, window: time.Minute}
	script := `if [ -f ` + dir + `/ran ]; then echo "second $STRIPE_KEY"; exit 0; fi; touch ` + dir + `/ran; printf 'partial %s' "$STRIPE_KEY"; echo "err $STRIPE_KEY" >&2; ` + addrInUseLine + `; exit 3`
	code, out, errOut := runHealing(t, h, env(), script, nil)
	if code != 0 || out != "partial [REDACTED:STRIPE_KEY]\nsecond [REDACTED:STRIPE_KEY]\n" {
		t.Fatalf("code=%d stdout=%q", code, out)
	}
	if strings.Contains(errOut, secret) || !strings.Contains(errOut, "err [REDACTED:STRIPE_KEY]") {
		t.Fatalf("stderr = %q", errOut)
	}
}
