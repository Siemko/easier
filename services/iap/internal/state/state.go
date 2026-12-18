package state

import (
	"encoding/json"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type ACLGrant struct {
	PrincipalType string `json:"principal_type"`
	PrincipalID   string `json:"principal_id"`
	Role          string `json:"role"`
}

type WebhookVerify struct {
	Type      string `json:"type"`
	Header    string `json:"header,omitempty"`
	SecretEnv string `json:"secret_env"`
	Prefix    string `json:"prefix,omitempty"`
}

type WebhookRule struct {
	Path    string         `json:"path"`
	Methods []string       `json:"methods"`
	Verify  *WebhookVerify `json:"verify,omitempty"`
}

type CronRule struct {
	Name     string `json:"name"`
	Schedule string `json:"schedule"`
	Timezone string `json:"timezone,omitempty"`
	Path     string `json:"path"`
}

type RouteRecord struct {
	AppID           string `json:"app_id"`
	Slug            string `json:"slug"`
	Hostname        string `json:"hostname"`
	RuntimeTier     string `json:"runtime_tier"`
	ActiveReleaseID string `json:"active_release_id"`
	DBEngine        string `json:"db_engine"`
	SPAFallback     bool   `json:"spa_fallback"`
	State           string `json:"state"`
	OwnerEmail      string `json:"owner_email"`
	LambdaArn       string `json:"lambda_arn,omitempty"`
	// Container apps (SQLite apps on ECS): the proxy sidecar's host:port, what the app is doing
	// (running | updating | restarting | failed) and the token the serving task expects.
	ContainerHost  string        `json:"container_host,omitempty"`
	ContainerState string        `json:"container_state,omitempty"`
	ServingToken   string        `json:"serving_token,omitempty"`
	Webhooks       []WebhookRule `json:"webhooks,omitempty"`
	Crons          []CronRule    `json:"crons,omitempty"`
	// AllowCrossSiteRequests is the manifest's `[security] allow_cross_site_requests = true`: the app opts out of the
	// proxy's refusal of credentialed cross-site unsafe requests and WebSocket upgrades (see proxy/crosssite.go).
	AllowCrossSiteRequests bool `json:"allow_cross_site_requests,omitempty"`
	// RouteVersion is bumped by the control plane whenever the app's hostname changes, and when it is deleted or
	// restored (from 1; 0: a control plane that doesn't send it); not by container-state changes or deploys. A
	// route.upsert older than the route held is stale, built before the change: dropped. A newer one claims the hostname.
	RouteVersion int64 `json:"route_version,omitempty"`
	// HostClaim is where the app's claim of its hostname falls in one order across apps (0: a control plane that doesn't
	// send it). Route versions are per app, so they can't say which of two apps took a hostname last; claims can: a
	// later claim of a name always has a higher number, whatever order the events arrive in.
	HostClaim int64 `json:"host_claim,omitempty"`
	// RunningSince is when this IAP saw ContainerState become "running" (zero: not running, or running since before
	// the IAP's first snapshot). Not part of the wire format.
	RunningSince time.Time `json:"-"`
}

// now is the clock RunningSince is read from (tests replace it).
var now = time.Now

// withRunningSince carries RunningSince over from the app's previous record, or stamps it when the container state
// just became "running". Without a previous record it is stamped only with stampUnknown (an event, not a snapshot:
// a snapshot's running app may have been running for long).
func withRunningSince(r RouteRecord, prev RouteRecord, hadPrev bool, stampUnknown bool) RouteRecord {
	switch {
	case r.ContainerState != "running":
		r.RunningSince = time.Time{}
	case hadPrev && prev.ContainerState == "running":
		r.RunningSince = prev.RunningSince
	case hadPrev || stampUnknown:
		r.RunningSince = now()
	}
	return r
}

type ACLRecord struct {
	AppID      string `json:"app_id"`
	Visibility string `json:"visibility"`
	OrgDomain  string `json:"org_domain"`
	// ACLEpoch is bumped by the control plane with every change of the app's ACL (from 1; 0: unversioned). An
	// acl.upsert at or below the epoch held is stale: dropped. Snapshots replace ACLs whatever their epoch.
	ACLEpoch int64      `json:"acl_epoch"`
	Grants   []ACLGrant `json:"grants"`
}

type ConnectorRecord struct {
	Name                string   `json:"name"`
	Kind                string   `json:"kind"`
	TargetBaseURL       string   `json:"target_base_url"`
	AllowedMethods      []string `json:"allowed_methods"`
	AllowedPathPrefixes []string `json:"allowed_path_prefixes"`
	AuthHeaderName      string   `json:"auth_header_name"`
	AuthHeaderPrefix    string   `json:"auth_header_prefix"`
	Revoked             bool     `json:"revoked"`
}

type Snapshot struct {
	EnvID        string            `json:"env_id"`
	Routes       []RouteRecord     `json:"routes"`
	ACLs         []ACLRecord       `json:"acls"`
	Connectors   []ConnectorRecord `json:"connectors,omitempty"`
	RevokedUsers map[string]int64  `json:"revoked_users"`
	// DeletedRoutes holds deleted apps' route versions (app id → version), the snapshot's tombstones.
	DeletedRoutes map[string]int64 `json:"deleted_routes,omitempty"`
}

type EnvState struct {
	RoutesByHost map[string]RouteRecord
	RoutesByID   map[string]RouteRecord
	ACLsByApp    map[string]ACLRecord
	Connectors   map[string]ConnectorRecord
	RevokedUsers map[string]int64
	// Tombstones are deleted apps' route versions: a route.upsert older than its tombstone is dropped, so a late
	// event can't revive a deleted app (or its old hostname). Replaced by each snapshot, added by route.delete.
	Tombstones map[string]int64
}

func newEmptyEnvState() *EnvState {
	return &EnvState{
		RoutesByHost: make(map[string]RouteRecord),
		RoutesByID:   make(map[string]RouteRecord),
		ACLsByApp:    make(map[string]ACLRecord),
		Connectors:   make(map[string]ConnectorRecord),
		RevokedUsers: make(map[string]int64),
		Tombstones:   make(map[string]int64),
	}
}

func (s *EnvState) clone() *EnvState {
	c := newEmptyEnvState()
	for k, v := range s.RoutesByHost {
		c.RoutesByHost[k] = v
	}
	for k, v := range s.RoutesByID {
		c.RoutesByID[k] = v
	}
	for k, v := range s.ACLsByApp {
		grants := make([]ACLGrant, len(v.Grants))
		copy(grants, v.Grants)
		v.Grants = grants
		c.ACLsByApp[k] = v
	}
	for k, v := range s.Connectors {
		c.Connectors[k] = v
	}
	for k, v := range s.RevokedUsers {
		c.RevokedUsers[k] = v
	}
	for k, v := range s.Tombstones {
		c.Tombstones[k] = v
	}
	return c
}

// dropHostOf removes the hostname index entry of a route being replaced or deleted, but only while the entry still
// belongs to that app. A hostname is reused (a rename, or a deleted app's name going to a new app), so if events arrive
// out of order the entry may already be another app's, and removing it would take that app offline.
func (s *EnvState) dropHostOf(route RouteRecord) {
	host := strings.ToLower(route.Hostname)
	if cur, ok := s.RoutesByHost[host]; ok && cur.AppID == route.AppID {
		delete(s.RoutesByHost, host)
	}
}

// SecretsInvalidator drops cached control documents when sync events say they
// may have changed. Implemented by docs.Cache; defined here to avoid an import.
type SecretsInvalidator interface {
	InvalidateApp(appID string)
	InvalidateConnectors()
	InvalidateAll()
}

type Store struct {
	mu          sync.Mutex
	ptr         atomic.Pointer[EnvState]
	invalidator SecretsInvalidator
	// synced is set by the first snapshot and never cleared: losing the stream later keeps the last known state.
	synced atomic.Bool
	// lastContact is when the control plane last got through (unix nanoseconds): a snapshot, an event or a
	// keepalive. The proxy compares it with its staleness deadline (proxy.Server.syncStale).
	lastContact atomic.Int64
}

// Synced reports whether a snapshot from the control plane was ever applied.
func (s *Store) Synced() bool {
	return s.synced.Load()
}

// Touch records contact with the control plane now: the sync stream delivered something (a snapshot, an event, a
// keepalive), so the state held is as fresh as the stream.
func (s *Store) Touch() {
	s.TouchAt(now())
}

// TouchAt records contact at t (Touch with the clock supplied: tests drive staleness with it).
func (s *Store) TouchAt(t time.Time) {
	s.lastContact.Store(t.UnixNano())
}

// LastContact is when Touch was last called (or a snapshot applied); the zero time before any.
func (s *Store) LastContact() time.Time {
	ns := s.lastContact.Load()
	if ns == 0 {
		return time.Time{}
	}
	return time.Unix(0, ns)
}

func NewStore() *Store {
	s := &Store{}
	s.ptr.Store(newEmptyEnvState())
	return s
}

// SetSecretsInvalidator registers the cache to notify on snapshot,
// app.secrets, route.delete and connector.upsert events.
func (s *Store) SetSecretsInvalidator(inv SecretsInvalidator) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.invalidator = inv
}

func (s *Store) Load() *EnvState {
	return s.ptr.Load()
}

// ApplySnapshot replaces the whole state. Events may have been missed while
// disconnected, so every cached control document is invalidated too.
func (s *Store) ApplySnapshot(snap Snapshot) {
	inv := s.applySnapshot(snap)
	s.synced.Store(true)
	s.Touch()
	if inv != nil {
		inv.InvalidateAll()
	}
}

func (s *Store) applySnapshot(snap Snapshot) SecretsInvalidator {
	s.mu.Lock()
	defer s.mu.Unlock()

	prevState := s.ptr.Load()
	next := newEmptyEnvState()
	for _, r := range snap.Routes {
		// Defence in depth: a tombstone at or above the route's version means the app was deleted after that route
		// was read (a control plane that read them apart); the route is stale.
		if tomb, dead := snap.DeletedRoutes[r.AppID]; dead && r.RouteVersion > 0 && tomb >= r.RouteVersion {
			continue
		}
		prev, hadPrev := prevState.RoutesByID[r.AppID]
		r = withRunningSince(r, prev, hadPrev, false)
		host := strings.ToLower(r.Hostname)
		next.RoutesByHost[host] = r
		next.RoutesByID[r.AppID] = r
	}
	for _, a := range snap.ACLs {
		if _, dropped := snap.DeletedRoutes[a.AppID]; dropped {
			if _, live := next.RoutesByID[a.AppID]; !live {
				continue
			}
		}
		next.ACLsByApp[a.AppID] = a
	}
	for _, con := range snap.Connectors {
		next.Connectors[con.Name] = con
	}
	for uid, ver := range snap.RevokedUsers {
		next.RevokedUsers[uid] = ver
	}
	for appID, ver := range snap.DeletedRoutes {
		if _, live := next.RoutesByID[appID]; !live {
			next.Tombstones[appID] = ver
		}
	}
	s.ptr.Store(next)
	return s.invalidator
}

// ApplyEvent decodes a control-plane sync event and applies it atomically.
// Unknown event types are ignored.
func (s *Store) ApplyEvent(eventType string, raw json.RawMessage) error {
	if eventType == "snapshot" {
		var snap Snapshot
		if err := json.Unmarshal(raw, &snap); err != nil {
			return err
		}
		s.ApplySnapshot(snap)
		return nil
	}

	ev, err := decodeEvent(eventType, raw)
	if err != nil {
		return err
	}

	s.mu.Lock()
	if ev.mutate != nil {
		next := s.ptr.Load().clone()
		ev.mutate(next)
		s.ptr.Store(next)
	}
	inv := s.invalidator
	s.mu.Unlock()

	if ev.invalidate != nil && inv != nil {
		ev.invalidate(inv)
	}
	return nil
}

type decodedEvent struct {
	mutate     func(*EnvState)
	invalidate func(SecretsInvalidator)
}

// decodeEvent parses an incremental event payload into the mutation to apply
// to a cloned EnvState and/or the cached documents to invalidate. Both are nil
// for unknown event types.
func decodeEvent(eventType string, raw json.RawMessage) (decodedEvent, error) {
	switch eventType {
	case "route.upsert":
		var payload struct {
			Route RouteRecord `json:"route"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			return decodedEvent{}, err
		}
		return decodedEvent{mutate: func(next *EnvState) {
			prev, ok := next.RoutesByID[payload.Route.AppID]
			version := payload.Route.RouteVersion
			if ok && version > 0 && version < prev.RouteVersion {
				return
			}
			// A restore is strictly newer than its delete: an upsert at the tombstone's version or older is stale.
			if tomb, dead := next.Tombstones[payload.Route.AppID]; !ok && dead && version > 0 && version <= tomb {
				return
			}
			delete(next.Tombstones, payload.Route.AppID)
			host := strings.ToLower(payload.Route.Hostname)
			// A create, a rename onto this name, or any upsert with a newer route version claims the hostname. The
			// control plane bumps route_version only for a route-shaping change (hostname, delete, restore), never for a
			// container-state change, a deploy or a refresh, so a newer version means the app took the name after the
			// version the IAP holds, even if it arrives after events of the other app that held the name in between. A
			// refresh at the version held (or an unversioned one) of the hostname the app already has only updates its
			// own entry: if the entry is empty, the app's route was dropped from the index and a refresh doesn't
			// resurrect it.
			claims := !ok || strings.ToLower(prev.Hostname) != host || (version > 0 && version > prev.RouteVersion)
			cur, held := next.RoutesByHost[host]
			var write bool
			switch {
			case !held:
				write = claims
			case cur.AppID == payload.Route.AppID:
				write = true
			case payload.Route.HostClaim > 0 && cur.HostClaim > 0:
				// Another app's entry: whichever app claimed the name later keeps it. An older claim delivered after a
				// newer one (out of order) must not take it, or the newer holder's move away would leave the name empty.
				write = payload.Route.HostClaim > cur.HostClaim
			default:
				// Without claim numbers (a control plane that doesn't send them): a claim replaces another app's entry
				// (a stale one, when events arrive in commit order); a refresh never takes it.
				write = claims
			}
			if ok {
				next.dropHostOf(prev)
			}
			r := withRunningSince(payload.Route, prev, ok, true)
			if write {
				next.RoutesByHost[host] = r
			}
			next.RoutesByID[r.AppID] = r
		}}, nil

	case "route.delete":
		var payload struct {
			AppID        string `json:"app_id"`
			RouteVersion int64  `json:"route_version,omitempty"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			return decodedEvent{}, err
		}
		return decodedEvent{mutate: func(next *EnvState) {
			version := payload.RouteVersion
			if prev, ok := next.RoutesByID[payload.AppID]; ok {
				// A delete older than the live route (it was restored since): stale.
				if version > 0 && version < prev.RouteVersion {
					return
				}
				version = max(version, prev.RouteVersion)
				next.dropHostOf(prev)
				delete(next.RoutesByID, payload.AppID)
				delete(next.ACLsByApp, payload.AppID)
			}
			// Monotonic: a late, older delete never lowers a tombstone.
			if version = max(version, next.Tombstones[payload.AppID]); version > 0 {
				next.Tombstones[payload.AppID] = version
			}
		}, invalidate: func(inv SecretsInvalidator) {
			inv.InvalidateApp(payload.AppID)
		}}, nil

	case "acl.upsert":
		var payload struct {
			ACL ACLRecord `json:"acl"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			return decodedEvent{}, err
		}
		return decodedEvent{mutate: func(next *EnvState) {
			// Versioned (an epoch from 1): an ACL at or below the epoch held is stale, built before a change already
			// applied (e.g. a grant delayed past its revocation): dropped. Every change bumps the epoch, so an equal one
			// is the same ACL. Unversioned (0: a control plane that doesn't send it) applies as before.
			if prev, ok := next.ACLsByApp[payload.ACL.AppID]; ok && payload.ACL.ACLEpoch > 0 && payload.ACL.ACLEpoch <= prev.ACLEpoch {
				return
			}
			next.ACLsByApp[payload.ACL.AppID] = payload.ACL
		}}, nil

	case "app.state":
		var payload struct {
			AppID string `json:"app_id"`
			State string `json:"state"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			return decodedEvent{}, err
		}
		return decodedEvent{mutate: func(next *EnvState) {
			if r, ok := next.RoutesByID[payload.AppID]; ok {
				r.State = payload.State
				next.RoutesByID[payload.AppID] = r
				// Only while the hostname is still this app's: it may have moved to another app since, or the app may
				// be gone from the index (an empty entry isn't brought back by a state change).
				if cur, held := next.RoutesByHost[strings.ToLower(r.Hostname)]; held && cur.AppID == r.AppID {
					next.RoutesByHost[strings.ToLower(r.Hostname)] = r
				}
			}
		}}, nil

	case "user.revoked":
		var payload struct {
			UserID        string `json:"user_id"`
			MinSessionVer int64  `json:"min_session_ver"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			return decodedEvent{}, err
		}
		return decodedEvent{mutate: func(next *EnvState) {
			next.RevokedUsers[payload.UserID] = payload.MinSessionVer
		}}, nil

	case "connector.upsert":
		var payload struct {
			Connector ConnectorRecord `json:"connector"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			return decodedEvent{}, err
		}
		return decodedEvent{mutate: func(next *EnvState) {
			next.Connectors[payload.Connector.Name] = payload.Connector
		}, invalidate: func(inv SecretsInvalidator) {
			inv.InvalidateConnectors()
		}}, nil

	case "app.secrets":
		var payload struct {
			AppID string `json:"app_id"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			return decodedEvent{}, err
		}
		return decodedEvent{invalidate: func(inv SecretsInvalidator) {
			inv.InvalidateApp(payload.AppID)
		}}, nil
	}
	return decodedEvent{}, nil
}

func (s *Store) ConnectorByName(name string) (ConnectorRecord, bool) {
	c, ok := s.ptr.Load().Connectors[name]
	return c, ok
}

func (s *Store) RouteForHost(host string) (RouteRecord, bool) {
	h := strings.ToLower(stripPort(host))
	r, ok := s.ptr.Load().RoutesByHost[h]
	return r, ok
}

func (s *Store) ACLForApp(appID string) (ACLRecord, bool) {
	a, ok := s.ptr.Load().ACLsByApp[appID]
	return a, ok
}

func (s *Store) IsUserRevoked(userID string, sessionVer int64) bool {
	minVer, ok := s.ptr.Load().RevokedUsers[userID]
	return ok && sessionVer < minVer
}

func (s *Store) EvaluateRole(appID, userID, email, orgDomain string) string {
	acl, ok := s.ACLForApp(appID)
	if !ok {
		return ""
	}
	lowerEmail := strings.ToLower(email)
	for _, g := range acl.Grants {
		if g.PrincipalType == "user" && g.PrincipalID == userID {
			return g.Role
		}
		if g.PrincipalType == "invite_email" && strings.ToLower(g.PrincipalID) == lowerEmail {
			return g.Role
		}
	}
	if acl.Visibility == "org" && acl.OrgDomain != "" && strings.EqualFold(acl.OrgDomain, orgDomain) {
		return "user"
	}
	if acl.Visibility == "public" {
		return "user"
	}
	return ""
}

func stripPort(hostport string) string {
	if idx := strings.LastIndex(hostport, ":"); idx != -1 && !strings.Contains(hostport[idx:], "]") {
		return hostport[:idx]
	}
	return hostport
}
