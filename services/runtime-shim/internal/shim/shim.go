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
// With EASIER_WRITER_LOCK set, the app only starts once the writer lock is held (exit 1 when it can't be taken in
// time), runs in its own process group, and that whole group is SIGKILLed when the lock's watchdog fires.
//
// An app that ignores $PORT is reached through a forwarder (package portfwd). If the shim was forwarding $PORT and
// the app then fails shortly after starting (typically: it bound $PORT late and found the forwarder on it), it is
// started once more with forwarding off; see restartWindow.
func Run(argv []string, environ []string, stdin io.Reader, stdout, stderr io.Writer, signals <-chan os.Signal) int {
	return runApp(argv, environ, stdin, stdout, stderr, signals, lockHooks{clock: writerlock.RealClock{}})
}

// restartWindow bounds the self-heal restart: an app that fails later than this after it started has a problem a
// restart without forwarding would not fix (a collision on $PORT happens at start-up, when the app binds it). The
// Lambda init phase is 10 s, an ECS task may start slower; a minute covers both.
const restartWindow = 60 * time.Second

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
	// restartWindow replaces the package default when set.
	restartWindow time.Duration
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

// withoutForwarding is environ with EASIER_PORT_FORWARD=0.
func withoutForwarding(environ []string) []string {
	out := make([]string, 0, len(environ)+1)
	for _, kv := range environ {
		if !strings.HasPrefix(kv, portfwd.EnabledVar+"=") {
			out = append(out, kv)
		}
	}
	return append(out, portfwd.EnabledVar+"=0")
}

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
	sigs := newRelay(signals)
	defer sigs.close()

	// The lock is held for the whole run, across a restart; the watchdog kills whichever process group runs then.
	var curPid atomic.Int64
	watching := false
	env := environ
	restarted := false
	for {
		cmd := exec.Command(argv[0], argv[1:]...)
		cmd.Env = env
		cmd.Stdin = stdin
		cmd.Stdout = outW
		cmd.Stderr = errW
		// Bounds Wait if a grandchild keeps the output pipes open after the app exits.
		cmd.WaitDelay = 5 * time.Second
		if lock != nil {
			cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		}
		began := time.Now()
		if err := cmd.Start(); err != nil {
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

		// An app that ignores $PORT (a hard-coded app.listen(3000)) is served anyway: see package portfwd. Not again
		// after the restart that gave it $PORT back.
		var fwd forwarder
		if !restarted && portfwd.Enabled(env) {
			cfg := portfwd.Config{
				Port: portfwd.Port(env),
				Root: pid,
				Logf: func(format string, args ...any) { errW.WriteLine(fmt.Sprintf(format, args...)) },
			}
			if hooks.tune != nil {
				hooks.tune(&cfg)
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
		sigs.detach()
		code := exitCode(cmd, err)
		curPid.Store(0)
		forwarded := false
		if fwd != nil {
			forwarded = fwd.Forwarded()
			fwd.Stop() // $PORT is free again before anything else can try to bind it
		}

		// Self-heal: the shim held $PORT for an app that then failed at start-up. The usual cause is an app that opens a
		// helper port first and binds $PORT later than the forwarder's settle time: its bind fails with "address in
		// use". Start it once more without forwarding, so it can have $PORT.
		if !restarted && forwarded && code != 0 && time.Since(began) < window && sigs.endingSignal() == nil {
			restarted = true
			if lock != nil {
				// Nothing of the first run may still write while the second one starts.
				_ = syscall.Kill(-pid, syscall.SIGKILL)
			}
			errW.WriteLine(fmt.Sprintf("runtime-shim: the app exited with code %d after %s, while this shim was forwarding $PORT to its own port; "+
				"it may have tried to bind $PORT after the shim had taken it. Restarting it once with port forwarding off (%s=0): "+
				"the app must listen on $PORT itself (bind $PORT first, before any other port)", code, time.Since(began).Round(time.Millisecond), portfwd.EnabledVar))
			outW.Break()
			env = withoutForwarding(environ)
			continue
		}
		outW.Flush()
		errW.Flush()
		return code
	}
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
