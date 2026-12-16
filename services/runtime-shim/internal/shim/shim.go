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
func Run(argv []string, environ []string, stdin io.Reader, stdout, stderr io.Writer, signals <-chan os.Signal) int {
	return runApp(argv, environ, stdin, stdout, stderr, signals, lockHooks{clock: writerlock.RealClock{}})
}

// lockHooks let tests drive the writer lock's clock and heartbeat, and observe how the shim ends.
type lockHooks struct {
	clock writerlock.Clock
	// beat wraps the lock's heartbeat when set.
	beat func(lock func(time.Time) error) func(time.Time) error
	// exit ends the process once the watchdog killed the app (default os.Exit).
	exit func(code int)
	// released is called after the lock was released normally.
	released func()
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

	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Env = environ
	cmd.Stdin = stdin
	cmd.Stdout = outW
	cmd.Stderr = errW
	// Bounds Wait if a grandchild keeps the output pipes open after the app exits.
	cmd.WaitDelay = 5 * time.Second
	if lock != nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	}
	if err := cmd.Start(); err != nil {
		fmt.Fprintf(stderr, "runtime-shim: cannot start %s: %v\n", argv[0], err)
		return 127
	}
	if lock != nil {
		beat := lock.Beat
		if hooks.beat != nil {
			beat = hooks.beat(beat)
		}
		pid := cmd.Process.Pid
		exit := hooks.exit
		if exit == nil {
			exit = os.Exit
		}
		stop := writerlock.Watch(lockCfg, hooks.clock, beat, func(err error) {
			fatal.Store(true)
			fmt.Fprintf(stderr, "runtime-shim: %v; killing the app\n", err)
			_ = syscall.Kill(-pid, syscall.SIGKILL)
			// Exit now: waiting for the app (it may be stuck in the file system) or closing the lock could block.
			exit(128 + int(syscall.SIGKILL))
		})
		defer stop()
	}

	// An app that ignores $PORT (a hard-coded app.listen(3000)) is served anyway: see package portfwd.
	if portfwd.Enabled(environ) && portfwd.ProcAvailable("/proc") {
		stopForward := portfwd.Start(portfwd.Config{
			Port: portfwd.Port(environ),
			Root: cmd.Process.Pid,
			Logf: func(format string, args ...any) { errW.WriteLine(fmt.Sprintf(format, args...)) },
		})
		defer stopForward()
	}

	done := make(chan struct{})
	go func() {
		for {
			select {
			case sig := <-signals:
				_ = cmd.Process.Signal(sig)
			case <-done:
				return
			}
		}
	}()
	err = cmd.Wait()
	close(done)
	outW.Flush()
	errW.Flush()
	return exitCode(cmd, err)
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
	if len(w.buf) > 0 {
		_ = w.emit(append(w.buf, '\n'))
		w.buf = w.buf[:0]
	}
	_ = w.emit([]byte(s + "\n"))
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
