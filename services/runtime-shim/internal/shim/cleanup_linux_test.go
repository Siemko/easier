//go:build linux

package shim

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// forBothModes runs a test without and with the orphan reaper: the restart must work the same either way.
func forBothModes(t *testing.T, f func(t *testing.T, asInit bool)) {
	t.Helper()
	t.Run("plain", func(t *testing.T) { f(t, false) })
	t.Run("as-pid-1", func(t *testing.T) { f(t, true) })
}

// asSubreaper makes the test process what the shim is when it is PID 1: the place orphans are reparented to.
func asSubreaper(t *testing.T) {
	t.Helper()
	const prSetChildSubreaper = 36
	if _, _, errno := syscall.RawSyscall(syscall.SYS_PRCTL, prSetChildSubreaper, 1, 0); errno != 0 {
		t.Skipf("cannot become a subreaper: %v", errno)
	}
	t.Cleanup(func() { syscall.RawSyscall(syscall.SYS_PRCTL, prSetChildSubreaper, 0, 0) })
}

// reapAll collects zombie children of the test process (orphans that were reparented to it).
func reapAll() {
	for {
		var ws syscall.WaitStatus
		if pid, err := syscall.Wait4(-1, &ws, syscall.WNOHANG, nil); pid <= 0 || err != nil {
			return
		}
	}
}

// Members of the app's process group that outlive it are reparented to the shim when it is PID 1, and stay zombies
// until somebody waits for them: the group is only "gone" once the shim reaped them. The restart waits for that.
func TestRestartReapsGroupMembersThatWereReparentedToTheShim(t *testing.T) {
	forBothModes(t, testRestartReapsGroupMembers)
}

func testRestartReapsGroupMembers(t *testing.T, asInit bool) {
	asSubreaper(t)
	defer reapAll()
	dir := t.TempDir()
	h := &selfHeal{forwarded: true, window: time.Minute, asInit: asInit}
	pidFile := filepath.Join(dir, "bg.pid")
	script := `if [ -f ` + dir + `/ran ]; then echo second; exit 0; fi; touch ` + dir + `/ran; sleep 300 >/dev/null 2>&1 & echo $! > ` + pidFile + `; ` + addrInUseLine + `; exit 3`
	began := time.Now()
	code, out, errOut := runHealing(t, h, env(), script, nil)
	if code != 0 || out != "second\n" {
		t.Fatalf("code=%d stdout=%q stderr=%q", code, out, errOut)
	}
	if took := time.Since(began); took > groupGoneTimeout-time.Second {
		t.Fatalf("the restart took %v: the zombie of the first run's background process was not reaped", took)
	}
	data, _ := os.ReadFile(pidFile)
	bg, _ := strconv.Atoi(strings.TrimSpace(string(data)))
	if err := syscall.Kill(bg, 0); err != syscall.ESRCH {
		t.Fatalf("the background process %d of the first run is still there (kill 0: %v)", bg, err)
	}
}

// A process the first run started in another session survives the group kill. Starting a second copy next to it could
// mean two writers under one writer lock: the shim does not restart, and exits with the first run's code.
func TestNoRestartWhileAProcessOfTheFirstRunSurvivesOutsideItsGroup(t *testing.T) {
	forBothModes(t, testNoRestartWhileASurvivorIsOutsideItsGroup)
}

func testNoRestartWhileASurvivorIsOutsideItsGroup(t *testing.T, asInit bool) {
	asSubreaper(t)
	if _, err := os.Stat("/usr/bin/setsid"); err != nil {
		if _, err := os.Stat("/bin/setsid"); err != nil {
			t.Skip("no setsid")
		}
	}
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "other.pid")
	t.Cleanup(func() {
		if data, err := os.ReadFile(pidFile); err == nil {
			if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}
		time.Sleep(50 * time.Millisecond)
		reapAll()
	})
	h := &selfHeal{forwarded: true, window: time.Minute, asInit: asInit}
	script := `echo run >> ` + dir + `/runs; setsid sleep 300 >/dev/null 2>&1 & echo $! > ` + pidFile + `; sleep 0.2; ` + addrInUseLine + `; exit 3`
	code, _, errOut := runHealing(t, h, env(), script, nil)
	if code != 3 {
		t.Fatalf("exit code = %d, want the first run's 3; stderr %q", code, errOut)
	}
	if runs, _ := os.ReadFile(filepath.Join(dir, "runs")); strings.Count(string(runs), "run") != 1 {
		t.Fatalf("the app was started again next to a survivor: %q", runs)
	}
	if !strings.Contains(errOut, "still running outside its process group") || strings.Contains(errOut, "once more") {
		t.Fatalf("stderr = %q", errOut)
	}
}

// The first run's process group is killed on a restart whether or not there is a writer lock, and every member is gone
// before the second run starts.
func TestRestartKillsTheFirstGroupWithoutAWriterLock(t *testing.T) {
	dir := t.TempDir()
	h := &selfHeal{forwarded: true, window: time.Minute}
	pidFile := filepath.Join(dir, "bg.pid")
	script := `if [ -f ` + dir + `/ran ]; then bg=$(cat ` + pidFile + `); if [ -d /proc/$bg ] && ! grep -q ') Z' /proc/$bg/stat; then echo bg-alive; else echo bg-dead; fi; exit 0; fi; touch ` + dir + `/ran; sleep 300 & echo $! > ` + pidFile + `; ` + addrInUseLine + `; exit 3`
	code, out, errOut := runHealing(t, h, env(), script, nil)
	if code != 0 || out != "bg-dead\n" {
		t.Fatalf("code=%d stdout=%q stderr=%q", code, out, errOut)
	}
}

// The app is its own process group leader, with or without a writer lock.
func TestTheAppRunsInItsOwnProcessGroup(t *testing.T) {
	h := &selfHeal{window: time.Minute}
	code, out, errOut := runHealing(t, h, env(), `awk '{print $1, $5}' /proc/$$/stat`, nil)
	if code != 0 {
		t.Fatalf("code=%d stderr=%q", code, errOut)
	}
	f := strings.Fields(out)
	if len(f) != 2 || f[0] != f[1] {
		t.Fatalf("pid and pgid = %v: the app is not a group leader", f)
	}
	if strconv.Itoa(syscall.Getpgrp()) == f[1] {
		t.Fatal("the app shares the shim's process group")
	}
}
