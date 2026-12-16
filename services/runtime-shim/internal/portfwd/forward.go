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
	// Recheck is how often an idle forwarder looks at whether the app still holds its socket (default Interval). Every
	// connection is checked as well, whatever this is.
	Recheck time.Duration
	// Logf receives one line when forwarding starts, one when it stops because the app's socket went away, and one
	// when it can't.
	Logf func(format string, args ...any)
}

// DefaultSettle is longer than an app's usual start-up between its first and its last listener, and shorter than the
// 10 s a Lambda function has to become ready.
const DefaultSettle = 3 * time.Second

// DefaultWindow is how long the first watch looks for a port to forward to (Config.Window).
const DefaultWindow = 20 * time.Second

// Watcher is a running Start.
type Watcher struct {
	cancel    context.CancelFunc
	wg        sync.WaitGroup
	forwarded atomic.Bool
}

// Stop ends the watch and the forwarder, and returns once $PORT is closed. It can be called more than once.
func (w *Watcher) Stop() {
	w.cancel()
	w.wg.Wait()
}

// Forwarded reports whether the shim has taken $PORT at any point since Start.
func (w *Watcher) Forwarded() bool { return w.forwarded.Load() }

// Start watches the app and, if it listens on its own port instead of $PORT, forwards $PORT to it. When the app closes
// that socket the forwarder stops and the watch starts over (with a fresh settle), so an app that later opens its port
// again is forwarded to again; the watch only ends when something listens on $PORT, the context ends (Stop), or there
// is no /proc.
func Start(cfg Config) *Watcher {
	if cfg.ProcRoot == "" {
		cfg.ProcRoot = "/proc"
	}
	if cfg.Interval <= 0 {
		cfg.Interval = 200 * time.Millisecond
	}
	if cfg.Window <= 0 {
		cfg.Window = DefaultWindow
	}
	if cfg.Settle <= 0 {
		cfg.Settle = DefaultSettle
	}
	if cfg.Recheck <= 0 {
		cfg.Recheck = cfg.Interval
	}
	if cfg.Logf == nil {
		cfg.Logf = func(string, ...any) {}
	}
	ctx, cancel := context.WithCancel(context.Background())
	w := &Watcher{cancel: cancel}
	w.wg.Add(1)
	go func() {
		defer w.wg.Done()
		watch(ctx, cfg, w)
	}()
	return w
}

func watch(ctx context.Context, cfg Config, w *Watcher) {
	// The first watch gives up after Window; after forwarding was lost the app may do anything, at any time, so that
	// one has no deadline (it still ends for good when something listens on $PORT).
	limited := true
	for {
		target, ok := waitForTarget(ctx, cfg, limited)
		if !ok {
			return
		}
		lost := forward(ctx, cfg, target, w)
		if !lost {
			return
		}
		limited = false
	}
}

// waitForTarget returns the listener to forward to once the app has settled on it.
func waitForTarget(ctx context.Context, cfg Config, limited bool) (Listener, bool) {
	var deadline <-chan time.Time
	if limited {
		t := time.NewTimer(cfg.Window)
		defer t.Stop()
		deadline = t.C
	}
	tick := time.NewTicker(cfg.Interval)
	defer tick.Stop()
	var last Listener
	var since time.Time // when `last` was first seen as the only listener
	seen := false
	for {
		select {
		case <-ctx.Done():
			return Listener{}, false
		case <-deadline:
			return Listener{}, false
		case <-tick.C:
		}
		snap, err := Take(cfg.ProcRoot, cfg.Root)
		if err != nil {
			return Listener{}, false // no /proc (not Linux): nothing to do
		}
		target, ok, why := Decide(snap, cfg.Port)
		if !ok {
			if why == whyTaken {
				return Listener{}, false // the app (or something else) serves $PORT: leave it alone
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
		return target, true
	}
}

func sameSocket(a, b Listener) bool {
	return a.Port == b.Port && a.Inode == b.Inode && a.IP.Equal(b.IP)
}

// owner answers, from /proc, whether the target is still a socket of the app's process tree. A connection is checked
// with one readlink: the process and descriptor that held the target's socket at the last look must still have exactly
// that socket open (a socket's inode never changes and is not reused while the socket lives, so a closed or replaced
// socket can't pass). Only when that fails is the whole tree read again (every /proc/<pid>/fd of it, and the TCP
// tables), to find the socket where it moved to, or to find that it is gone. The idle check reads the whole tree on its
// own schedule, off the connections' path.
type owner struct {
	cfg    Config
	target Listener
	mu     sync.Mutex
	ref    *SocketRef // where the tree held the target at the last look
}

// holds reports whether the app's tree holds the target. full forces the look at the whole tree. known is false when
// /proc could not be read.
func (o *owner) holds(full bool) (held, known bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if !full && o.ref != nil && o.ref.Open(o.cfg.ProcRoot, o.target.Inode) {
		return true, true
	}
	snap, err := Take(o.cfg.ProcRoot, o.cfg.Root)
	if err != nil {
		return false, false
	}
	if !holdsSocket(snap.Tree, o.target) {
		o.ref = nil
		return false, true
	}
	ref := snap.Refs[o.target.Inode]
	o.ref = &ref
	return true, true
}

// forward binds $PORT and serves it until ctx ends or the app's socket is gone. It reports whether the socket was lost
// (the watch should start over). A bind that fails (something listens there after all) is logged and given up on.
func forward(ctx context.Context, cfg Config, target Listener, w *Watcher) (lost bool) {
	ln, err := net.Listen("tcp4", net.JoinHostPort("0.0.0.0", strconv.Itoa(cfg.Port)))
	if err != nil {
		cfg.Logf("runtime-shim: the app listens on %s, not $PORT (%d), and $PORT can't be bound: %v", target, cfg.Port, err)
		return false
	}
	w.forwarded.Store(true)
	cfg.Logf("runtime-shim: the app listens on %s, not $PORT: forwarding 0.0.0.0:%d to it (set %s=0 to turn this off)", target, cfg.Port, EnabledVar)

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()

	// The forwarder only reaches a socket the app's tree holds. Every connection is checked before the shim dials and
	// again once the dial succeeded (before a byte is copied): a readlink that the app still has its socket open, which
	// is cheap (see owner); and an idle forwarder reads the whole tree every Recheck. When the socket is gone (the app
	// closed it, restarted, or something else took the port) forwarding stops and the client is dropped, rather than
	// sending anyone to a stranger.
	own := &owner{cfg: cfg, target: target}
	var lostOnce sync.Once
	var lostFlag atomic.Bool
	lose := func() {
		lostOnce.Do(func() {
			lostFlag.Store(true)
			cfg.Logf("runtime-shim: the app no longer listens on %s: stopped forwarding $PORT (%d)", target, cfg.Port)
			cancel()
		})
	}
	// verify is true when the app still holds the target. A miss is confirmed by a fresh look at the whole tree before
	// forwarding is given up.
	verify := func(full bool) bool {
		held, known := own.holds(full)
		if held || !known {
			return held // not known: this connection is refused, forwarding goes on
		}
		if held, known = own.holds(true); held || !known {
			return held
		}
		lose()
		return false
	}
	go func() {
		tick := time.NewTicker(cfg.Recheck)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
			}
			verify(true)
		}
	}()
	if err := serve(ctx, ln, Targets(target), func() bool { return verify(false) }); err != nil && ctx.Err() == nil {
		cfg.Logf("runtime-shim: forwarding $PORT (%d) stopped: %v", cfg.Port, err)
	}
	return lostFlag.Load()
}

// holdsSocket reports whether the listener is one of the tree's: same address, port and socket.
func holdsSocket(tree []Listener, want Listener) bool {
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

// serve is Serve with an ownership check around each upstream dial: verify says whether the targets are the app's, and a
// connection is dropped when it says no. It returns nil when ln was closed, and the accept error otherwise.
func serve(ctx context.Context, ln net.Listener, targets []string, verify func() bool) error {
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
			pipe(ctx, c, targets, verify)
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

func pipe(ctx context.Context, client net.Conn, targets []string, verify func() bool) {
	defer client.Close()
	// Before the dial: don't even connect to a stranger.
	if verify != nil && !verify() {
		return
	}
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
	// After it: a socket that is still open now was open when the connection was made, so whoever accepted it was the
	// app's. Nothing has been sent to it yet.
	if verify != nil && !verify() {
		return
	}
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
