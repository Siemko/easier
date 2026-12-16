package portfwd

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// EnabledVar switches the behaviour off when set to 0, false, off or no.
const EnabledVar = "EASIER_PORT_FORWARD"

// Enabled reports whether port forwarding is on (it is unless EASIER_PORT_FORWARD says otherwise).
func Enabled(environ []string) bool {
	for _, kv := range environ {
		if v, ok := strings.CutPrefix(kv, EnabledVar+"="); ok {
			switch strings.ToLower(strings.TrimSpace(v)) {
			case "0", "false", "off", "no":
				return false
			}
		}
	}
	return true
}

// Port returns the $PORT of an environment (default 8080, what the Lambda Web Adapter and the sidecar assume).
func Port(environ []string) int {
	for _, kv := range environ {
		if v, ok := strings.CutPrefix(kv, "PORT="); ok {
			if p, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && p > 0 && p < 65536 {
				return p
			}
		}
	}
	return 8080
}

const whyTaken = "something already listens on $PORT"

// Decide says where to forward $PORT to, from a snapshot: the one port the app's tree listens on, when it isn't port
// and nothing in the namespace listens on port. ok is false otherwise, with why describing the case.
func Decide(snap Snapshot, port int) (target Listener, ok bool, why string) {
	for _, l := range snap.All {
		if l.Port == port {
			return Listener{}, false, whyTaken
		}
	}
	var chosen *Listener
	ports := map[int]bool{}
	for i, l := range snap.Tree {
		ports[l.Port] = true
		// An IPv4 listener is the better target (an IPv6 one needs ::1 to work); otherwise the first seen.
		if chosen == nil || (chosen.IP.To4() == nil && l.Port == chosen.Port && l.IP.To4() != nil) {
			chosen = &snap.Tree[i]
		}
	}
	switch len(ports) {
	case 0:
		return Listener{}, false, "the app listens on no TCP port yet"
	case 1:
		return *chosen, true, ""
	default:
		return Listener{}, false, "the app listens on several ports"
	}
}

// Targets lists the addresses to try to reach a listener, best first: a wildcard address is reached on loopback.
func Targets(l Listener) []string {
	p := strconv.Itoa(l.Port)
	switch {
	case l.IP.IsUnspecified() && l.IP.To4() != nil:
		return []string{net.JoinHostPort("127.0.0.1", p)}
	case l.IP.IsUnspecified():
		return []string{net.JoinHostPort("::1", p), net.JoinHostPort("127.0.0.1", p)}
	default:
		return []string{net.JoinHostPort(l.IP.String(), p)}
	}
}

// Config of Start.
type Config struct {
	// Port is $PORT; Root the pid of the app (its tree is searched for sockets).
	Port int
	Root int
	// ProcRoot is /proc.
	ProcRoot string
	// Interval between looks; Window is how long to keep looking for a port to forward to.
	Interval, Window time.Duration
	// Settle is how long the app must have had exactly one listener, other than $PORT, with nothing on $PORT, before
	// the shim takes $PORT: an app that opens a helper port first and its real $PORT later must not find $PORT taken.
	Settle time.Duration
	// Logf receives one line when forwarding starts, one when it stops because the app's socket went away, and one
	// when it can't.
	Logf func(format string, args ...any)
}

// DefaultSettle is longer than an app's usual start-up between its first and its last listener, and shorter than the
// 10 s a Lambda function has to become ready.
const DefaultSettle = 3 * time.Second

// lostLooks is how many consecutive looks must miss the app's socket before forwarding stops.
const lostLooks = 2

// Start watches the app and, if it listens on its own port instead of $PORT, forwards $PORT to it. The returned stop
// ends the watch and the forwarder.
func Start(cfg Config) (stop func()) {
	if cfg.ProcRoot == "" {
		cfg.ProcRoot = "/proc"
	}
	if cfg.Interval <= 0 {
		cfg.Interval = 200 * time.Millisecond
	}
	if cfg.Window <= 0 {
		cfg.Window = 20 * time.Second
	}
	if cfg.Settle <= 0 {
		cfg.Settle = DefaultSettle
	}
	if cfg.Logf == nil {
		cfg.Logf = func(string, ...any) {}
	}
	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		watch(ctx, cfg)
	}()
	return func() {
		cancel()
		wg.Wait()
	}
}

func watch(ctx context.Context, cfg Config) {
	deadline := time.NewTimer(cfg.Window)
	defer deadline.Stop()
	tick := time.NewTicker(cfg.Interval)
	defer tick.Stop()
	var last Listener
	var since time.Time // when `last` was first seen as the only listener
	seen := false
	for {
		select {
		case <-ctx.Done():
			return
		case <-deadline.C:
			return
		case <-tick.C:
		}
		snap, err := Take(cfg.ProcRoot, cfg.Root)
		if err != nil {
			return // no /proc (not Linux): nothing to do
		}
		target, ok, why := Decide(snap, cfg.Port)
		if !ok {
			if why == whyTaken {
				return // the app (or something else) serves $PORT: leave it alone
			}
			seen = false
			continue
		}
		if !seen || !sameSocket(last, target) {
			last, since, seen = target, time.Now(), true
			continue
		}
		if time.Since(since) < cfg.Settle {
			continue
		}
		forward(ctx, cfg, target)
		return
	}
}

func sameSocket(a, b Listener) bool {
	return a.Port == b.Port && a.Inode == b.Inode && a.IP.Equal(b.IP)
}

// forward binds $PORT and serves it until ctx ends or the app's socket is gone. A bind that fails (something listens
// there after all) is logged and given up on.
func forward(ctx context.Context, cfg Config, target Listener) {
	ln, err := net.Listen("tcp4", net.JoinHostPort("0.0.0.0", strconv.Itoa(cfg.Port)))
	if err != nil {
		cfg.Logf("runtime-shim: the app listens on %s, not $PORT (%d), and $PORT can't be bound: %v", target, cfg.Port, err)
		return
	}
	cfg.Logf("runtime-shim: the app listens on %s, not $PORT: forwarding 0.0.0.0:%d to it (set %s=0 to turn this off)", target, cfg.Port, EnabledVar)

	var owned atomic.Bool
	owned.Store(true)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	// The forwarder only dials a socket the app's tree still holds: when it is gone (the app closed it, restarted, or
	// something else took the port) forwarding stops rather than sending clients to a stranger.
	go func() {
		tick := time.NewTicker(cfg.Interval)
		defer tick.Stop()
		misses := 0
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
			}
			snap, err := Take(cfg.ProcRoot, cfg.Root)
			if err != nil {
				continue
			}
			if holds(snap.Tree, target) {
				misses = 0
				continue
			}
			if misses++; misses < lostLooks {
				continue
			}
			owned.Store(false)
			cfg.Logf("runtime-shim: the app no longer listens on %s: stopped forwarding $PORT (%d)", target, cfg.Port)
			cancel()
			return
		}
	}()
	if err := serve(ctx, ln, Targets(target), owned.Load); err != nil && ctx.Err() == nil {
		cfg.Logf("runtime-shim: forwarding $PORT (%d) stopped: %v", cfg.Port, err)
	}
}

// holds reports whether the listener is still one of the app tree's: same address, port and socket.
func holds(tree []Listener, want Listener) bool {
	for _, l := range tree {
		if sameSocket(l, want) {
			return true
		}
	}
	return false
}

// Serve accepts connections on ln and copies each to the first of targets that accepts it, until ln is closed.
func Serve(ctx context.Context, ln net.Listener, targets []string) {
	_ = serve(ctx, ln, targets, nil)
}

// serve is Serve with a check made before each upstream dial: a connection is dropped when it says the targets are
// no longer the app's. It returns nil when ln was closed, and the accept error otherwise.
func serve(ctx context.Context, ln net.Listener, targets []string, allowed func() bool) error {
	var wg sync.WaitGroup
	defer wg.Wait()
	var delay time.Duration
	for {
		c, err := ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) || ctx.Err() != nil {
				return nil
			}
			// Like net/http: a temporary error (out of file descriptors, a connection reset before accept) is not the
			// end of the listener; back off and try again.
			if !temporary(err) {
				return err
			}
			if delay == 0 {
				delay = 5 * time.Millisecond
			} else if delay *= 2; delay > time.Second {
				delay = time.Second
			}
			select {
			case <-time.After(delay):
				continue
			case <-ctx.Done():
				return nil
			}
		}
		delay = 0
		wg.Add(1)
		go func() {
			defer wg.Done()
			if allowed != nil && !allowed() {
				c.Close()
				return
			}
			pipe(ctx, c, targets)
		}()
	}
}

func temporary(err error) bool {
	var t interface{ Temporary() bool }
	if errors.As(err, &t) && t.Temporary() {
		return true
	}
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

func pipe(ctx context.Context, client net.Conn, targets []string) {
	defer client.Close()
	var up net.Conn
	var err error
	for _, t := range targets {
		d := net.Dialer{Timeout: 5 * time.Second}
		if up, err = d.DialContext(ctx, "tcp", t); err == nil {
			break
		}
	}
	if up == nil {
		return
	}
	defer up.Close()
	// Ending the forwarder ends the connections too.
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = client.Close()
			_ = up.Close()
		case <-done:
		}
	}()
	var wg sync.WaitGroup
	wg.Add(2)
	go copyHalf(&wg, up, client)
	go copyHalf(&wg, client, up)
	wg.Wait()
}

// copyHalf copies src to dst, then half-closes dst so the other side sees the end of the stream.
func copyHalf(wg *sync.WaitGroup, dst, src net.Conn) {
	defer wg.Done()
	_, _ = io.Copy(dst, src)
	if cw, ok := dst.(interface{ CloseWrite() error }); ok {
		_ = cw.CloseWrite()
	} else {
		_ = dst.Close()
	}
}

// ProcAvailable reports whether procRoot has the TCP tables (it hasn't on macOS).
func ProcAvailable(procRoot string) bool {
	_, err := os.Stat(procRoot + "/net/tcp")
	return err == nil
}
