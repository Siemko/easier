package shim

import (
	"os"
	"os/exec"
	"os/signal"
	"sync"
	"syscall"
	"time"
)

// reaper collects the orphans of the app while the shim is PID 1 (or any process that orphans are reparented to).
//
// Everything the app starts and leaves behind (`sh -c 'cmd &'`, a daemonising helper, a wrapper that doesn't wait) is
// reparented to PID 1 when its own parent dies, and stays a zombie until PID 1 waits for it. Nothing did outside the
// restart path (see killGroup), so a long-running app that shells out piled zombies up until the PID limit.
//
// A plain wait4(-1) loop (what tini does) can't be used next to exec.Cmd: it would reap the app itself, and exec.Cmd.Wait
// would then fail with ECHILD, losing the exit status (and with it the 128+signal rule, the self-heal restart, and the
// WaitDelay that bounds the output pipes). Instead the reaper looks at the next zombie child without reaping it
// (waitid with WNOWAIT) and only reaps it, by pid, when it is not the app. The app is left to exec.Cmd.Wait, which
// reaps it within microseconds of its exit, so exit status, signal reporting and WaitDelay stay exactly what they are
// without a reaper.
type reaper struct {
	mu   sync.Mutex
	app  int // pid of the app that runs now, 0 between runs; it is never reaped here
	stop chan struct{}
	done chan struct{}
}

// reapTick is how often the reaper looks for zombies when no SIGCHLD told it to: SIGCHLDs coalesce, and a Notify channel
// drops one when it is full, so this is the safety net.
const reapTick = time.Second

// appWaitSpin is how long the reaper waits for exec.Cmd.Wait to collect the app when the app is the first zombie it
// sees (other zombies can't be seen behind it); it is microseconds in practice, so this only bounds the worst case.
const appWaitSpin = 2 * time.Millisecond

// startReaper starts the reaping loop; close ends it.
func startReaper() *reaper {
	r := &reaper{stop: make(chan struct{}), done: make(chan struct{})}
	// Subscribe before the goroutine runs, so no SIGCHLD from the first app start is missed.
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGCHLD)
	go r.loop(ch)
	return r
}

// close stops the loop and waits for it to end.
func (r *reaper) close() {
	if r == nil {
		return
	}
	close(r.stop)
	<-r.done
}

// start runs cmd.Start with the reaper told which pid is the app before it can possibly be seen as a zombie: the
// reaper only looks at children while it holds r.mu, which start holds until the pid is recorded.
func (r *reaper) start(cmd *exec.Cmd) error {
	if r == nil {
		return cmd.Start()
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := cmd.Start(); err != nil {
		return err
	}
	r.app = cmd.Process.Pid
	return nil
}

// release says the app was waited for: its pid is free to be reused, and must not be mistaken for the app. It runs
// when exec.Cmd.Wait returns, which can be up to WaitDelay (5 s) after the app was reaped, when a grandchild holds its
// output pipes; an orphan that got the app's pid number in that window (it needs a pid wrap) is only reaped late.
func (r *reaper) release() {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.app = 0
	r.mu.Unlock()
}

func (r *reaper) loop(sigchld chan os.Signal) {
	defer close(r.done)
	defer signal.Stop(sigchld)
	tick := time.NewTicker(reapTick)
	defer tick.Stop()
	for {
		r.drain()
		select {
		case <-sigchld:
		case <-tick.C:
		case <-r.stop:
			return
		}
	}
}

type reapResult int

const (
	reapedOne  reapResult = iota // a zombie was collected: there may be more
	reapedNone                   // no zombie children
	reapedApp                    // the first zombie is the app, waiting for exec.Cmd.Wait
)

// drain collects every zombie that is there now.
func (r *reaper) drain() {
	spins := 0
	for {
		switch r.reapOne() {
		case reapedOne:
		case reapedNone:
			return
		case reapedApp:
			// Give exec.Cmd.Wait a moment to collect the app; if it is still not gone, the next tick tries again.
			if spins++; spins > 50 {
				return
			}
			select {
			case <-time.After(appWaitSpin):
			case <-r.stop:
				return
			}
		}
	}
}

func (r *reaper) reapOne() reapResult {
	r.mu.Lock()
	defer r.mu.Unlock()
	pid := nextZombie()
	switch {
	case pid <= 0:
		return reapedNone
	case pid == r.app:
		return reapedApp
	}
	var ws syscall.WaitStatus
	if got, err := syscall.Wait4(pid, &ws, syscall.WNOHANG, nil); err != nil || got != pid {
		// Somebody else (reapGroup) was quicker, or it is not ours to collect: not worth spinning on.
		return reapedNone
	}
	return reapedOne
}
