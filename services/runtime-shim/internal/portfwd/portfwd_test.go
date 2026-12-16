package portfwd

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const tcpHeader = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"

const tcp4Fixture = tcpHeader +
	// 127.0.0.1:9001 (the Lambda runtime API), inode 100
	"   0: 0100007F:2329 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 100 1 0000000000000000 100 0 0 10 0\n" +
	// 0.0.0.0:3000, inode 200
	"   1: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 200 1 0000000000000000 100 0 0 10 0\n" +
	// 127.0.0.1:5000 established (not a listener)
	"   2: 0100007F:1388 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 300 1 0000000000000000 100 0 0 10 0\n" +
	// 10.1.2.3:8088, inode 400
	"   3: 0302010A:1F98 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 400 1 0000000000000000 100 0 0 10 0\n"

const tcp6Fixture = tcpHeader +
	// :::8000, inode 500
	"   0: 00000000000000000000000000000000:1F40 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 500 1 0000000000000000 100 0 0 10 0\n" +
	// ::1:5000, inode 600
	"   1: 00000000000000000000000001000000:1388 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 600 1 0000000000000000 100 0 0 10 0\n" +
	// ::ffff:127.0.0.1:7000, inode 700
	"   2: 0000000000000000FFFF00000100007F:1B58 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 700 1 0000000000000000 100 0 0 10 0\n"

func TestParseTable(t *testing.T) {
	got, err := ParseTable(strings.NewReader(tcp4Fixture), false)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"127.0.0.1:9001/100", "0.0.0.0:3000/200", "10.1.2.3:8088/400"}
	if s := render(got); !reflect.DeepEqual(s, want) {
		t.Fatalf("tcp = %v, want %v", s, want)
	}
	got, err = ParseTable(strings.NewReader(tcp6Fixture), true)
	if err != nil {
		t.Fatal(err)
	}
	want = []string{"[::]:8000/500", "[::1]:5000/600", "127.0.0.1:7000/700"}
	if s := render(got); !reflect.DeepEqual(s, want) {
		t.Fatalf("tcp6 = %v, want %v", s, want)
	}
}

func render(ls []Listener) []string {
	var out []string
	for _, l := range ls {
		out = append(out, fmt.Sprintf("%s/%d", l, l.Inode))
	}
	return out
}

func TestParseTableRejectsGarbage(t *testing.T) {
	for _, tc := range []struct {
		row     string
		wantErr bool
	}{
		{"0: 0100007F 00000000:0000 0A 0:0 0:0 0 0 0 1 1\n", true},                            // no port
		{"0: 0100007F:ZZZZ 00000000:0000 0A 0:0 0:0 0 0 0 1 1\n", true},                       // port not hex
		{"0: 0100:1F90 00000000:0000 0A 0:0 0:0 0 0 0 1 1\n", true},                           // short address
		{"0: 0100007F:1F90 00000000:0000 0A 0:0 0:0 0 0 0 nope 1\n", true},                    // inode
		{"0: 0100007F:1F90 00000000:0000 0A 0:0 0:0 0 0 0 99999999999999999999999 1\n", true}, // inode overflow
		{"0: 0100007F:1F90 00000000:0000 0A 0:0\n", false},                                    // short row: skipped
		{"0: garbage garbage 01 0:0 0:0 0 0 0 nope 1\n", false},                               // not listening: never parsed
	} {
		_, err := ParseTable(strings.NewReader(tcpHeader+tc.row), false)
		if (err != nil) != tc.wantErr {
			t.Errorf("row %q: err = %v, wantErr %v", tc.row, err, tc.wantErr)
		}
	}
}

// fakeProc builds a /proc: processes (pid -> ppid, comm, socket inodes) and the two tcp tables.
type fakeProc struct {
	root string
}

func newFakeProc(t *testing.T, tcp4, tcp6 string) *fakeProc {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "net"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "net", "tcp"), []byte(tcp4), 0o644); err != nil {
		t.Fatal(err)
	}
	if tcp6 != "" {
		if err := os.WriteFile(filepath.Join(root, "net", "tcp6"), []byte(tcp6), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return &fakeProc{root: root}
}

func (p *fakeProc) process(t *testing.T, pid, ppid int, comm string, inodes ...uint64) {
	t.Helper()
	dir := filepath.Join(p.root, strconv.Itoa(pid))
	if err := os.MkdirAll(filepath.Join(dir, "fd"), 0o755); err != nil {
		t.Fatal(err)
	}
	stat := fmt.Sprintf("%d (%s) S %d %d 0 0 -1 0\n", pid, comm, ppid, pid)
	if err := os.WriteFile(filepath.Join(dir, "stat"), []byte(stat), 0o644); err != nil {
		t.Fatal(err)
	}
	for i, ino := range inodes {
		if err := os.Symlink(fmt.Sprintf("socket:[%d]", ino), filepath.Join(dir, "fd", strconv.Itoa(10+i))); err != nil {
			t.Fatal(err)
		}
	}
	// A non-socket fd.
	_ = os.Symlink("/dev/null", filepath.Join(dir, "fd", "0"))
}

func TestTakeOnlyReportsTheAppsTree(t *testing.T) {
	p := newFakeProc(t, tcp4Fixture, tcp6Fixture)
	p.process(t, 1, 0, "init")
	p.process(t, 10, 1, "runtime-shim", 100) // the shim's own parent side, not in the tree below
	p.process(t, 20, 10, "sh -c (x)", 999)   // the app root: comm with spaces and parentheses
	p.process(t, 21, 20, "node", 200)        // child listens on 0.0.0.0:3000
	p.process(t, 22, 21, "worker", 600)      // grandchild holds ::1:5000
	p.process(t, 30, 1, "sidecar", 400)      // another process: 10.1.2.3:8088

	snap, err := Take(p.root, 20)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := render(snap.Tree), []string{"0.0.0.0:3000/200", "[::1]:5000/600"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("tree = %v, want %v", got, want)
	}
	if len(snap.All) != 6 {
		t.Fatalf("all = %v", render(snap.All))
	}
	if got := Tree(p.root, 20); !reflect.DeepEqual(got, []int{20, 21, 22}) {
		t.Fatalf("tree pids = %v", got)
	}
}

func TestTakeWithoutIPv6AndWithoutProc(t *testing.T) {
	p := newFakeProc(t, tcp4Fixture, "")
	p.process(t, 20, 1, "app", 200)
	snap, err := Take(p.root, 20)
	if err != nil || len(snap.Tree) != 1 || snap.Tree[0].Port != 3000 {
		t.Fatalf("snap=%+v err=%v", snap, err)
	}
	if _, err := Take(filepath.Join(t.TempDir(), "nope"), 1); err == nil {
		t.Fatal("want an error without a /proc")
	}
}

func l(ip string, port int) Listener { return Listener{IP: net.ParseIP(ip), Port: port} }

func TestDecide(t *testing.T) {
	tests := []struct {
		name string
		snap Snapshot
		want string // "" = no forwarding
		why  string
	}{
		{"app listens elsewhere", Snapshot{All: []Listener{l("127.0.0.1", 9001), l("0.0.0.0", 3000)}, Tree: []Listener{l("0.0.0.0", 3000)}}, "0.0.0.0:3000", ""},
		{"dual stack counts once, ipv4 preferred", Snapshot{
			All:  []Listener{l("::", 3000), l("0.0.0.0", 3000)},
			Tree: []Listener{l("::", 3000), l("0.0.0.0", 3000)},
		}, "0.0.0.0:3000", ""},
		{"app on $PORT already", Snapshot{All: []Listener{l("0.0.0.0", 8080)}, Tree: []Listener{l("0.0.0.0", 8080)}}, "", whyTaken},
		{"someone else on $PORT", Snapshot{All: []Listener{l("127.0.0.1", 8080), l("0.0.0.0", 3000)}, Tree: []Listener{l("0.0.0.0", 3000)}}, "", whyTaken},
		{"two ports", Snapshot{All: []Listener{l("0.0.0.0", 3000), l("0.0.0.0", 3001)}, Tree: []Listener{l("0.0.0.0", 3000), l("0.0.0.0", 3001)}}, "", "several"},
		{"nothing yet", Snapshot{All: []Listener{l("127.0.0.1", 9001)}}, "", "no TCP port"},
		{"other processes' ports are not the app's", Snapshot{All: []Listener{l("127.0.0.1", 9001), l("10.0.0.1", 8088)}}, "", "no TCP port"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok, why := Decide(tc.snap, 8080)
			if tc.want == "" {
				if ok || !strings.Contains(why, tc.why) {
					t.Fatalf("ok=%v why=%q, want none containing %q", ok, why, tc.why)
				}
				return
			}
			if !ok || got.String() != tc.want {
				t.Fatalf("got %v ok=%v, want %s", got, ok, tc.want)
			}
		})
	}
}

func TestTargets(t *testing.T) {
	for in, want := range map[string][]string{
		"0.0.0.0:3000":   {"127.0.0.1:3000"},
		"127.0.0.1:5000": {"127.0.0.1:5000"},
		"[::]:8000":      {"[::1]:8000", "127.0.0.1:8000"},
		"[::1]:5000":     {"[::1]:5000"},
		"10.1.2.3:8088":  {"10.1.2.3:8088"},
	} {
		host, port, _ := net.SplitHostPort(in)
		p, _ := strconv.Atoi(port)
		if got := Targets(Listener{IP: net.ParseIP(host), Port: p}); !reflect.DeepEqual(got, want) {
			t.Errorf("Targets(%s) = %v, want %v", in, got, want)
		}
	}
}

func TestEnabledAndPort(t *testing.T) {
	for _, tc := range []struct {
		env     []string
		enabled bool
		port    int
	}{
		{nil, true, 8080},
		{[]string{"EASIER_PORT_FORWARD=0", "PORT=9000"}, false, 9000},
		{[]string{"EASIER_PORT_FORWARD=off"}, false, 8080},
		{[]string{"EASIER_PORT_FORWARD=False"}, false, 8080},
		{[]string{"EASIER_PORT_FORWARD=1", "PORT=abc"}, true, 8080},
		{[]string{"PORT=70000"}, true, 8080},
	} {
		if got := Enabled(tc.env); got != tc.enabled {
			t.Errorf("Enabled(%v) = %v", tc.env, got)
		}
		if got := Port(tc.env); got != tc.port {
			t.Errorf("Port(%v) = %d", tc.env, got)
		}
	}
}

// echoServer listens on addr and answers each connection with "echo:" + what it read until EOF.
func echoServer(t *testing.T, addr string) net.Listener {
	t.Helper()
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Skipf("cannot listen on %s: %v", addr, err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				b, _ := io.ReadAll(c)
				_, _ = c.Write(append([]byte("echo:"), b...))
			}()
		}
	}()
	return ln
}

func freePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port
}

func roundTrip(t *testing.T, addr, msg string) string {
	t.Helper()
	c, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := c.Write([]byte(msg)); err != nil {
		t.Fatal(err)
	}
	if err := c.(*net.TCPConn).CloseWrite(); err != nil {
		t.Fatal(err)
	}
	b, err := io.ReadAll(c)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestServeForwardsBothWaysAndHalfCloses(t *testing.T) {
	backend := echoServer(t, "127.0.0.1:0")
	front, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { Serve(ctx, front, []string{backend.Addr().String()}); close(done) }()

	var wg sync.WaitGroup
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			msg := strings.Repeat("x", 200000) + strconv.Itoa(i)
			if got := roundTrip(t, front.Addr().String(), msg); got != "echo:"+msg {
				t.Errorf("round trip %d: got %d bytes", i, len(got))
			}
		}()
	}
	wg.Wait()
	cancel()
	front.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Serve did not return")
	}
}

func TestServeTriesNextTargetAndDropsWhenNoneAnswers(t *testing.T) {
	backend := echoServer(t, "127.0.0.1:0")
	dead := freePort(t)
	front, _ := net.Listen("tcp4", "127.0.0.1:0")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go Serve(ctx, front, []string{fmt.Sprintf("127.0.0.1:%d", dead), backend.Addr().String()})
	if got := roundTrip(t, front.Addr().String(), "hi"); got != "echo:hi" {
		t.Fatalf("got %q", got)
	}
	front2, _ := net.Listen("tcp4", "127.0.0.1:0")
	go Serve(ctx, front2, []string{fmt.Sprintf("127.0.0.1:%d", dead)})
	c, err := net.Dial("tcp", front2.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	// Dropped: EOF or a reset, never data (and not a timeout).
	if b, err := io.ReadAll(c); len(b) != 0 || (err != nil && !strings.Contains(err.Error(), "reset")) {
		t.Fatalf("got %q, %v; want the connection dropped", b, err)
	}
}

// startFixture is an app listening on a real loopback port, presented to Start through a fake /proc.
func startFixture(t *testing.T, appPort int, extraRows string) (*fakeProc, int) {
	t.Helper()
	row := func(port int, inode int) string {
		return fmt.Sprintf("   0: 0100007F:%04X 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 %d 1 0\n", port, inode)
	}
	p := newFakeProc(t, tcpHeader+row(appPort, 4242)+row(9001, 100)+extraRows, "")
	p.process(t, 50, 1, "app", 4242)
	p.process(t, 60, 1, "runtime-api", 100)
	return p, 50
}

type logs struct {
	mu    sync.Mutex
	lines []string
}

func (l *logs) logf(f string, a ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lines = append(l.lines, fmt.Sprintf(f, a...))
}

func (l *logs) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.Join(l.lines, "\n")
}

func TestStartForwardsPortToTheAppsOwnPort(t *testing.T) {
	backend := echoServer(t, "127.0.0.1:0")
	appPort := backend.Addr().(*net.TCPAddr).Port
	p, root := startFixture(t, appPort, "")
	port := freePort(t)
	var lg logs
	stop := startStop(Config{Port: port, Root: root, ProcRoot: p.root, Interval: 10 * time.Millisecond, Settle: 30 * time.Millisecond, Window: 5 * time.Second, Logf: lg.logf})
	defer stop()

	addr := fmt.Sprintf("127.0.0.1:%d", port)
	deadline := time.Now().Add(5 * time.Second)
	for {
		c, err := net.DialTimeout("tcp", addr, 100*time.Millisecond)
		if err == nil {
			c.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("nothing forwarded on %s: %v", addr, err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if got := roundTrip(t, addr, "ping"); got != "echo:ping" {
		t.Fatalf("got %q", got)
	}
	if out := lg.String(); !strings.Contains(out, fmt.Sprintf("forwarding 0.0.0.0:%d", port)) || !strings.Contains(out, "EASIER_PORT_FORWARD=0") || strings.Count(out, "\n") != 0 {
		t.Fatalf("log = %q, want exactly the forwarding line", out)
	}
	stop()
	if c, err := net.DialTimeout("tcp", addr, 200*time.Millisecond); err == nil {
		c.Close()
		t.Fatal("the forwarder still listens after stop")
	}
}

func TestStartLeavesAnAppThatServesPortAlone(t *testing.T) {
	// The app listens on a port, and so does something (the app itself, later) on $PORT.
	backend := echoServer(t, "127.0.0.1:0")
	taken := echoServer(t, "127.0.0.1:0")
	port := taken.Addr().(*net.TCPAddr).Port
	extra := fmt.Sprintf("   1: 0100007F:%04X 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 7 1 0\n", port)
	p, root := startFixture(t, backend.Addr().(*net.TCPAddr).Port, extra)
	var lg logs
	stop := startStop(Config{Port: port, Root: root, ProcRoot: p.root, Interval: 10 * time.Millisecond, Settle: 30 * time.Millisecond, Window: 300 * time.Millisecond, Logf: lg.logf})
	time.Sleep(400 * time.Millisecond)
	stop()
	if lg.String() != "" {
		t.Fatalf("logged %q", lg.String())
	}
	// $PORT still reaches `taken`, not a forwarder.
	if got := roundTrip(t, taken.Addr().String(), "a"); got != "echo:a" {
		t.Fatalf("got %q", got)
	}
}

func TestStartLogsAndCarriesOnWhenPortCannotBeBound(t *testing.T) {
	// The table says nothing listens on $PORT, but the bind fails: something started listening in between.
	backend := echoServer(t, "127.0.0.1:0")
	squatter := echoServer(t, "0.0.0.0:0")
	port := squatter.Addr().(*net.TCPAddr).Port
	p, root := startFixture(t, backend.Addr().(*net.TCPAddr).Port, "")
	var lg logs
	stop := startStop(Config{Port: port, Root: root, ProcRoot: p.root, Interval: 10 * time.Millisecond, Settle: 30 * time.Millisecond, Window: 2 * time.Second, Logf: lg.logf})
	defer stop()
	deadline := time.Now().Add(3 * time.Second)
	for !strings.Contains(lg.String(), "can't be bound") {
		if time.Now().After(deadline) {
			t.Fatalf("log = %q", lg.String())
		}
		time.Sleep(10 * time.Millisecond)
	}
	if got := roundTrip(t, squatter.Addr().String(), "a"); got != "echo:a" {
		t.Fatalf("the squatter lost its port: %q", got)
	}
}

func TestStartWaitsForTheAppToSettle(t *testing.T) {
	// The app first listens on a helper port only; a second port appears within the settling time, so no forwarding.
	backend := echoServer(t, "127.0.0.1:0")
	port := freePort(t)
	p, root := startFixture(t, backend.Addr().(*net.TCPAddr).Port, "")
	var lg logs
	stop := startStop(Config{Port: port, Root: root, ProcRoot: p.root, Interval: 20 * time.Millisecond, Settle: 200 * time.Millisecond, Window: time.Second, Logf: lg.logf})
	defer stop()
	time.Sleep(60 * time.Millisecond)
	// The app opens a second listener (inode 4243).
	row := fmt.Sprintf("   5: 00000000:%04X 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4243 1 0\n", freePort(t))
	f, err := os.OpenFile(filepath.Join(p.root, "net", "tcp"), os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(row)
	f.Close()
	if err := os.Symlink("socket:[4243]", filepath.Join(p.root, "50", "fd", "30")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1200 * time.Millisecond)
	if lg.String() != "" {
		t.Fatalf("forwarded although the app listens on two ports: %q", lg.String())
	}
}

func TestStartWithoutProcDoesNothing(t *testing.T) {
	var lg logs
	stop := startStop(Config{Port: freePort(t), Root: 1, ProcRoot: filepath.Join(t.TempDir(), "none"), Interval: 5 * time.Millisecond, Logf: lg.logf})
	time.Sleep(50 * time.Millisecond)
	stop()
	if lg.String() != "" {
		t.Fatalf("logged %q", lg.String())
	}
}

func TestDefaultSettleIsLongEnoughForALateBinder(t *testing.T) {
	// The Lambda init budget is 10 s: settle for at least 3 s, well under it.
	if DefaultSettle < 3*time.Second || DefaultSettle >= 10*time.Second {
		t.Fatalf("DefaultSettle = %v", DefaultSettle)
	}
}

// rewriteTable replaces the IPv4 table of a fake /proc.
func rewriteTable(t *testing.T, p *fakeProc, rows string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(p.root, "net", "tcp"), []byte(tcpHeader+rows), 0o644); err != nil {
		t.Fatal(err)
	}
}

func listenRow(sl, port, inode int) string {
	return fmt.Sprintf("   %d: 0100007F:%04X 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 %d 1 0\n", sl, port, inode)
}

func TestStartDoesNotStealPortFromAnAppThatBindsItLate(t *testing.T) {
	// A helper port first, $PORT a little later (here 300 ms into a 600 ms settle: the 2 s / 3 s case, scaled).
	helper := echoServer(t, "127.0.0.1:0")
	port := freePort(t)
	p, root := startFixture(t, helper.Addr().(*net.TCPAddr).Port, "")
	var lg logs
	stop := startStop(Config{Port: port, Root: root, ProcRoot: p.root, Interval: 10 * time.Millisecond, Settle: 600 * time.Millisecond, Window: 3 * time.Second, Logf: lg.logf})
	defer stop()
	time.Sleep(300 * time.Millisecond)
	// The app now serves $PORT as well (inode 4243), held by the app.
	rewriteTable(t, p, listenRow(0, helper.Addr().(*net.TCPAddr).Port, 4242)+listenRow(1, 9001, 100)+listenRow(2, port, 4243))
	if err := os.Symlink("socket:[4243]", filepath.Join(p.root, "50", "fd", "30")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1200 * time.Millisecond)
	if lg.String() != "" {
		t.Fatalf("the shim took $PORT from an app that binds it late: %q", lg.String())
	}
	if c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 200*time.Millisecond); err == nil {
		c.Close()
		t.Fatal("something listens on $PORT, and it is the forwarder")
	}
}

func waitForwarding(t *testing.T, addr string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		c, err := net.DialTimeout("tcp", addr, 100*time.Millisecond)
		if err == nil {
			c.Close()
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("nothing forwarded on %s: %v", addr, err)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func waitNotListening(t *testing.T, addr string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		c, err := net.DialTimeout("tcp", addr, 100*time.Millisecond)
		if err != nil {
			return
		}
		c.Close()
		if time.Now().After(deadline) {
			t.Fatalf("%s still accepts connections", addr)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestStartStopsForwardingWhenTheAppsSocketDisappears(t *testing.T) {
	backend := echoServer(t, "127.0.0.1:0")
	appPort := backend.Addr().(*net.TCPAddr).Port
	port := freePort(t)
	p, root := startFixture(t, appPort, "")
	var lg logs
	stop := startStop(Config{Port: port, Root: root, ProcRoot: p.root, Interval: 10 * time.Millisecond, Settle: 30 * time.Millisecond, Window: 5 * time.Second, Logf: lg.logf})
	defer stop()
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	waitForwarding(t, addr)
	if got := roundTrip(t, addr, "up"); got != "echo:up" {
		t.Fatalf("got %q", got)
	}
	// The app closed its listener (the table loses the row; something else may now use the port).
	rewriteTable(t, p, listenRow(0, 9001, 100))
	waitNotListening(t, addr)
	if out := lg.String(); !strings.Contains(out, "no longer listens") {
		t.Fatalf("log = %q", out)
	}
}

func TestStartStopsForwardingWhenTheListenersInodeChanges(t *testing.T) {
	backend := echoServer(t, "127.0.0.1:0")
	appPort := backend.Addr().(*net.TCPAddr).Port
	port := freePort(t)
	p, root := startFixture(t, appPort, "")
	var lg logs
	stop := startStop(Config{Port: port, Root: root, ProcRoot: p.root, Interval: 10 * time.Millisecond, Settle: 30 * time.Millisecond, Window: 5 * time.Second, Logf: lg.logf})
	defer stop()
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	waitForwarding(t, addr)
	// The same port is now a socket the app's tree doesn't hold (inode 9999, owned by nobody in the tree).
	rewriteTable(t, p, listenRow(0, appPort, 9999)+listenRow(1, 9001, 100))
	waitNotListening(t, addr)
	if !strings.Contains(lg.String(), "no longer listens") {
		t.Fatalf("log = %q", lg.String())
	}
}

// flaky is a listener whose first Accepts fail with a temporary error.
type flaky struct {
	net.Listener
	mu    sync.Mutex
	fails int
	err   error
}

type tempErr struct{}

func (tempErr) Error() string   { return "too many open files" }
func (tempErr) Timeout() bool   { return false }
func (tempErr) Temporary() bool { return true }

func (f *flaky) Accept() (net.Conn, error) {
	f.mu.Lock()
	if f.fails > 0 {
		f.fails--
		f.mu.Unlock()
		return nil, f.err
	}
	f.mu.Unlock()
	return f.Listener.Accept()
}

func TestServeRetriesTemporaryAcceptErrors(t *testing.T) {
	backend := echoServer(t, "127.0.0.1:0")
	inner, _ := net.Listen("tcp4", "127.0.0.1:0")
	front := &flaky{Listener: inner, fails: 3, err: tempErr{}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- serve(ctx, front, []string{backend.Addr().String()}, nil) }()
	if got := roundTrip(t, inner.Addr().String(), "hi"); got != "echo:hi" {
		t.Fatalf("got %q after temporary errors", got)
	}
	inner.Close()
	select {
	case err := <-result:
		if err != nil {
			t.Fatalf("serve = %v after a clean close", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("serve did not return")
	}
}

func TestServeStopsOnAPermanentAcceptError(t *testing.T) {
	inner, _ := net.Listen("tcp4", "127.0.0.1:0")
	defer inner.Close()
	boom := errors.New("boom")
	front := &flaky{Listener: inner, fails: 1, err: boom}
	if err := serve(context.Background(), front, nil, nil); !errors.Is(err, boom) {
		t.Fatalf("serve = %v, want %v", err, boom)
	}
}

func TestServeDropsConnectionsWhenTheTargetIsNotTheAppsAnymore(t *testing.T) {
	backend := echoServer(t, "127.0.0.1:0")
	front, _ := net.Listen("tcp4", "127.0.0.1:0")
	defer front.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go serve(ctx, front, []string{backend.Addr().String()}, func() bool { return false })
	c, err := net.Dial("tcp", front.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	_, _ = c.Write([]byte("x"))
	if b, err := io.ReadAll(c); len(b) != 0 || (err != nil && !strings.Contains(err.Error(), "reset")) {
		t.Fatalf("got %q, %v; want the connection dropped without dialing the target", b, err)
	}
}

// startStop is Start for tests that only need to stop it.
func startStop(cfg Config) func() { return Start(cfg).Stop }

// countingServer is an echo server that counts the connections it accepted.
func countingServer(t *testing.T, addr string) (net.Listener, *atomic.Int32) {
	t.Helper()
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	var n atomic.Int32
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			n.Add(1)
			go func() {
				defer c.Close()
				buf := make([]byte, 64)
				k, _ := c.Read(buf)
				_, _ = c.Write(append([]byte("echo:"), buf[:k]...))
			}()
		}
	}()
	return ln, &n
}

func TestEveryConnectionIsCheckedAgainstTheAppsTree(t *testing.T) {
	// The idle recheck is turned off (an hour): only the check made for a connection can notice that the port is no
	// longer the app's. The app closes its socket and a stranger takes the port over (a row with another inode, and the
	// app's descriptor gone); the connection must be dropped without a byte reaching the stranger.
	backend, accepted := countingServer(t, "127.0.0.1:0")
	appPort := backend.Addr().(*net.TCPAddr).Port
	port := freePort(t)
	p, root := startFixture(t, appPort, "")
	var lg logs
	stop := startStop(Config{Port: port, Root: root, ProcRoot: p.root, Interval: 10 * time.Millisecond, Recheck: time.Hour, Settle: 30 * time.Millisecond, Window: 5 * time.Second, Logf: lg.logf})
	defer stop()
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	waitForwarding(t, addr)
	if got := roundTrip(t, addr, "mine"); got != "echo:mine" {
		t.Fatalf("got %q", got)
	}
	before := accepted.Load()

	// Same port, a socket nobody in the app's tree holds (inode 9999): a replacement that took the port over.
	rewriteTable(t, p, listenRow(0, appPort, 9999)+listenRow(1, 9001, 100))
	if err := os.Remove(filepath.Join(p.root, "50", "fd", "10")); err != nil {
		t.Fatal(err)
	}
	c, err := net.Dial("tcp", addr)
	if err == nil {
		defer c.Close()
		_ = c.SetDeadline(time.Now().Add(5 * time.Second))
		_, _ = c.Write([]byte("secret"))
		if b, err := io.ReadAll(c); len(b) != 0 || (err != nil && !strings.Contains(err.Error(), "reset")) {
			t.Fatalf("the replacement answered a client: %q, %v", b, err)
		}
	}
	if n := accepted.Load(); n != before {
		t.Fatalf("the replacement socket accepted %d connection(s) from the forwarder", n-before)
	}
	waitNotListening(t, addr)
	if !strings.Contains(lg.String(), "no longer listens") {
		t.Fatalf("log = %q", lg.String())
	}
}

// The per-connection check is one readlink of the descriptor that held the socket; the tree is read again only when
// that fails.
func TestOwnerChecksAConnectionWithAReadlinkAndRereadsTheTreeOnlyWhenItFails(t *testing.T) {
	appPort := freePort(t)
	p, root := startFixture(t, appPort, "")
	o := &owner{cfg: Config{ProcRoot: p.root, Root: root}, target: Listener{IP: net.ParseIP("127.0.0.1"), Port: appPort, Inode: 4242}}
	if held, known := o.holds(false); !held || !known {
		t.Fatalf("first look: holds = %v, %v", held, known)
	}
	if o.ref == nil || *o.ref != (SocketRef{Pid: 50, FD: "10"}) {
		t.Fatalf("ref = %v, want pid 50 fd 10", o.ref)
	}

	// With the descriptor open the tables are not read at all: break them, the answer stays "held".
	if err := os.Remove(filepath.Join(p.root, "net", "tcp")); err != nil {
		t.Fatal(err)
	}
	if held, known := o.holds(false); !held || !known {
		t.Fatalf("the check must not need the tables while the descriptor is open: %v, %v", held, known)
	}
	rewriteTable(t, p, listenRow(0, appPort, 4242)+listenRow(1, 9001, 100))

	// The app moved its socket to another descriptor (dup2, a worker): the look finds it again.
	fd := filepath.Join(p.root, "50", "fd")
	if err := os.Rename(filepath.Join(fd, "10"), filepath.Join(fd, "77")); err != nil {
		t.Fatal(err)
	}
	if held, _ := o.holds(false); !held || o.ref.FD != "77" {
		t.Fatalf("holds = %v, ref = %v; want held, moved to fd 77", held, o.ref)
	}

	// The descriptor now is another socket (a reused number): not the app's socket.
	_ = os.Remove(filepath.Join(fd, "77"))
	if err := os.Symlink("socket:[9999]", filepath.Join(fd, "77")); err != nil {
		t.Fatal(err)
	}
	if held, known := o.holds(false); held || !known {
		t.Fatalf("a descriptor that is another socket now passed: %v, %v", held, known)
	}
	if o.ref != nil {
		t.Fatalf("ref = %v after the socket was lost", o.ref)
	}
}

func TestStartWatchesAgainAfterTheAppClosesAndReopensItsPort(t *testing.T) {
	first, _ := countingServer(t, "127.0.0.1:0")
	port := freePort(t)
	p, root := startFixture(t, first.Addr().(*net.TCPAddr).Port, "")
	var lg logs
	w := Start(Config{Port: port, Root: root, ProcRoot: p.root, Interval: 10 * time.Millisecond, Settle: 60 * time.Millisecond, Window: time.Second, Logf: lg.logf})
	defer w.Stop()
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	waitForwarding(t, addr)
	if got := roundTrip(t, addr, "a"); got != "echo:a" {
		t.Fatalf("got %q", got)
	}
	// The app closes its listener, and only well after the first watch's window, opens another one (inode 5555).
	rewriteTable(t, p, listenRow(0, 9001, 100))
	waitNotListening(t, addr)
	time.Sleep(1200 * time.Millisecond)
	second, _ := countingServer(t, "127.0.0.1:0")
	rewriteTable(t, p, listenRow(0, second.Addr().(*net.TCPAddr).Port, 5555)+listenRow(1, 9001, 100))
	if err := os.Symlink("socket:[5555]", filepath.Join(p.root, "50", "fd", "30")); err != nil {
		t.Fatal(err)
	}
	waitForwarding(t, addr)
	if got := roundTrip(t, addr, "b"); got != "echo:b" {
		t.Fatalf("got %q after the app opened a new port", got)
	}
	if !w.Forwarded() {
		t.Fatal("Forwarded() = false")
	}
	if n := strings.Count(lg.String(), "forwarding 0.0.0.0"); n != 2 {
		t.Fatalf("log = %q, want two forwarding lines", lg.String())
	}
}

func TestStartGivesUpForGoodWhenTheAppTakesPortAfterLosingItsOwn(t *testing.T) {
	first, _ := countingServer(t, "127.0.0.1:0")
	port := freePort(t)
	p, root := startFixture(t, first.Addr().(*net.TCPAddr).Port, "")
	w := Start(Config{Port: port, Root: root, ProcRoot: p.root, Interval: 10 * time.Millisecond, Settle: 30 * time.Millisecond, Window: time.Second})
	defer w.Stop()
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	waitForwarding(t, addr)
	// The app now serves $PORT itself (inode 6000, held by the app) and nothing else.
	rewriteTable(t, p, listenRow(0, 9001, 100)+listenRow(1, port, 6000))
	if err := os.Symlink("socket:[6000]", filepath.Join(p.root, "50", "fd", "31")); err != nil {
		t.Fatal(err)
	}
	waitNotListening(t, addr)
	// A later single other listener is not forwarded to either: the watch ended when it saw $PORT taken.
	time.Sleep(200 * time.Millisecond)
	other, _ := countingServer(t, "127.0.0.1:0")
	rewriteTable(t, p, listenRow(0, 9001, 100)+listenRow(1, other.Addr().(*net.TCPAddr).Port, 6001))
	_ = os.Symlink("socket:[6001]", filepath.Join(p.root, "50", "fd", "32"))
	time.Sleep(300 * time.Millisecond)
	if c, err := net.DialTimeout("tcp", addr, 100*time.Millisecond); err == nil {
		c.Close()
		t.Fatal("forwarding resumed although the app had taken $PORT itself")
	}
}
