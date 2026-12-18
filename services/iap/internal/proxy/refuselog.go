package proxy

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"
	"sync"
	"time"
)

// Refusal logging. When a cap or a pool turns a Lambda request away (429 or 503), one line says why, so that launch-day
// 429s and 503s can be told apart: which cause (the app's cap, the owner's, the task's, a pool's global limit or an
// app's or owner's share of it), which app and owner, and for a pool who holds the most of it.
//
// A busy app can be refused thousands of times a second, so a cause is logged for an app at most once per
// refusalLogEvery; the line then says how many refusals it stands for. The bookkeeping is one map entry per (cause,
// app) that was refused lately, dropped once its window has passed, and the detail (a scan of a pool's holders) is only
// computed for a line that is going to be written.
const (
	refusalLogEvery = 30 * time.Second
	// refusalLogMaxKeys bounds the map: past it, entries whose window has passed are dropped, and if that isn't enough
	// (every app refused at once, for many apps) the lot is.
	refusalLogMaxKeys = 4096
)

// Causes, as they read in the log.
const (
	causeAppCap       = "app in-flight cap"
	causeOwnerCap     = "owner in-flight cap"
	causeTaskCap      = "task in-flight cap"
	causeSQLiteQueue  = "sqlite queue timeout"
	causePoolGlobal   = "pool full"
	causePoolAppShare = "app share of pool"
	causePoolOwner    = "owner share of pool"
)

type refusalLog struct {
	mu   sync.Mutex
	last map[string]refusalWindow
}

type refusalWindow struct {
	at      time.Time // when the last line was written
	skipped int       // refusals since
}

// allow reports whether a line for key should be written now, and how many refusals it stands for besides its own.
func (l *refusalLog) allow(key string, now time.Time) (skipped int, ok bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.last == nil {
		l.last = map[string]refusalWindow{}
	}
	w, seen := l.last[key]
	if seen && now.Sub(w.at) < refusalLogEvery {
		w.skipped++
		l.last[key] = w
		return 0, false
	}
	if !seen && len(l.last) >= refusalLogMaxKeys {
		for k, v := range l.last {
			if now.Sub(v.at) >= refusalLogEvery {
				delete(l.last, k)
			}
		}
		if len(l.last) >= refusalLogMaxKeys {
			clear(l.last)
		}
	}
	l.last[key] = refusalWindow{at: now}
	return w.skipped, true
}

// logRefusal writes the line for a refusal (status: what the client got) of the app's request, unless one for this cause
// and app was written lately. detail, when set, adds to the line and is only called when it is written.
func (s *Server) logRefusal(status int, cause, appID, owner string, detail func() string) {
	skipped, ok := s.refusals.allow(cause+"\x00"+appID, s.now())
	if !ok {
		return
	}
	line := "[iap] refused %d: %s, app=%s owner=%s"
	args := []any{status, cause, appID, logOwner(owner)}
	if detail != nil {
		line += " (%s)"
		args = append(args, detail())
	}
	if skipped > 0 {
		line += " [+%d more in the last %s]"
		args = append(args, skipped, refusalLogEvery)
	}
	s.logf(line, args...)
}

// poolCause names the cause a pool's error stands for.
func poolCause(b *byteBudget, err error) string {
	switch {
	case errors.Is(err, errBodyAppShare):
		return b.name + " " + causePoolAppShare
	case errors.Is(err, errBodyOwnerShare):
		return b.name + " " + causePoolOwner
	}
	return b.name + " " + causePoolGlobal
}

// logOwner is how an owner key appears in a log line: an app-keyed owner as is, an email-keyed one as a short hash.
// Owners' email addresses never reach the IAP's logs (the privacy policy lists what the logs hold); the hash still lets
// an operator see that refusals come from one account, and match it against the control plane's records.
func logOwner(key string) string {
	if email, ok := strings.CutPrefix(key, "owner:"); ok {
		sum := sha256.Sum256([]byte(email))
		return "owner#" + hex.EncodeToString(sum[:6])
	}
	return key
}
