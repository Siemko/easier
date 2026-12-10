// Package writerlock keeps at most one cooperating app process writing an app's data directory: an exclusive fcntl
// lock on a file in it, a heartbeat written and fsynced through the lock's descriptor, and a watchdog that stops the
// app when heartbeats stop completing (EFS is mounted `hard`, so a partitioned client blocks instead of failing).
package writerlock

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Version of the lock file format written by this shim. Readers ignore unknown fields and versions.
const Version = 1

const (
	PathVar    = "EASIER_WRITER_LOCK"
	TimeoutVar = "EASIER_WRITER_LOCK_TIMEOUT"
	StallVar   = "EASIER_WRITER_LOCK_STALL"

	DefaultTimeout   = 120 * time.Second
	DefaultStall     = 30 * time.Second
	DefaultHeartbeat = 10 * time.Second
)

// ErrTimeout means another process held the lock for the whole acquire timeout.
var ErrTimeout = errors.New("timed out waiting for the writer lock")

// ErrStalled means no heartbeat completed within the stall threshold.
var ErrStalled = errors.New("writer lock heartbeat stalled")

// Config of the writer lock; a zero Path disables it.
type Config struct {
	Path      string
	Timeout   time.Duration
	Stall     time.Duration
	Heartbeat time.Duration
	// Task identifies the holder in the lock file (diagnostics only).
	Task string
}

// ConfigFromEnv reads EASIER_WRITER_LOCK, EASIER_WRITER_LOCK_TIMEOUT and EASIER_WRITER_LOCK_STALL. Durations are whole
// seconds ("30") or Go durations ("30s").
func ConfigFromEnv(environ []string) (Config, error) {
	env := map[string]string{}
	for _, kv := range environ {
		if k, v, ok := strings.Cut(kv, "="); ok {
			env[k] = v
		}
	}
	cfg := Config{Path: env[PathVar], Timeout: DefaultTimeout, Stall: DefaultStall, Heartbeat: DefaultHeartbeat}
	if cfg.Path == "" {
		return Config{}, nil
	}
	if !filepath.IsAbs(cfg.Path) {
		return Config{}, fmt.Errorf("%s must be an absolute path", PathVar)
	}
	var err error
	if cfg.Timeout, err = duration(env, TimeoutVar, DefaultTimeout); err != nil {
		return Config{}, err
	}
	if cfg.Stall, err = duration(env, StallVar, DefaultStall); err != nil {
		return Config{}, err
	}
	if cfg.Stall <= cfg.Heartbeat {
		return Config{}, fmt.Errorf("%s must be longer than the %s heartbeat interval", StallVar, cfg.Heartbeat)
	}
	cfg.Task, _ = os.Hostname()
	return cfg, nil
}

func duration(env map[string]string, key string, def time.Duration) (time.Duration, error) {
	raw := strings.TrimSpace(env[key])
	if raw == "" {
		return def, nil
	}
	if n, err := strconv.Atoi(raw); err == nil && n > 0 {
		return time.Duration(n) * time.Second, nil
	}
	if d, err := time.ParseDuration(raw); err == nil && d > 0 {
		return d, nil
	}
	return 0, fmt.Errorf("%s must be a positive number of seconds or a duration like 30s", key)
}

// Holder is the content of a version-1 lock file.
type Holder struct {
	V    int    `json:"v"`
	Task string `json:"task"`
	// HB is the time of the last completed heartbeat (Unix seconds).
	HB int64 `json:"hb"`
}

// ParseHolder reads a lock file; ok is false for empty, malformed or other-version content (which is never an
// error: the lock, not the content, decides who writes).
func ParseHolder(data []byte) (Holder, bool) {
	var h Holder
	if err := json.Unmarshal(data, &h); err != nil || h.V != Version {
		return Holder{}, false
	}
	return h, true
}

// Clock is the time source (faked in tests).
type Clock interface {
	Now() time.Time
	After(d time.Duration) <-chan time.Time
}

// RealClock is the wall clock.
type RealClock struct{}

func (RealClock) Now() time.Time                         { return time.Now() }
func (RealClock) After(d time.Duration) <-chan time.Time { return time.After(d) }

// Lock is a held writer lock. The fcntl lock is released when the process exits or Release closes the file; never
// open the file a second time in this process (closing any descriptor of it drops the lock).
type Lock struct {
	f   *os.File
	cfg Config
}

const pollInterval = 500 * time.Millisecond

// Acquire takes the lock, waiting up to cfg.Timeout while another process holds it, and writes the first heartbeat.
func Acquire(cfg Config, clock Clock, log io.Writer) (*Lock, error) {
	if err := os.MkdirAll(filepath.Dir(cfg.Path), 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(cfg.Path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	deadline := clock.Now().Add(cfg.Timeout)
	for logged := false; ; {
		err := syscall.FcntlFlock(f.Fd(), syscall.F_SETLK, &syscall.Flock_t{Type: syscall.F_WRLCK})
		if err == nil {
			break
		}
		if !errors.Is(err, syscall.EAGAIN) && !errors.Is(err, syscall.EACCES) {
			_ = f.Close()
			return nil, fmt.Errorf("locking %s: %w", cfg.Path, err)
		}
		if !logged {
			logged = true
			fmt.Fprintf(log, "runtime-shim: another process holds the writer lock %s%s; waiting up to %s\n",
				cfg.Path, describeHolder(f, clock.Now()), cfg.Timeout)
		}
		if !clock.Now().Before(deadline) {
			_ = f.Close()
			return nil, ErrTimeout
		}
		<-clock.After(pollInterval)
	}
	l := &Lock{f: f, cfg: cfg}
	if err := l.Beat(clock.Now()); err != nil {
		l.Release()
		return nil, fmt.Errorf("writing the writer lock: %w", err)
	}
	return l, nil
}

func describeHolder(f *os.File, now time.Time) string {
	buf := make([]byte, 4096)
	n, _ := f.ReadAt(buf, 0)
	h, ok := ParseHolder(buf[:n])
	if !ok {
		return ""
	}
	return fmt.Sprintf(" (task %q, last heartbeat %s ago)", h.Task, now.Sub(time.Unix(h.HB, 0)).Round(time.Second))
}

// Beat records a heartbeat: rewrite and fsync the lock file through the locked descriptor.
func (l *Lock) Beat(now time.Time) error {
	data, _ := json.Marshal(Holder{V: Version, Task: l.cfg.Task, HB: now.Unix()})
	if _, err := l.f.WriteAt(data, 0); err != nil {
		return err
	}
	if err := l.f.Truncate(int64(len(data))); err != nil {
		return err
	}
	return l.f.Sync()
}

// Release drops the lock.
func (l *Lock) Release() { _ = l.f.Close() }

// Fatal reports whether a heartbeat error means the lock may be lost (the shim stops the app at once).
func Fatal(err error) bool { return errors.Is(err, syscall.EIO) || errors.Is(err, syscall.ENOLCK) }

const watchdogInterval = time.Second

// Watch beats every cfg.Heartbeat and, independently, checks every second that a heartbeat completed within
// cfg.Stall; a blocked beat can't hold up the check. onFatal is called at most once: with ErrStalled, or with a Fatal
// heartbeat error. Other heartbeat errors only mean that heartbeat didn't complete. Stop ends both loops.
func Watch(cfg Config, clock Clock, beat func(time.Time) error, onFatal func(error)) (stop func()) {
	done := make(chan struct{})
	var (
		mu   sync.Mutex
		last = clock.Now()
		once sync.Once
	)
	fail := func(err error) { once.Do(func() { onFatal(err) }) }
	go func() {
		for {
			select {
			case <-done:
				return
			case <-clock.After(cfg.Heartbeat):
			}
			err := beat(clock.Now())
			if err == nil {
				mu.Lock()
				last = clock.Now()
				mu.Unlock()
				continue
			}
			if Fatal(err) {
				fail(fmt.Errorf("writer lock heartbeat: %w", err))
				return
			}
		}
	}()
	go func() {
		for {
			select {
			case <-done:
				return
			case <-clock.After(watchdogInterval):
			}
			mu.Lock()
			since := clock.Now().Sub(last)
			mu.Unlock()
			if since > cfg.Stall {
				fail(fmt.Errorf("%w: none completed for %s", ErrStalled, since.Round(time.Second)))
				return
			}
		}
	}()
	var stopOnce sync.Once
	return func() { stopOnce.Do(func() { close(done) }) }
}
