package shim

import (
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// addrInUseMarkers are what an app prints (to stdout or stderr) when it could not bind a port that is taken: Node's
// EADDRINUSE, glibc's strerror, Python's "[Errno 98]", Go's "bind: address already in use".
var addrInUseMarkers = []string{
	"EADDRINUSE",
	"bind: address already in use",
	"Address already in use",
	"address already in use",
	"Errno 98",
}

// addrInUse returns the first marker found in the app's output, or "".
func addrInUse(output []byte) string {
	s := string(output)
	for _, m := range addrInUseMarkers {
		if strings.Contains(s, m) {
			return m
		}
	}
	return ""
}

// tailSize is how much of the app's most recent output a run keeps (a crash prints its reason last).
const tailSize = 16 << 10

// tailBuffer keeps the last tailSize bytes written to it, from both stdout and stderr.
type tailBuffer struct {
	mu  sync.Mutex
	buf []byte
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if len(t.buf) > tailSize {
		t.buf = append(t.buf[:0], t.buf[len(t.buf)-tailSize:]...)
	}
	return len(p), nil
}

func (t *tailBuffer) bytes() []byte {
	t.mu.Lock()
	defer t.mu.Unlock()
	return append([]byte(nil), t.buf...)
}

// groupGoneTimeout bounds how long the shim waits for a killed process group to disappear.
const groupGoneTimeout = 5 * time.Second

// killGroup SIGKILLs the process group pgid and waits, at most timeout, until no process of it is left. Members that
// were reparented to the shim (it is PID 1 or a subreaper) stay as zombies until somebody waits for them, and a zombie
// still counts for kill(-pgid, 0), so they are reaped here with wait4 on the group: that only touches children in this
// group, never the app's own exec.Cmd (already waited for) nor the one the shim starts next.
func killGroup(pgid int, timeout time.Duration) bool {
	_ = syscall.Kill(-pgid, syscall.SIGKILL)
	deadline := time.Now().Add(timeout)
	for {
		reapGroup(pgid)
		if err := syscall.Kill(-pgid, 0); err == syscall.ESRCH {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// reapGroup collects the zombie children of this process that belong to process group pgid.
func reapGroup(pgid int) {
	for {
		var ws syscall.WaitStatus
		pid, err := syscall.Wait4(-pgid, &ws, syscall.WNOHANG, nil)
		if pid <= 0 || err != nil { // none ready, or no such children (ECHILD)
			return
		}
	}
}

// childrenOf lists the live (not zombie) processes whose parent is ppid, from /proc; nothing where there is no /proc.
func childrenOf(procRoot string, ppid int) map[int]bool {
	entries, err := os.ReadDir(procRoot)
	if err != nil {
		return nil
	}
	out := map[int]bool{}
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		b, err := os.ReadFile(filepath.Join(procRoot, e.Name(), "stat"))
		if err != nil {
			continue
		}
		// "pid (comm) S ppid ...": comm can contain spaces and parentheses, so cut after the last ')'.
		s := string(b)
		i := strings.LastIndexByte(s, ')')
		if i < 0 {
			continue
		}
		f := strings.Fields(s[i+1:])
		if len(f) < 2 || f[0] == "Z" || f[0] == "X" {
			continue
		}
		if p, err := strconv.Atoi(f[1]); err == nil && p == ppid {
			out[pid] = true
		}
	}
	return out
}

// strays returns the children of the shim that were not there before the app started: with the shim as PID 1 (or a
// subreaper) these are processes the app started that left its process group and outlived it.
func strays(procRoot string, baseline map[int]bool) []int {
	var out []int
	for pid := range childrenOf(procRoot, os.Getpid()) {
		if !baseline[pid] {
			out = append(out, pid)
		}
	}
	sort.Ints(out)
	return out
}
