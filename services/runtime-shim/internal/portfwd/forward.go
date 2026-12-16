package portfwd

import (
	"context"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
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
	// Interval between looks; Window is how long to keep looking.
	Interval, Window time.Duration
	// Logf receives one line when forwarding starts, and one when it can't.
	Logf func(format string, args ...any)
}

// stableLooks is how many consecutive looks must agree before the shim binds $PORT: an app that listens on a
// helper port first and on $PORT right after must not find $PORT taken.
const stableLooks = 3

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
	agree := 0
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
			agree = 0
			continue
		}
		if agree > 0 && last.Port == target.Port {
			agree++
		} else {
			agree = 1
		}
		last = target
		if agree < stableLooks {
			continue
		}
		forward(ctx, cfg, target)
		return
	}
}

// forward binds $PORT and serves it until ctx ends. A bind that fails (something listens there after all) is logged
// and given up on.
func forward(ctx context.Context, cfg Config, target Listener) {
	ln, err := net.Listen("tcp4", net.JoinHostPort("0.0.0.0", strconv.Itoa(cfg.Port)))
	if err != nil {
		cfg.Logf("runtime-shim: the app listens on %s, not $PORT (%d), and $PORT can't be bound: %v", target, cfg.Port, err)
		return
	}
	cfg.Logf("runtime-shim: the app listens on %s, not $PORT: forwarding 0.0.0.0:%d to it", target, cfg.Port)
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	Serve(ctx, ln, Targets(target))
}

// Serve accepts connections on ln and copies each to the first of targets that accepts it, until ln is closed.
func Serve(ctx context.Context, ln net.Listener, targets []string) {
	var wg sync.WaitGroup
	defer wg.Wait()
	for {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			pipe(ctx, c, targets)
		}()
	}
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
