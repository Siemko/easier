// Package shim runs an app as a child process and redacts its secrets from everything it writes to stdout/stderr.
package shim

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/Siemko/easier/services/runtime-shim/internal/portfwd"
	"github.com/Siemko/easier/services/runtime-shim/internal/redact"
	"github.com/Siemko/easier/services/runtime-shim/internal/writerlock"
)

// RedactKeysVar names the environment variable listing (comma-separated) the variables whose values are secrets.
const RedactKeysVar = "EASIER_REDACT_KEYS"

// maxLine bounds buffering of output without newlines; longer lines are split (see lineWriter.Write).
const maxLine = 1 << 20

// SecretsFromEnv returns the values of the variables listed in EASIER_REDACT_KEYS, by name.
func SecretsFromEnv(environ []string) map[string]string {
	env := make(map[string]string, len(environ))
	for _, kv := range environ {
		if k, v, ok := strings.Cut(kv, "="); ok {
			env[k] = v
		}
	}
	secrets := map[string]string{}
	for _, key := range strings.Split(env[RedactKeysVar], ",") {
		key = strings.TrimSpace(key)
		if v, ok := env[key]; ok && key != "" && key != RedactKeysVar {
			secrets[key] = v
		}
	}
	return secrets
}

// Run starts argv (with environ and stdin passed through), pipes its stdout/stderr line by line through the
// redactor, forwards signals received on `signals`, and returns the exit code to exit with: the child's, 128+signal
// when a signal killed it, or 127 when it couldn't be started.
//
// The app runs in its own process group. With EASIER_WRITER_LOCK set it only starts once the writer lock is held (exit 1
// when it can't be taken in time), and its whole group is SIGKILLed when the lock's watchdog fires.
//
// An app that ignores $PORT is reached through a forwarder (package portfwd). If the shim was forwarding $PORT and the
// app then dies within restartWindow of starting with an "address already in use" in its own output (typically: it bound
// $PORT late and found the forwarder on it), it is started once more, with forwarding delayed so that a late binder gets
// $PORT first. Every other exit is the app's own: the shim exits with its code.
func Run(argv []string, environ []string, stdin io.Reader, stdout, stderr io.Writer, signals <-chan os.Signal) int {
	return runApp(argv, environ, stdin, stdout, stderr, signals, lockHooks{clock: writerlock.RealClock{}})
}

// restartWindow bounds the self-heal restart: a collision on $PORT happens at start-up, when the app binds it (a late
// binder binds within seconds: the forwarder takes $PORT after DefaultSettle, 3 s, and an app's helper port is a start-up
// thing). An app that fails later has a problem of its own; the platform's retries and health checks deal with that.
const restartWindow = 20 * time.Second

// restartMargin is added to twice the first run's lifetime to get the settle time of the restarted run.
const restartMargin = 2 * time.Second

// lockHooks let tests drive the writer lock's clock and heartbeat, and observe how the shim ends.
type lockHooks struct {
	clock writerlock.Clock
	// beat wraps the lock's heartbeat when set.
	beat func(lock func(time.Time) error) func(time.Time) error
	// exit ends the process once the watchdog killed the app (default os.Exit).
	exit func(code int)
	// released is called after the lock was released normally.
	released func()
	// forward replaces portfwd.Start (and the /proc check) when set.
	forward func(portfwd.Config) forwarder
	// tune adjusts the forwarder's configuration (short durations in tests).
	tune func(*portfwd.Config)
	// restartWindow and restartMargin replace the package defaults when set.
	restartWindow, restartMargin time.Duration
	// procRoot replaces /proc for the look at the shim's children (tests).
	procRoot string
	// asInit runs the orphan reaper as if the shim were PID 1 (tests: a subreaper stands in for PID 1).
	asInit bool
}

// forwarder is a running portfwd watcher.
type forwarder interface {
	Stop()
	Forwarded() bool
}

// terminating says whether a signal asks the app to end: the shim must not start it again after one.
func terminating(sig os.Signal) bool {
	switch sig {
	case syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP, syscall.SIGQUIT:
		return true
	}
	return false
}

// relay passes the signals the shim receives to the app that runs now. A signal that arrives while no app runs (between
// a failed start and its restart) is held and delivered to the next one, unless it asks the app to end: then there is no
// next one.
type relay struct {
	mu      sync.Mutex
	proc    *os.Process
	held    []os.Signal
	ending  os.Signal // the first terminating signal seen
	stopped chan struct{}
}

func newRelay(signals <-chan os.Signal) *relay {
	r := &relay{stopped: make(chan struct{})}
	go func() {
		for {
			select {
			case sig := <-signals:
				r.mu.Lock()
				if terminating(sig) && r.ending == nil {
					r.ending = sig
				}
				if r.proc != nil {
					_ = r.proc.Signal(sig)
				} else {
					r.held = append(r.held, sig)
				}
				r.mu.Unlock()
			case <-r.stopped:
				return
			}
		}
	}()
	return r
}

// attach makes p the app signals go to, and delivers the ones that were held.
func (r *relay) attach(p *os.Process) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.proc = p
	for _, sig := range r.held {
		_ = p.Signal(sig)
	}
	r.held = nil
}

func (r *relay) detach() {
	r.mu.Lock()
	r.proc = nil
	r.mu.Unlock()
}

// endingSignal is the terminating signal received so far, if any.
func (r *relay) endingSignal() os.Signal {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.ending
}

func (r *relay) close() { close(r.stopped) }

func runApp(argv []string, environ []string, stdin io.Reader, stdout, stderr io.Writer, signals <-chan os.Signal, hooks lockHooks) int {
	r := redact.New(SecretsFromEnv(environ))
	outW := &lineWriter{out: stdout, r: r}
	errW := &lineWriter{out: stderr, r: r}

	lockCfg, err := writerlock.ConfigFromEnv(environ)
	if err != nil {
		fmt.Fprintf(stderr, "runtime-shim: %v\n", err)
		return 2
	}
	var lock *writerlock.Lock
	if lockCfg.Path != "" {
		if lock, err = writerlock.Acquire(lockCfg, hooks.clock, stderr); err != nil {
			fmt.Fprintf(stderr, "runtime-shim: writer lock %s: %v\n", lockCfg.Path, err)
			return 1
		}
	}
	var fatal atomic.Bool
	defer func() {
		// After a watchdog kill the lock's descriptor is never closed: on a `hard` mount that can block.
		if lock != nil && !fatal.Load() {
			lock.Release()
			if hooks.released != nil {
				hooks.released()
			}
		}
	}()

	window := restartWindow
	if hooks.restartWindow > 0 {
		window = hooks.restartWindow
	}
	margin := restartMargin
	if hooks.restartMargin > 0 {
		margin = hooks.restartMargin
	}
	procRoot := hooks.procRoot
	if procRoot == "" {
		procRoot = "/proc"
	}
	sigs := newRelay(signals)
	defer sigs.close()
	// As PID 1 (ECS: the container's entrypoint) every orphan of the app is reparented to the shim and stays a zombie
	// until the shim waits for it: see reaper. On Lambda the shim is not PID 1 and nothing is different.
	var orphans *reaper
	if hooks.asInit || os.Getpid() == 1 {
		orphans = startReaper()
		defer orphans.close()
	}

	// The lock is held for the whole run, across a restart; the watchdog kills whichever process group runs then.
	var curPid atomic.Int64
	watching := false
	restarted := false
	var settleFloor time.Duration // the restarted run's settle: forwarding waits at least this long
	baseline := childrenOf(procRoot, os.Getpid())
	for {
		cmd := exec.Command(argv[0], argv[1:]...)
		cmd.Env = environ
		cmd.Stdin = stdin
		markers := &markerWatch{}
		cmd.Stdout = io.MultiWriter(markers.stream(), outW)
		cmd.Stderr = io.MultiWriter(markers.stream(), errW)
		// Bounds Wait if a grandchild keeps the output pipes open after the app exits.
		cmd.WaitDelay = 5 * time.Second
		// Its own process group, so that a restart (and the watchdog) can end everything the app started.
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		began := time.Now()
		if err := orphans.start(cmd); err != nil {
			fmt.Fprintf(stderr, "runtime-shim: cannot start %s: %v\n", argv[0], err)
			return 127
		}
		pid := cmd.Process.Pid
		curPid.Store(int64(pid))
		if lock != nil && !watching {
			watching = true
			beat := lock.Beat
			if hooks.beat != nil {
				beat = hooks.beat(beat)
			}
			exit := hooks.exit
			if exit == nil {
				exit = os.Exit
			}
			stop := writerlock.Watch(lockCfg, hooks.clock, beat, func(err error) {
				fatal.Store(true)
				fmt.Fprintf(stderr, "runtime-shim: %v; killing the app\n", err)
				if p := int(curPid.Load()); p > 0 {
					_ = syscall.Kill(-p, syscall.SIGKILL)
				}
				// Exit now: waiting for the app (it may be stuck in the file system) or closing the lock could block.
				exit(128 + int(syscall.SIGKILL))
			})
			defer stop()
		}

		// An app that ignores $PORT (a hard-coded app.listen(3000)) is served anyway: see package portfwd.
		var fwd forwarder
		if portfwd.Enabled(environ) {
			cfg := portfwd.Config{
				Port: portfwd.Port(environ),
				Root: pid,
				Logf: func(format string, args ...any) { errW.WriteLine(fmt.Sprintf(format, args...)) },
			}
			if hooks.tune != nil {
				hooks.tune(&cfg)
			}
			if settleFloor > 0 {
				// After a restart: wait long enough for a late binder to get $PORT first. The watch gets that much longer.
				base := cfg.Settle
				if base <= 0 {
					base = portfwd.DefaultSettle
				}
				cfg.Settle = max(base, settleFloor)
				if cfg.Window <= 0 {
					cfg.Window = portfwd.DefaultWindow
				}
				cfg.Window += cfg.Settle
			}
			switch {
			case hooks.forward != nil:
				fwd = hooks.forward(cfg)
			case portfwd.ProcAvailable("/proc"):
				fwd = portfwd.Start(cfg)
			}
		}

		sigs.attach(cmd.Process)
		err = cmd.Wait()
		orphans.release()
		sigs.detach()
		code := exitCode(cmd, err)
		lifetime := time.Since(began)
		// curPid stays set: until the group is known to be gone, the watchdog still has something to kill.
		forwarded := false
		if fwd != nil {
			forwarded = fwd.Forwarded()
			fwd.Stop() // $PORT is free again before anything else can try to bind it
		}

		// Self-heal. The shim held $PORT for an app that died within seconds of starting, and its own output says it could
		// not bind an address: the usual cause is an app that opens a helper port first and binds $PORT later than the
		// forwarder's settle time. It gets one more start, with forwarding delayed so a late binder gets $PORT first and a
		// hard-coded app is still forwarded to. Any other exit is the app's own and is not second-guessed.
		marker := ""
		if !restarted && forwarded && code != 0 && lifetime < window && sigs.endingSignal() == nil {
			marker = markers.marker()
		}
		if marker != "" {
			if !killGroup(pid, groupGoneTimeout) {
				errW.WriteLine(fmt.Sprintf("runtime-shim: the app exited with code %d, but its process group is still not gone after %s; not restarting it", code, groupGoneTimeout))
				marker = ""
			} else if left := strays(procRoot, baseline); len(left) > 0 {
				// Two copies of an app under one writer lock must never run: a process the app started in another session
				// or process group is still alive, and could write while the new copy does.
				errW.WriteLine(fmt.Sprintf("runtime-shim: the app exited with code %d, but processes it started are still running outside its process group (pids %v); not restarting it", code, left))
				marker = ""
			}
			curPid.Store(0)
		}
		if marker != "" && sigs.endingSignal() == nil {
			restarted = true
			settleFloor = 2*lifetime + margin
			errW.WriteLine(fmt.Sprintf("runtime-shim: the app exited with code %d after %s with %q in its output, while this shim was forwarding $PORT to the app's own port; "+
				"%s Starting it once more; this time the shim waits %s before it forwards $PORT, "+
				"so an app that binds $PORT late gets it (set %s=0 to turn forwarding off; an app should bind $PORT first, before any other port). "+
				"Start-up side effects of the app run again.",
				code, lifetime.Round(time.Millisecond), marker, likelyCause(marker), max(portfwd.DefaultSettle, settleFloor).Round(time.Millisecond), portfwd.EnabledVar))
			outW.Break()
			continue
		}
		outW.Flush()
		errW.Flush()
		return code
	}
}

// likelyCause words the restart's reason: a bind error names the late bind; the generic "already in use" (also what
// "Email already in use" says) only suggests it.
func likelyCause(marker string) string {
	if marker == genericMarker {
		return "that may mean it tried to bind $PORT after the shim had taken it (the message isn't a bind error for certain)."
	}
	return "it probably tried to bind $PORT after the shim had taken it."
}

func exitCode(cmd *exec.Cmd, err error) int {
	state := cmd.ProcessState
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		state = exitErr.ProcessState
	}
	if state == nil {
		return 1
	}
	if ws, ok := state.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		return 128 + int(ws.Signal())
	}
	return state.ExitCode()
}

// lineWriter redacts complete lines; a trailing partial line is held until its newline or Flush.
type lineWriter struct {
	mu  sync.Mutex
	out io.Writer
	r   *redact.Redactor
	buf []byte
}

func (w *lineWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.buf = append(w.buf, p...)
	start := 0
	for {
		i := bytes.IndexByte(w.buf[start:], '\n')
		if i < 0 {
			break
		}
		if err := w.emit(w.buf[start : start+i+1]); err != nil {
			return 0, err
		}
		start += i + 1
	}
	w.buf = append(w.buf[:0], w.buf[start:]...)
	if len(w.buf) >= maxLine {
		// Hold back enough of the line that a secret straddling the split is still seen whole, and never split
		// through one.
		cut := w.r.SafeCut(w.buf, len(w.buf)-max(0, w.r.MaxLen()-1))
		err := w.emit(w.buf[:cut])
		w.buf = append(w.buf[:0], w.buf[cut:]...)
		if err != nil {
			return 0, err
		}
	}
	return len(p), nil
}

// WriteLine writes a line of the shim's own. A partial line of the app that is held back is ended first, so the shim's
// line never lands in the middle of it.
func (w *lineWriter) WriteLine(s string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.breakLine()
	_ = w.emit([]byte(s + "\n"))
}

// Break ends a partial line that is held back with a newline, so that what is written next starts a new line.
func (w *lineWriter) Break() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.breakLine()
}

func (w *lineWriter) breakLine() {
	if len(w.buf) > 0 {
		_ = w.emit(append(w.buf, '\n'))
		w.buf = w.buf[:0]
	}
}

// Flush writes out a final line without a newline.
func (w *lineWriter) Flush() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.buf) > 0 {
		_ = w.emit(w.buf)
		w.buf = w.buf[:0]
	}
}

func (w *lineWriter) emit(line []byte) error {
	_, err := io.WriteString(w.out, w.r.Line(string(line)))
	return err
}
