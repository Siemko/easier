// Package portfwd lets an app that ignores $PORT be served anyway: when the app's own process tree listens on exactly
// one TCP port and it isn't $PORT, nothing listens on $PORT, the shim listens there and forwards the connections.
//
// Which sockets belong to the app is read from /proc, not guessed from ports: a LISTEN row of /proc/net/tcp{,6} counts
// only when its inode is open in the app process or one of its descendants. Other processes in the same network
// namespace (the Lambda runtime API on 127.0.0.1:9001, a sidecar) are never forwarded to. The /proc parsing takes the
// proc root as a parameter, so it is tested on fixtures and does nothing where there is no /proc.
package portfwd

import (
	"bufio"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// Listener is a listening TCP socket.
type Listener struct {
	IP    net.IP
	Port  int
	Inode uint64
}

func (l Listener) String() string { return net.JoinHostPort(l.IP.String(), strconv.Itoa(l.Port)) }

// stateListen is the TCP_LISTEN state in /proc/net/tcp's `st` column.
const stateListen = "0A"

// ParseTable returns the listening sockets in a /proc/net/tcp (v6 false) or /proc/net/tcp6 (v6 true) table.
func ParseTable(r io.Reader, v6 bool) ([]Listener, error) {
	var out []Listener
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64*1024), 1<<20)
	first := true
	for sc.Scan() {
		if first { // the header
			first = false
			continue
		}
		f := strings.Fields(sc.Text())
		// sl local_address rem_address st tx:rx tr:tm->when retrnsmt uid timeout inode ...
		if len(f) < 10 || f[3] != stateListen {
			continue
		}
		ip, port, err := parseAddr(f[1], v6)
		if err != nil {
			return nil, err
		}
		inode, err := strconv.ParseUint(f[9], 10, 64)
		if err != nil {
			return nil, fmt.Errorf("inode %q: %w", f[9], err)
		}
		out = append(out, Listener{IP: ip, Port: port, Inode: inode})
	}
	return out, sc.Err()
}

// parseAddr decodes "0100007F:1F90": the kernel prints the address as 32-bit words in host (little-endian) order.
func parseAddr(s string, v6 bool) (net.IP, int, error) {
	host, portHex, ok := strings.Cut(s, ":")
	if !ok {
		return nil, 0, fmt.Errorf("address %q", s)
	}
	port, err := strconv.ParseUint(portHex, 16, 16)
	if err != nil {
		return nil, 0, fmt.Errorf("port in %q: %w", s, err)
	}
	b, err := hex.DecodeString(host)
	if err != nil {
		return nil, 0, fmt.Errorf("address %q: %w", s, err)
	}
	want := 4
	if v6 {
		want = 16
	}
	if len(b) != want {
		return nil, 0, fmt.Errorf("address %q: %d bytes, want %d", s, len(b), want)
	}
	for i := 0; i+4 <= len(b); i += 4 {
		b[i], b[i+1], b[i+2], b[i+3] = b[i+3], b[i+2], b[i+1], b[i]
	}
	ip := net.IP(b)
	if v6 {
		if v4 := ip.To4(); v4 != nil { // ::ffff:a.b.c.d
			ip = v4
		}
	}
	return ip, int(port), nil
}

// Snapshot is the listening sockets of a network namespace and the subset the app's process tree holds.
type Snapshot struct {
	All  []Listener
	Tree []Listener
	// Refs says where the tree holds each socket of Tree: one process and descriptor per inode.
	Refs map[uint64]SocketRef
}

// SocketRef is a descriptor of a process: /proc/<Pid>/fd/<FD>.
type SocketRef struct {
	Pid int
	FD  string
}

// Open reports whether the descriptor still is the socket with the given inode, with one readlink: a socket's inode never
// changes and is never reused while the socket exists, so this is a cheap proof that the process still holds it.
func (r SocketRef) Open(procRoot string, inode uint64) bool {
	target, err := os.Readlink(filepath.Join(procRoot, strconv.Itoa(r.Pid), "fd", r.FD))
	return err == nil && target == "socket:["+strconv.FormatUint(inode, 10)+"]"
}

// Listeners reads procRoot's TCP tables (normally /proc/net/tcp and tcp6) and returns every listening socket of the
// network namespace. It does not look at processes, which makes it cheap.
func Listeners(procRoot string) ([]Listener, error) {
	var all []Listener
	for _, t := range []struct {
		file string
		v6   bool
	}{{"net/tcp", false}, {"net/tcp6", true}} {
		f, err := os.Open(filepath.Join(procRoot, t.file))
		if err != nil {
			if t.v6 && os.IsNotExist(err) { // IPv6 can be disabled
				continue
			}
			return nil, err
		}
		ls, err := ParseTable(f, t.v6)
		f.Close()
		if err != nil {
			return nil, fmt.Errorf("%s: %w", t.file, err)
		}
		all = append(all, ls...)
	}
	return all, nil
}

// Take reads procRoot (normally /proc) and returns the listening sockets, and those held by root or its descendants.
func Take(procRoot string, root int) (Snapshot, error) {
	all, err := Listeners(procRoot)
	if err != nil {
		return Snapshot{}, err
	}
	snap := Snapshot{All: all}
	refs := map[uint64]SocketRef{}
	for _, pid := range Tree(procRoot, root) {
		for ino, fd := range socketInodes(procRoot, pid) {
			if _, ok := refs[ino]; !ok {
				refs[ino] = SocketRef{Pid: pid, FD: fd}
			}
		}
	}
	snap.Refs = refs
	for _, l := range snap.All {
		if _, ok := refs[l.Inode]; ok {
			snap.Tree = append(snap.Tree, l)
		}
	}
	return snap, nil
}

// Tree returns root and every descendant of it that is alive in procRoot, found through the parent pids in
// /proc/<pid>/stat.
func Tree(procRoot string, root int) []int {
	entries, err := os.ReadDir(procRoot)
	if err != nil {
		return nil
	}
	children := map[int][]int{}
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		b, err := os.ReadFile(filepath.Join(procRoot, e.Name(), "stat"))
		if err != nil {
			continue
		}
		if ppid, ok := parentPid(string(b)); ok {
			children[ppid] = append(children[ppid], pid)
		}
	}
	out := []int{root}
	for i := 0; i < len(out); i++ {
		out = append(out, children[out[i]]...)
	}
	return out
}

// parentPid reads the ppid from "pid (comm) S ppid ...". comm can contain spaces and parentheses, so cut after the
// last ')'.
func parentPid(stat string) (int, bool) {
	i := strings.LastIndexByte(stat, ')')
	if i < 0 {
		return 0, false
	}
	f := strings.Fields(stat[i+1:])
	if len(f) < 2 {
		return 0, false
	}
	ppid, err := strconv.Atoi(f[1])
	return ppid, err == nil
}

// socketInodes lists the sockets open in a process, inode to descriptor name: fd links read "socket:[12345]".
func socketInodes(procRoot string, pid int) map[uint64]string {
	dir := filepath.Join(procRoot, strconv.Itoa(pid), "fd")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	out := map[uint64]string{}
	for _, e := range entries {
		target, err := os.Readlink(filepath.Join(dir, e.Name()))
		if err != nil || !strings.HasPrefix(target, "socket:[") || !strings.HasSuffix(target, "]") {
			continue
		}
		if ino, err := strconv.ParseUint(target[len("socket:["):len(target)-1], 10, 64); err == nil {
			out[ino] = e.Name()
		}
	}
	return out
}
