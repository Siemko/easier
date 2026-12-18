package proxy

import (
	"context"
	"net/http"
	"time"
)

// Sync staleness (docs/operations/iap-sync.md#when-the-control-plane-is-unreachable).
//
// The IAP serves from the state its sync stream last delivered. If the stream fails, that state ages: a revoked user
// still gets in, a deleted or quarantined app still answers, a changed share isn't applied. After DefaultSyncStaleAfter
// (10 minutes; EASIER_SYNC_STALE_AFTER) without any contact from the control plane (snapshot, event or keepalive) the
// IAP fails closed for every app that isn't public: restricted, shared and org apps (and webhooks and crons to them)
// answer 503. Public apps keep serving: their access doesn't depend on who is revoked, a control-plane outage must not
// take every public site down with it, and the worst a stale view does there is serve an app a few minutes after its
// deletion or pause.
//
// The IAP does not fail its health check (/healthz stays 200, it reports `sync.stale` in the body): the ALB would
// otherwise replace a healthy task, and a restarted task is no better off without the control plane (it has no state
// at all, so it would serve nothing, not even public apps). Recovery is automatic: the next delivery clears it.
const DefaultSyncStaleAfter = 10 * time.Minute

// syncCheckInterval is how often the watcher looks (so the transitions are logged without waiting for a request).
const syncCheckInterval = 5 * time.Second

func (s *Server) syncStaleAfter() time.Duration {
	switch {
	case s.cfg.SyncStaleAfter < 0:
		return 0 // never
	case s.cfg.SyncStaleAfter == 0:
		return DefaultSyncStaleAfter
	}
	return s.cfg.SyncStaleAfter
}

// syncAge is how long ago the control plane last got through, and whether staleness applies at all (a control plane
// is configured, and a first snapshot was applied: before that /healthz fails and nothing is served from state).
func (s *Server) syncAge() (age time.Duration, tracked bool) {
	if s.cfg.ControlPlaneURL == "" || s.cfg.ControlPlaneURL == "none" || !s.store.Synced() {
		return 0, false
	}
	last := s.store.LastContact()
	if last.IsZero() {
		return 0, false
	}
	return max(s.now().Sub(last), 0), true
}

// syncStale reports whether the state is older than the deadline, logging when that changes.
func (s *Server) syncStale() bool {
	after := s.syncStaleAfter()
	age, tracked := s.syncAge()
	stale := tracked && after > 0 && age > after
	if prev := s.stale.Swap(stale); prev != stale {
		if stale {
			s.logf("[iap] STALE: no contact from the control plane for %s (deadline %s); failing closed for apps that aren't public (503)",
				age.Round(time.Second), after)
		} else {
			s.logf("[iap] sync recovered: the control plane is reachable again; serving every app")
		}
	}
	return stale
}

// WatchSync checks the staleness deadline until ctx ends, so entering and leaving the stale state is logged even
// when no request arrives.
func (s *Server) WatchSync(ctx context.Context) {
	t := time.NewTicker(syncCheckInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.syncStale()
		}
	}
}

// syncHealth is the "sync" object of the /healthz body.
func (s *Server) syncHealth() map[string]any {
	age, tracked := s.syncAge()
	out := map[string]any{"stale": s.syncStale()}
	if tracked {
		out["last_contact_seconds_ago"] = int64(age / time.Second)
	}
	out["stale_after_seconds"] = int64(s.syncStaleAfter() / time.Second)
	return out
}

func staleUnavailable(w http.ResponseWriter) {
	renderPage(w, http.StatusServiceUnavailable, 30, 30, "Temporarily unavailable",
		"This app can't be reached right now. Try again in a few minutes.")
}
