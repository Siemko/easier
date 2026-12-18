package state

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
)

func mustApply(t *testing.T, s *Store, eventType, payload string) {
	t.Helper()
	if err := s.ApplyEvent(eventType, json.RawMessage(payload)); err != nil {
		t.Fatalf("ApplyEvent(%s): %v", eventType, err)
	}
}

func TestApplyEventSnapshotAndIncrementalUpdates(t *testing.T) {
	s := NewStore()

	mustApply(t, s, "snapshot", `{
		"env_id": "local",
		"routes": [{"app_id": "app_1", "slug": "one", "hostname": "One.Example.com", "state": "active"}],
		"acls": [{"app_id": "app_1", "visibility": "public"}],
		"connectors": [{"name": "gh", "target_base_url": "https://api.github.com"}],
		"revoked_users": {"usr_1": 3}
	}`)

	if r, ok := s.RouteForHost("one.example.com:443"); !ok || r.AppID != "app_1" {
		t.Fatalf("expected snapshot route for host, got %+v ok=%v", r, ok)
	}
	if _, ok := s.ACLForApp("app_1"); !ok {
		t.Fatal("expected snapshot ACL")
	}
	if c, ok := s.ConnectorByName("gh"); !ok || c.TargetBaseURL != "https://api.github.com" {
		t.Fatalf("expected snapshot connector, got %+v ok=%v", c, ok)
	}
	if !s.IsUserRevoked("usr_1", 2) || s.IsUserRevoked("usr_1", 3) {
		t.Fatal("expected revocation min version 3 from snapshot")
	}

	// Renaming the hostname must drop the old host mapping.
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_1","slug":"one","hostname":"renamed.example.com","state":"active"}}`)
	if _, ok := s.RouteForHost("one.example.com"); ok {
		t.Fatal("old hostname should be unmapped after route.upsert")
	}
	if r, ok := s.RouteForHost("renamed.example.com"); !ok || r.AppID != "app_1" {
		t.Fatalf("expected renamed route, got %+v ok=%v", r, ok)
	}

	mustApply(t, s, "connector.upsert", `{"type":"connector.upsert","connector":{"name":"gh","target_base_url":"https://api.github.com","revoked":true}}`)
	mustApply(t, s, "connector.upsert", `{"type":"connector.upsert","connector":{"name":"slack","target_base_url":"https://slack.com/api"}}`)
	if c, _ := s.ConnectorByName("gh"); !c.Revoked {
		t.Fatal("expected connector gh to be revoked after upsert")
	}
	if _, ok := s.ConnectorByName("slack"); !ok {
		t.Fatal("expected new connector slack")
	}

	mustApply(t, s, "route.delete", `{"type":"route.delete","app_id":"app_1"}`)
	if _, ok := s.RouteForHost("renamed.example.com"); ok {
		t.Fatal("route should be removed after route.delete")
	}
	if _, ok := s.ACLForApp("app_1"); ok {
		t.Fatal("ACL should be removed with its route")
	}

	// A fresh snapshot replaces all state, including connectors.
	mustApply(t, s, "snapshot", `{"env_id":"local","routes":[],"acls":[],"revoked_users":{}}`)
	if _, ok := s.ConnectorByName("slack"); ok {
		t.Fatal("snapshot should replace connectors")
	}

	if err := s.ApplyEvent("route.upsert", json.RawMessage(`{not json`)); err == nil {
		t.Fatal("expected decode error for malformed payload")
	}
	mustApply(t, s, "some.future.event", `{}`)
}

type recordingInvalidator struct {
	calls []string
}

func (r *recordingInvalidator) InvalidateApp(appID string) { r.calls = append(r.calls, "app:"+appID) }
func (r *recordingInvalidator) InvalidateConnectors()      { r.calls = append(r.calls, "connectors") }
func (r *recordingInvalidator) InvalidateAll()             { r.calls = append(r.calls, "all") }

func TestSyncEventsInvalidateCachedSecrets(t *testing.T) {
	s := NewStore()
	inv := &recordingInvalidator{}
	s.SetSecretsInvalidator(inv)

	mustApply(t, s, "snapshot", `{"env_id":"local","routes":[{"app_id":"app_1","hostname":"one.example.com","state":"active"}],"acls":[],"revoked_users":{}}`)
	before := s.Load()
	mustApply(t, s, "app.secrets", `{"type":"app.secrets","app_id":"app_1"}`)
	if s.Load() != before {
		t.Fatal("app.secrets must not change routing state")
	}
	mustApply(t, s, "connector.upsert", `{"type":"connector.upsert","connector":{"name":"gh","target_base_url":"https://api.github.com"}}`)
	mustApply(t, s, "route.delete", `{"type":"route.delete","app_id":"app_1"}`)
	mustApply(t, s, "acl.upsert", `{"type":"acl.upsert","acl":{"app_id":"app_2","visibility":"public"}}`)

	want := []string{"all", "app:app_1", "connectors", "app:app_1"}
	if len(inv.calls) != len(want) {
		t.Fatalf("invalidations = %v, want %v", inv.calls, want)
	}
	for i := range want {
		if inv.calls[i] != want[i] {
			t.Fatalf("invalidations = %v, want %v", inv.calls, want)
		}
	}
	if err := s.ApplyEvent("app.secrets", json.RawMessage(`{not json`)); err == nil {
		t.Fatal("expected decode error for malformed app.secrets payload")
	}
}

func TestContainerRouteFields(t *testing.T) {
	s := NewStore()
	mustApply(t, s, "route.upsert", `{"route": {
		"app_id": "app_c", "slug": "c", "hostname": "c.example.com", "runtime_tier": "container", "state": "active",
		"container_host": "app-abc.easier-hosted-dev.internal:8088", "container_state": "running", "serving_token": "tok"
	}}`)
	r, ok := s.RouteForHost("c.example.com")
	if !ok || r.ContainerHost != "app-abc.easier-hosted-dev.internal:8088" || r.ContainerState != "running" || r.ServingToken != "tok" {
		t.Fatalf("route %+v ok=%v", r, ok)
	}
}

func TestRunningSince(t *testing.T) {
	clock := time.Date(2026, 12, 11, 12, 37, 26, 0, time.UTC)
	now = func() time.Time { return clock }
	t.Cleanup(func() { now = time.Now })
	upsert := func(s *Store, containerState, token string) RouteRecord {
		t.Helper()
		mustApply(t, s, "route.upsert", `{"route": {"app_id": "app_c", "hostname": "c.example.com",
			"runtime_tier": "container", "container_state": "`+containerState+`", "serving_token": "`+token+`"}}`)
		r, _ := s.RouteForHost("c.example.com")
		return r
	}
	snapshot := func(s *Store, containerState string) RouteRecord {
		t.Helper()
		s.ApplySnapshot(Snapshot{Routes: []RouteRecord{{AppID: "app_c", Hostname: "c.example.com",
			RuntimeTier: "container", ContainerState: containerState}}})
		r, _ := s.RouteForHost("c.example.com")
		return r
	}

	s := NewStore()
	// Running since before the IAP's first snapshot: unknown.
	if r := snapshot(s, "running"); !r.RunningSince.IsZero() {
		t.Fatalf("first snapshot: RunningSince = %v", r.RunningSince)
	}
	if r := upsert(s, "asleep", ""); !r.RunningSince.IsZero() {
		t.Fatalf("asleep: RunningSince = %v", r.RunningSince)
	}
	woke := clock
	if r := upsert(s, "running", "tok1"); !r.RunningSince.Equal(woke) {
		t.Fatalf("woke: RunningSince = %v, want %v", r.RunningSince, woke)
	}
	clock = clock.Add(time.Minute)
	// Still running (another token, an app.state event, a snapshot after a reconnect): unchanged.
	if r := upsert(s, "running", "tok2"); !r.RunningSince.Equal(woke) {
		t.Fatalf("still running: RunningSince = %v, want %v", r.RunningSince, woke)
	}
	mustApply(t, s, "app.state", `{"app_id": "app_c", "state": "active"}`)
	if r := snapshot(s, "running"); !r.RunningSince.Equal(woke) {
		t.Fatalf("snapshot while running: RunningSince = %v, want %v", r.RunningSince, woke)
	}
	// Became running while the stream was down: stamped when the snapshot arrives.
	snapshot(s, "waking")
	if r := snapshot(s, "running"); !r.RunningSince.Equal(clock) {
		t.Fatalf("snapshot after waking: RunningSince = %v, want %v", r.RunningSince, clock)
	}
	// A route first seen in an event, running: it just became routable.
	s2 := NewStore()
	if r := upsert(s2, "running", "tok1"); !r.RunningSince.Equal(clock) {
		t.Fatalf("new route: RunningSince = %v, want %v", r.RunningSince, clock)
	}
}

// A route.upsert built before the app's hostname last changed (e.g. a deploy's, published after an app-domain move's
// resync) must not bring the old hostname back.
func TestStaleRouteUpsertIsDropped(t *testing.T) {
	s := NewStore()
	mustApply(t, s, "snapshot", `{"env_id":"hosted-dev","routes":[
		{"app_id":"app_1","slug":"board","hostname":"board.easierapps.online","route_version":2,"state":"active","active_release_id":"rel_1"}
	],"acls":[],"revoked_users":{}}`)

	// Delayed: built from the row before the move (version 1, old hostname, a newer release).
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_1","slug":"board","hostname":"board.apps.easier.sh","route_version":1,"state":"active","active_release_id":"rel_2"}}`)
	if _, ok := s.RouteForHost("board.apps.easier.sh"); ok {
		t.Fatal("a stale upsert brought the old hostname back")
	}
	if r, ok := s.RouteForHost("board.easierapps.online"); !ok || r.ActiveReleaseID != "rel_1" || r.RouteVersion != 2 {
		t.Fatalf("expected the moved route untouched, got %+v ok=%v", r, ok)
	}

	// The same version applies (any other change of the route), as does a newer one.
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_1","slug":"board","hostname":"board.easierapps.online","route_version":2,"state":"active","active_release_id":"rel_2"}}`)
	if r, _ := s.RouteForHost("board.easierapps.online"); r.ActiveReleaseID != "rel_2" {
		t.Fatalf("an upsert of the current version must apply, got %+v", r)
	}
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_1","slug":"board-2","hostname":"board-2.easierapps.online","route_version":3,"state":"active"}}`)
	if _, ok := s.RouteForHost("board.easierapps.online"); ok {
		t.Fatal("a newer version (a rename) must replace the route")
	}
	if _, ok := s.RouteForHost("board-2.easierapps.online"); !ok {
		t.Fatal("expected the renamed route")
	}

	// A control plane that doesn't send versions (an older image) is applied as before.
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_1","slug":"board-3","hostname":"board-3.easierapps.online","state":"active"}}`)
	if _, ok := s.RouteForHost("board-3.easierapps.online"); !ok {
		t.Fatal("an unversioned upsert must apply")
	}
}

// A deleted app isn't in the snapshot's routes, so its version comes from the snapshot's tombstones (or the
// route.delete event): a late pre-move or pre-delete upsert must not revive it under its old hostname.
func TestStaleUpsertOfDeletedAppIsDropped(t *testing.T) {
	s := NewStore()
	// After the move: app_gone was deleted (version 3 after its move and its delete).
	mustApply(t, s, "snapshot", `{"env_id":"hosted-dev","routes":[],"acls":[],"revoked_users":{},"deleted_routes":{"app_gone":3}}`)
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_gone","slug":"gone","hostname":"gone.apps.easier.sh","route_version":1,"state":"active"}}`)
	if _, ok := s.RouteForHost("gone.apps.easier.sh"); ok {
		t.Fatal("a stale upsert revived a deleted app under its old hostname")
	}

	// Deleted by an event: the tombstone takes the event's version.
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_2","slug":"two","hostname":"two.easierapps.online","route_version":4,"state":"active"}}`)
	mustApply(t, s, "route.delete", `{"type":"route.delete","app_id":"app_2","route_version":5}`)
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_2","slug":"two","hostname":"two.easierapps.online","route_version":4,"state":"active"}}`)
	if _, ok := s.RouteForHost("two.easierapps.online"); ok {
		t.Fatal("an upsert from before the delete revived the app")
	}
	// Restored (a reopened PR's preview): a newer version applies and clears the tombstone.
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_2","slug":"two","hostname":"two.easierapps.online","route_version":6,"state":"active"}}`)
	if _, ok := s.RouteForHost("two.easierapps.online"); !ok {
		t.Fatal("a newer upsert must restore the app")
	}
	if _, dead := s.Load().Tombstones["app_2"]; dead {
		t.Fatal("the restore must clear the tombstone")
	}

	// An unversioned delete (an older control plane) keeps the route's own version as the tombstone.
	mustApply(t, s, "route.delete", `{"type":"route.delete","app_id":"app_2"}`)
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_2","slug":"two","hostname":"two.apps.easier.sh","route_version":5,"state":"active"}}`)
	if _, ok := s.RouteForHost("two.apps.easier.sh"); ok {
		t.Fatal("an upsert older than the deleted route revived it")
	}
	// The next snapshot replaces the tombstones; an unknown app's upsert applies.
	mustApply(t, s, "snapshot", `{"env_id":"hosted-dev","routes":[],"acls":[],"revoked_users":{}}`)
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_new","slug":"new","hostname":"new.easierapps.online","route_version":1,"state":"active"}}`)
	if _, ok := s.RouteForHost("new.easierapps.online"); !ok {
		t.Fatal("a new app's upsert must apply")
	}
}

// Deletes and restores arriving out of order: versions decide, never arrival order.
func TestDeleteAndRestoreOrdering(t *testing.T) {
	route := func(v int) string {
		return fmt.Sprintf(`{"type":"route.upsert","route":{"app_id":"app_1","slug":"one","hostname":"one.easierapps.online","route_version":%d,"state":"active"}}`, v)
	}
	del := func(v int) string {
		return fmt.Sprintf(`{"type":"route.delete","app_id":"app_1","route_version":%d}`, v)
	}
	live := func(s *Store) bool { _, ok := s.RouteForHost("one.easierapps.online"); return ok }

	t.Run("a delayed delete doesn't remove the newer restored route", func(t *testing.T) {
		s := NewStore()
		mustApply(t, s, "snapshot", `{"env_id":"e","routes":[],"acls":[],"revoked_users":{}}`)
		mustApply(t, s, "route.upsert", route(4))
		mustApply(t, s, "route.upsert", route(6))
		mustApply(t, s, "route.delete", del(5))
		if !live(s) {
			t.Fatal("a delete older than the live route removed it")
		}
	})

	t.Run("a late, older delete never lowers the tombstone", func(t *testing.T) {
		s := NewStore()
		mustApply(t, s, "snapshot", `{"env_id":"e","routes":[],"acls":[],"revoked_users":{},"deleted_routes":{"app_1":5}}`)
		mustApply(t, s, "route.delete", del(3))
		if got := s.Load().Tombstones["app_1"]; got != 5 {
			t.Fatalf("tombstone lowered to %d", got)
		}
		mustApply(t, s, "route.upsert", route(4))
		if live(s) {
			t.Fatal("an upsert older than the tombstone revived the app")
		}
	})

	t.Run("an upsert at the tombstone's version is dropped; a newer restore applies", func(t *testing.T) {
		s := NewStore()
		mustApply(t, s, "snapshot", `{"env_id":"e","routes":[],"acls":[],"revoked_users":{},"deleted_routes":{"app_1":5}}`)
		mustApply(t, s, "route.upsert", route(5))
		if live(s) {
			t.Fatal("an upsert at the tombstone's version revived the app")
		}
		mustApply(t, s, "route.upsert", route(6))
		if !live(s) {
			t.Fatal("the restore (newer than the delete) must apply")
		}
		// The delete that matches the live route's version applies.
		mustApply(t, s, "route.delete", del(7))
		if live(s) {
			t.Fatal("a delete newer than the route must remove it")
		}
	})
}

// A snapshot whose live route is older than the same app's tombstone (a delete committed between the control plane's
// reads) installs no route: the tombstone wins. A route newer than its tombstone (restored) stays live.
func TestSnapshotHonoursNewerTombstone(t *testing.T) {
	s := NewStore()
	mustApply(t, s, "snapshot", `{"env_id":"e","routes":[
		{"app_id":"app_1","slug":"one","hostname":"one.easierapps.online","route_version":1,"state":"active"},
		{"app_id":"app_2","slug":"two","hostname":"two.easierapps.online","route_version":3,"state":"active"}
	],"acls":[{"app_id":"app_1","visibility":"public"},{"app_id":"app_2","visibility":"public"}],
	"revoked_users":{},"deleted_routes":{"app_1":2,"app_2":2}}`)
	if _, ok := s.RouteForHost("one.easierapps.online"); ok {
		t.Fatal("a route older than its tombstone was installed")
	}
	if _, ok := s.ACLForApp("app_1"); ok {
		t.Fatal("the dropped route's ACL was installed")
	}
	if got := s.Load().Tombstones["app_1"]; got != 2 {
		t.Fatalf("expected tombstone 2, got %d", got)
	}
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_1","slug":"one","hostname":"one.easierapps.online","route_version":1,"state":"active"}}`)
	if _, ok := s.RouteForHost("one.easierapps.online"); ok {
		t.Fatal("a late upsert revived it")
	}
	if _, ok := s.RouteForHost("two.easierapps.online"); !ok {
		t.Fatal("a route newer than its tombstone (restored) must stay live")
	}
	if _, dead := s.Load().Tombstones["app_2"]; dead {
		t.Fatal("a live route keeps no tombstone")
	}
}

// ACL events delivered out of order: the epoch decides, never arrival order. A grant published before its revocation
// but delivered after it must not restore access.
func TestStaleACLUpsertIsDropped(t *testing.T) {
	acl := func(epoch int, visibility string, grantees ...string) string {
		grants := ""
		for i, g := range grantees {
			if i > 0 {
				grants += ","
			}
			grants += fmt.Sprintf(`{"principal_type":"invite_email","principal_id":%q,"role":"user"}`, g)
		}
		epochField := ""
		if epoch > 0 {
			epochField = fmt.Sprintf(`,"acl_epoch":%d`, epoch)
		}
		return fmt.Sprintf(`{"type":"acl.upsert","acl":{"app_id":"app_1","visibility":%q%s,"grants":[%s]}}`, visibility, epochField, grants)
	}
	role := func(s *Store, email string) string { return s.EvaluateRole("app_1", "", email, "") }
	snapshot := func(epoch int, grantees string) string {
		return fmt.Sprintf(`{"env_id":"e","routes":[{"app_id":"app_1","slug":"one","hostname":"one.easierapps.online","state":"active"}],
			"acls":[{"app_id":"app_1","visibility":"restricted","acl_epoch":%d,"grants":[%s]}],"revoked_users":{}}`, epoch, grantees)
	}
	bob := `{"principal_type":"invite_email","principal_id":"bob@acme.com","role":"user"}`

	t.Run("a delayed grant doesn't overwrite a newer revocation", func(t *testing.T) {
		s := NewStore()
		mustApply(t, s, "snapshot", snapshot(1, ""))
		mustApply(t, s, "acl.upsert", acl(3, "restricted"))                 // bob revoked (epoch 3)
		mustApply(t, s, "acl.upsert", acl(2, "restricted", "bob@acme.com")) // bob granted (epoch 2), delivered late
		if got := role(s, "bob@acme.com"); got != "" {
			t.Fatalf("a stale grant restored access: role %q", got)
		}
		if a, _ := s.ACLForApp("app_1"); a.ACLEpoch != 3 {
			t.Fatalf("expected epoch 3 kept, got %d", a.ACLEpoch)
		}
	})

	t.Run("an upsert at the held epoch is dropped (it is the ACL held)", func(t *testing.T) {
		s := NewStore()
		mustApply(t, s, "snapshot", snapshot(4, ""))
		mustApply(t, s, "acl.upsert", acl(4, "public")) // the same epoch: the ACL held already
		if got := role(s, "anyone@else.com"); got != "" {
			t.Fatalf("an upsert at the held epoch was applied: role %q", got)
		}
	})

	t.Run("a newer epoch applies, in order", func(t *testing.T) {
		s := NewStore()
		mustApply(t, s, "snapshot", snapshot(1, ""))
		mustApply(t, s, "acl.upsert", acl(2, "restricted", "bob@acme.com"))
		if got := role(s, "bob@acme.com"); got != "user" {
			t.Fatalf("expected bob granted, got %q", got)
		}
		mustApply(t, s, "acl.upsert", acl(3, "restricted"))
		if got := role(s, "bob@acme.com"); got != "" {
			t.Fatalf("expected bob revoked, got %q", got)
		}
	})

	t.Run("a snapshot replaces the ACL whatever its epoch", func(t *testing.T) {
		s := NewStore()
		mustApply(t, s, "snapshot", snapshot(1, ""))
		mustApply(t, s, "acl.upsert", acl(9, "public"))
		mustApply(t, s, "snapshot", snapshot(5, bob))
		if got := role(s, "anyone@else.com"); got != "" {
			t.Fatalf("the snapshot's ACL must replace the held one, got role %q", got)
		}
		if got := role(s, "bob@acme.com"); got != "user" {
			t.Fatalf("expected the snapshot's grant, got %q", got)
		}
		// Events replayed after the snapshot (already in it) are dropped; newer ones apply.
		mustApply(t, s, "acl.upsert", acl(4, "restricted"))
		if got := role(s, "bob@acme.com"); got != "user" {
			t.Fatalf("an event older than the snapshot was applied: role %q", got)
		}
		mustApply(t, s, "acl.upsert", acl(6, "restricted"))
		if got := role(s, "bob@acme.com"); got != "" {
			t.Fatalf("a newer event must apply, got %q", got)
		}
	})

	t.Run("unversioned events (an older control plane) apply as before", func(t *testing.T) {
		s := NewStore()
		mustApply(t, s, "snapshot", snapshot(7, ""))
		mustApply(t, s, "acl.upsert", acl(0, "restricted", "bob@acme.com"))
		if got := role(s, "bob@acme.com"); got != "user" {
			t.Fatalf("an unversioned upsert must apply, got %q", got)
		}
		// Held unversioned: any versioned upsert applies.
		mustApply(t, s, "acl.upsert", acl(1, "restricted"))
		if got := role(s, "bob@acme.com"); got != "" {
			t.Fatalf("a versioned upsert over an unversioned ACL must apply, got %q", got)
		}
	})

	t.Run("an app without an ACL takes any upsert", func(t *testing.T) {
		s := NewStore()
		mustApply(t, s, "snapshot", `{"env_id":"e","routes":[],"acls":[],"revoked_users":{}}`)
		mustApply(t, s, "acl.upsert", acl(1, "restricted", "bob@acme.com"))
		if got := role(s, "bob@acme.com"); got != "user" {
			t.Fatalf("expected the first ACL applied, got %q", got)
		}
	})
}

// The control plane publishes an app's ACL before its route: after a delete, the restore's ACL arrives while the app
// has no route (kept), and its route then serves with it, never with an ACL from before the delete.
func TestACLBeforeRouteOnRestore(t *testing.T) {
	s := NewStore()
	mustApply(t, s, "snapshot", `{"env_id":"e","routes":[{"app_id":"app_1","slug":"one","hostname":"one.easierapps.online","route_version":1,"state":"active"}],
		"acls":[{"app_id":"app_1","visibility":"public","acl_epoch":2,"grants":[]}],"revoked_users":{}}`)
	mustApply(t, s, "route.delete", `{"type":"route.delete","app_id":"app_1","route_version":2}`)
	mustApply(t, s, "acl.upsert", `{"type":"acl.upsert","acl":{"app_id":"app_1","visibility":"restricted","acl_epoch":4,"grants":[]}}`)
	if a, ok := s.ACLForApp("app_1"); !ok || a.ACLEpoch != 4 {
		t.Fatalf("an ACL for an app without a route must be kept, got %+v ok=%v", a, ok)
	}
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_1","slug":"one","hostname":"one.easierapps.online","route_version":3,"state":"active"}}`)
	if _, ok := s.RouteForHost("one.easierapps.online"); !ok {
		t.Fatal("the restore must apply")
	}
	if got := s.EvaluateRole("app_1", "", "anyone@else.com", ""); got != "" {
		t.Fatalf("the restored route served with the ACL from before its delete: role %q", got)
	}
}

// A hostname is reused (a rename, or a deleted app's name going to a new app). If events arrive out of order, an
// app's delete, rename or state change must never take the hostname index entry of the app that holds it now.
func TestHostnameIndexEntryOfAnotherAppIsKept(t *testing.T) {
	const host = "board.easierapps.online"
	seed := func(t *testing.T) *Store {
		t.Helper()
		s := NewStore()
		mustApply(t, s, "snapshot", `{"env_id":"hosted-dev","routes":[
			{"app_id":"app_a","slug":"board","hostname":"`+host+`","route_version":1,"state":"active"}
		],"acls":[],"revoked_users":{}}`)
		// B takes A's hostname before A's own event (a delete or a rename) is applied.
		mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_b","slug":"board","hostname":"`+host+`","route_version":1,"state":"active"}}`)
		if r, ok := s.RouteForHost(host); !ok || r.AppID != "app_b" {
			t.Fatalf("setup: expected app_b on %s, got %+v ok=%v", host, r, ok)
		}
		return s
	}
	assertB := func(t *testing.T, s *Store) {
		t.Helper()
		if r, ok := s.RouteForHost(host); !ok || r.AppID != "app_b" {
			t.Fatalf("app_b's route was removed or replaced, got %+v ok=%v", r, ok)
		}
	}

	t.Run("delete of A leaves B's route", func(t *testing.T) {
		s := seed(t)
		mustApply(t, s, "route.delete", `{"type":"route.delete","app_id":"app_a","route_version":2}`)
		assertB(t, s)
		if _, ok := s.Load().RoutesByID["app_a"]; ok {
			t.Fatal("app_a must still be deleted")
		}
		if s.Load().Tombstones["app_a"] != 2 {
			t.Fatalf("expected app_a's tombstone, got %v", s.Load().Tombstones)
		}
	})

	t.Run("rename of A leaves B's route", func(t *testing.T) {
		s := seed(t)
		mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_a","slug":"board-2","hostname":"board-2.easierapps.online","route_version":2,"state":"active"}}`)
		assertB(t, s)
		if r, ok := s.RouteForHost("board-2.easierapps.online"); !ok || r.AppID != "app_a" {
			t.Fatalf("expected A on its new hostname, got %+v ok=%v", r, ok)
		}
	})

	t.Run("state change of A leaves B's route", func(t *testing.T) {
		s := seed(t)
		mustApply(t, s, "app.state", `{"type":"app.state","app_id":"app_a","state":"stopped"}`)
		assertB(t, s)
		if r := s.Load().RoutesByID["app_a"]; r.State != "stopped" {
			t.Fatalf("expected A's own state updated, got %+v", r)
		}
	})
}

// In order, nothing changes: a delete removes the route, a rename moves it, a state change shows on its hostname.
func TestInOrderDeleteRenameAndStateKeepWorking(t *testing.T) {
	const host = "board.easierapps.online"
	s := NewStore()
	mustApply(t, s, "snapshot", `{"env_id":"hosted-dev","routes":[
		{"app_id":"app_a","slug":"board","hostname":"`+host+`","route_version":1,"state":"active"}
	],"acls":[],"revoked_users":{}}`)

	mustApply(t, s, "app.state", `{"type":"app.state","app_id":"app_a","state":"stopped"}`)
	if r, ok := s.RouteForHost(host); !ok || r.State != "stopped" {
		t.Fatalf("expected the state on the hostname's route, got %+v ok=%v", r, ok)
	}

	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_a","slug":"board-2","hostname":"board-2.easierapps.online","route_version":2,"state":"active"}}`)
	if _, ok := s.RouteForHost(host); ok {
		t.Fatal("a rename must drop the old hostname")
	}
	if _, ok := s.RouteForHost("board-2.easierapps.online"); !ok {
		t.Fatal("a rename must add the new hostname")
	}

	mustApply(t, s, "route.delete", `{"type":"route.delete","app_id":"app_a","route_version":3}`)
	if _, ok := s.RouteForHost("board-2.easierapps.online"); ok {
		t.Fatal("a delete must remove the route")
	}
	if len(s.Load().RoutesByHost) != 0 || len(s.Load().RoutesByID) != 0 {
		t.Fatalf("expected empty indexes, got %+v", s.Load())
	}
}

// Container state changes go out as route.upsert, so a late upsert of an app that keeps its hostname can arrive after
// another app took the name. It's at the same version, so it applies to the app's own route, but it must not take the
// hostname entry of the app that holds the name now (or the app's later rename or delete would drop that entry).
func TestLateSameHostUpsertKeepsOtherAppsEntry(t *testing.T) {
	const host = "board.easierapps.online"
	upsert := func(app string, version int, hostname string) string {
		return fmt.Sprintf(`{"type":"route.upsert","route":{"app_id":%q,"slug":"x","hostname":%q,"route_version":%d,"state":"active"}}`, app, hostname, version)
	}
	seed := func(t *testing.T) *Store {
		t.Helper()
		s := NewStore()
		mustApply(t, s, "snapshot", `{"env_id":"hosted-dev","routes":[
			{"app_id":"app_a","slug":"board","hostname":"`+host+`","route_version":1,"state":"active"}
		],"acls":[],"revoked_users":{}}`)
		mustApply(t, s, "route.upsert", upsert("app_b", 1, host))
		// A's late upsert (built before B took the name), the same version and hostname.
		mustApply(t, s, "route.upsert", upsert("app_a", 1, host))
		if r, ok := s.RouteForHost(host); !ok || r.AppID != "app_b" {
			t.Fatalf("a late same-host upsert of app_a took app_b's entry, got %+v ok=%v", r, ok)
		}
		if _, ok := s.Load().RoutesByID["app_a"]; !ok {
			t.Fatal("app_a's own route must still be updated")
		}
		return s
	}

	t.Run("then A is renamed", func(t *testing.T) {
		s := seed(t)
		mustApply(t, s, "route.upsert", upsert("app_a", 2, "board-2.easierapps.online"))
		if r, ok := s.RouteForHost(host); !ok || r.AppID != "app_b" {
			t.Fatalf("app_b unreachable after app_a's rename, got %+v ok=%v", r, ok)
		}
		if r, ok := s.RouteForHost("board-2.easierapps.online"); !ok || r.AppID != "app_a" {
			t.Fatalf("expected app_a on its new hostname, got %+v ok=%v", r, ok)
		}
	})

	t.Run("then A is deleted", func(t *testing.T) {
		s := seed(t)
		mustApply(t, s, "route.delete", `{"type":"route.delete","app_id":"app_a","route_version":2}`)
		st := s.Load()
		if cur, ok := st.RoutesByHost[host]; !ok || cur.AppID != "app_b" {
			t.Fatalf("app_b's hostname entry gone after app_a's delete, got %+v ok=%v", cur, ok)
		}
		if cur, byID := st.RoutesByHost[host], st.RoutesByID["app_b"]; !reflect.DeepEqual(cur, byID) {
			t.Fatalf("hostname entry %+v differs from RoutesByID %+v", cur, byID)
		}
	})
}

// A hostname entry that's gone isn't brought back by a refresh of the app that used to hold it: an app.state event, or
// a route.upsert that keeps the hostname. Only a create or a rename claims a name.
func TestEmptyHostEntryIsNotResurrected(t *testing.T) {
	const host = "board.easierapps.online"
	seed := func(t *testing.T) *Store {
		t.Helper()
		s := NewStore()
		mustApply(t, s, "snapshot", `{"env_id":"hosted-dev","routes":[
			{"app_id":"app_a","slug":"board","hostname":"`+host+`","route_version":1,"state":"active"}
		],"acls":[],"revoked_users":{}}`)
		// B takes the name, then goes away: its delete empties the entry while app_a is still in RoutesByID.
		mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_b","slug":"board","hostname":"`+host+`","route_version":1,"state":"active"}}`)
		mustApply(t, s, "route.delete", `{"type":"route.delete","app_id":"app_b","route_version":2}`)
		if _, ok := s.RouteForHost(host); ok {
			t.Fatal("setup: expected the hostname entry to be empty")
		}
		return s
	}

	t.Run("app.state", func(t *testing.T) {
		s := seed(t)
		mustApply(t, s, "app.state", `{"type":"app.state","app_id":"app_a","state":"stopped"}`)
		if r, ok := s.RouteForHost(host); ok {
			t.Fatalf("app.state re-added an orphaned app's hostname: %+v", r)
		}
		if r := s.Load().RoutesByID["app_a"]; r.State != "stopped" {
			t.Fatalf("expected app_a's own state updated, got %+v", r)
		}
	})

	t.Run("unchanged-host route.upsert", func(t *testing.T) {
		s := seed(t)
		mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_a","slug":"board","hostname":"`+host+`","route_version":1,"state":"stopped"}}`)
		if r, ok := s.RouteForHost(host); ok {
			t.Fatalf("a refresh re-added an orphaned app's hostname: %+v", r)
		}
	})

	t.Run("a rename onto the name claims it", func(t *testing.T) {
		s := seed(t)
		mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_a","slug":"x","hostname":"x.easierapps.online","route_version":2,"state":"active"}}`)
		mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_a","slug":"board","hostname":"`+host+`","route_version":3,"state":"active"}}`)
		if r, ok := s.RouteForHost(host); !ok || r.AppID != "app_a" {
			t.Fatalf("expected app_a to claim the empty name, got %+v ok=%v", r, ok)
		}
	})
}

// A create or a rename onto a name always replaces a stale entry of another app's, and an in-order refresh updates the
// app's own entry.
func TestRouteUpsertClaimsAndRefreshesHost(t *testing.T) {
	const host = "board.easierapps.online"
	s := NewStore()
	mustApply(t, s, "snapshot", `{"env_id":"hosted-dev","routes":[
		{"app_id":"app_a","slug":"board","hostname":"`+host+`","route_version":1,"state":"active"},
		{"app_id":"app_b","slug":"other","hostname":"other.easierapps.online","route_version":1,"state":"active"}
	],"acls":[],"revoked_users":{}}`)

	// In order: a refresh of the app's own hostname applies.
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_a","slug":"board","hostname":"`+host+`","route_version":1,"state":"stopped"}}`)
	if r, ok := s.RouteForHost(host); !ok || r.AppID != "app_a" || r.State != "stopped" {
		t.Fatalf("expected the refresh on app_a's entry, got %+v ok=%v", r, ok)
	}

	// B's rename onto the name replaces A's entry (A's delete or rename follows).
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_b","slug":"board","hostname":"`+host+`","route_version":2,"state":"active"}}`)
	if r, ok := s.RouteForHost(host); !ok || r.AppID != "app_b" {
		t.Fatalf("a rename onto the name must replace the other app's entry, got %+v ok=%v", r, ok)
	}
	if _, ok := s.RouteForHost("other.easierapps.online"); ok {
		t.Fatal("a rename must drop the old hostname")
	}

	// B's create (no previous route) replaces a stale entry too.
	mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_c","slug":"board","hostname":"`+host+`","route_version":1,"state":"active"}}`)
	if r, ok := s.RouteForHost(host); !ok || r.AppID != "app_c" {
		t.Fatalf("a create must replace the other app's entry, got %+v ok=%v", r, ok)
	}

	mustApply(t, s, "route.delete", `{"type":"route.delete","app_id":"app_c","route_version":2}`)
	if _, ok := s.RouteForHost(host); ok {
		t.Fatal("a delete must remove the route")
	}
}

// The route version, not arrival order, says who took a hostname last. The control plane bumps it only for a hostname
// change, a delete or a restore, never for a container-state change or a deploy, so an upsert of the hostname the app
// already holds claims it only with a version newer than the one held.
func TestRouteVersionDecidesWhoOwnsTheHostname(t *testing.T) {
	const h, x, y = "h.easierapps.online", "x.easierapps.online", "y.easierapps.online"
	upsert := func(app string, version int, hostname, state string) string {
		return fmt.Sprintf(`{"type":"route.upsert","route":{"app_id":%q,"slug":"s","hostname":%q,"route_version":%d,"state":%q}}`, app, hostname, version, state)
	}
	owner := func(t *testing.T, s *Store, hostname string) string {
		t.Helper()
		r, ok := s.RouteForHost(hostname)
		if !ok {
			return ""
		}
		return r.AppID
	}
	seed := func(t *testing.T) *Store {
		t.Helper()
		s := NewStore()
		mustApply(t, s, "snapshot", `{"env_id":"e","routes":[
			{"app_id":"app_a","slug":"s","hostname":"`+h+`","route_version":1,"state":"active"},
			{"app_id":"app_b","slug":"s","hostname":"`+x+`","route_version":1,"state":"active"}
		],"acls":[],"revoked_users":{}}`)
		return s
	}

	// Source order: A→y v2, B→h v2, B→x v3, A→h v3. Delivered: B/h/v2, A/h/v3, B/x/v3, A/y/v2.
	t.Run("an app that renamed back onto its hostname keeps it though B's claim was delivered first", func(t *testing.T) {
		s := seed(t)
		mustApply(t, s, "route.upsert", upsert("app_b", 2, h, "active"))
		mustApply(t, s, "route.upsert", upsert("app_a", 3, h, "active"))
		mustApply(t, s, "route.upsert", upsert("app_b", 3, x, "active"))
		mustApply(t, s, "route.upsert", upsert("app_a", 2, y, "active")) // older than A's v3: dropped
		if got := owner(t, s, h); got != "app_a" {
			t.Fatalf("expected app_a on %s, got %q", h, got)
		}
		if got := owner(t, s, x); got != "app_b" {
			t.Fatalf("expected app_b on %s, got %q", x, got)
		}
		if _, ok := s.RouteForHost(y); ok {
			t.Fatal("A's older rename was applied")
		}
		if r := s.Load().RoutesByID["app_a"]; r.RouteVersion != 3 || r.Hostname != h {
			t.Fatalf("expected app_a at v3 on %s, got %+v", h, r)
		}
		// A refresh at the version held doesn't change anything, and the entry is app_a's own to refresh.
		mustApply(t, s, "route.upsert", upsert("app_a", 3, h, "stopped"))
		if r, ok := s.RouteForHost(h); !ok || r.AppID != "app_a" || r.State != "stopped" {
			t.Fatalf("expected app_a's refresh on its entry, got %+v ok=%v", r, ok)
		}
	})

	// The same events in commit order end the same way.
	t.Run("in order", func(t *testing.T) {
		s := seed(t)
		mustApply(t, s, "route.upsert", upsert("app_a", 2, y, "active"))
		mustApply(t, s, "route.upsert", upsert("app_b", 2, h, "active"))
		mustApply(t, s, "route.upsert", upsert("app_b", 3, x, "active"))
		mustApply(t, s, "route.upsert", upsert("app_a", 3, h, "active"))
		if got := owner(t, s, h); got != "app_a" {
			t.Fatalf("expected app_a on %s, got %q", h, got)
		}
		if got := owner(t, s, x); got != "app_b" {
			t.Fatalf("expected app_b on %s, got %q", x, got)
		}
		if _, ok := s.RouteForHost(y); ok {
			t.Fatal("app_a's old hostname is still indexed")
		}
	})

	// Round 1: A holds h, B claims it, then a late container-state upsert of A (same version, same hostname: a
	// container-state change doesn't bump the version) arrives, then A's rename and A's delete.
	t.Run("a late container-state upsert of A doesn't take B's entry", func(t *testing.T) {
		for _, then := range []struct{ name, typ, event string }{
			{"rename", "route.upsert", upsert("app_a", 2, y, "active")},
			{"delete", "route.delete", `{"type":"route.delete","app_id":"app_a","route_version":2}`},
		} {
			s := seed(t)
			mustApply(t, s, "route.upsert", upsert("app_b", 2, h, "active"))
			mustApply(t, s, "route.upsert", upsert("app_a", 1, h, "stopped"))
			if got := owner(t, s, h); got != "app_b" {
				t.Fatalf("%s: a late same-version upsert took app_b's entry: %q", then.name, got)
			}
			if r := s.Load().RoutesByID["app_a"]; r.State != "stopped" {
				t.Fatalf("%s: app_a's own route must be refreshed, got %+v", then.name, r)
			}
			mustApply(t, s, "route.upsert", upsert("app_a", 1, h, "running")) // and again
			mustApply(t, s, then.typ, then.event)
			if got := owner(t, s, h); got != "app_b" {
				t.Fatalf("%s: app_b lost %s, owner %q", then.name, h, got)
			}
		}
	})

	t.Run("a late upsert older than the version held is dropped whatever its hostname", func(t *testing.T) {
		s := seed(t)
		mustApply(t, s, "route.upsert", upsert("app_a", 3, y, "active"))
		mustApply(t, s, "route.upsert", upsert("app_b", 2, h, "active"))
		mustApply(t, s, "route.upsert", upsert("app_a", 2, h, "active"))
		if got := owner(t, s, h); got != "app_b" {
			t.Fatalf("a stale upsert took app_b's entry: %q", got)
		}
		if got := owner(t, s, y); got != "app_a" {
			t.Fatalf("expected app_a still on %s, got %q", y, got)
		}
	})

	// A hostname entry that's gone: a refresh at the version held leaves it empty, a newer version (the app took the
	// name again after that) claims it.
	t.Run("an empty entry", func(t *testing.T) {
		s := seed(t)
		mustApply(t, s, "route.upsert", upsert("app_b", 2, h, "active"))
		mustApply(t, s, "route.delete", `{"type":"route.delete","app_id":"app_b","route_version":3}`)
		if got := owner(t, s, h); got != "" {
			t.Fatalf("setup: expected an empty entry, got %q", got)
		}
		mustApply(t, s, "route.upsert", upsert("app_a", 1, h, "stopped"))
		if got := owner(t, s, h); got != "" {
			t.Fatalf("a refresh at the held version resurrected the entry for %q", got)
		}
		mustApply(t, s, "route.upsert", upsert("app_a", 2, h, "active"))
		if got := owner(t, s, h); got != "app_a" {
			t.Fatalf("a newer version must claim the empty entry, got %q", got)
		}
	})

	t.Run("unversioned upserts keep the old behaviour", func(t *testing.T) {
		s := seed(t)
		mustApply(t, s, "route.upsert", upsert("app_b", 2, h, "active"))
		mustApply(t, s, "route.upsert", upsert("app_a", 0, h, "stopped"))
		if got := owner(t, s, h); got != "app_b" {
			t.Fatalf("an unversioned refresh took app_b's entry: %q", got)
		}
	})

	// In order, through delete and restore, container-state changes and a deploy.
	t.Run("in-order lifecycle", func(t *testing.T) {
		s := seed(t)
		mustApply(t, s, "route.upsert", upsert("app_a", 1, h, "running")) // container state
		mustApply(t, s, "route.upsert", upsert("app_a", 1, h, "active"))  // a deploy
		if r, ok := s.RouteForHost(h); !ok || r.AppID != "app_a" || r.State != "active" {
			t.Fatalf("expected the refreshes on app_a's entry, got %+v ok=%v", r, ok)
		}
		mustApply(t, s, "route.delete", `{"type":"route.delete","app_id":"app_a","route_version":2}`)
		if got := owner(t, s, h); got != "" {
			t.Fatalf("a delete must free the hostname, got %q", got)
		}
		mustApply(t, s, "route.upsert", upsert("app_a", 3, h, "active")) // restored
		if got := owner(t, s, h); got != "app_a" {
			t.Fatalf("a restore must take the hostname, got %q", got)
		}
	})
}

// Route versions are per app, so they can't order two apps' claims of one hostname; host_claim can (#67). An older
// claim delivered after a newer one must not take the name, or the newer holder's later move away leaves it empty.
func TestHostClaimOrdersClaimsAcrossApps(t *testing.T) {
	const h, x, y = "h.easierapps.online", "x.easierapps.online", "y.easierapps.online"
	upsert := func(app string, version int, hostname string, claim int) string {
		return fmt.Sprintf(`{"type":"route.upsert","route":{"app_id":%q,"slug":"s","hostname":%q,"route_version":%d,"host_claim":%d,"state":"active"}}`, app, hostname, version, claim)
	}
	owner := func(s *Store, hostname string) string {
		r, ok := s.RouteForHost(hostname)
		if !ok {
			return ""
		}
		return r.AppID
	}
	snapshot := func(t *testing.T, s *Store, a, b string) {
		t.Helper()
		mustApply(t, s, "snapshot", `{"env_id":"e","routes":[
			{"app_id":"app_a","slug":"s","hostname":"`+a+`","route_version":1,"host_claim":1,"state":"active"},
			{"app_id":"app_b","slug":"s","hostname":"`+b+`","route_version":1,"host_claim":2,"state":"active"}
		],"acls":[],"revoked_users":{}}`)
	}

	// Snapshot A/h, B/x. Source: A→y (v2, claim 3), B→h (v2, 4), B→x (v3, 5), A→h (v3, 6).
	sourceA := []string{upsert("app_a", 2, y, 3), upsert("app_b", 2, h, 4), upsert("app_b", 3, x, 5), upsert("app_a", 3, h, 6)}
	// Snapshot A/x, B/y. Source: A→h (v2, claim 3), A→x (v3, 4), B→h (v2, 5), then a refresh of B (v2, 5).
	sourceB := []string{upsert("app_a", 2, h, 3), upsert("app_a", 3, x, 4), upsert("app_b", 2, h, 5), upsert("app_b", 2, h, 5)}

	for _, tc := range []struct {
		name     string
		a, b     string // snapshot hostnames of A and B
		events   []string
		order    []int
		wantH    string
		wantX    string
		emptyY   bool
		wantAVer int64
	}{
		{"issue: A's re-claim delivered before B's older claim", h, x, sourceA, []int{3, 1, 2, 0}, "app_a", "app_b", true, 3},
		{"issue: same events in commit order", h, x, sourceA, []int{0, 1, 2, 3}, "app_a", "app_b", true, 3},
		{"comment: B's claim delivered before A's older one", x, y, sourceB, []int{2, 0, 1, 3}, "app_b", "app_a", true, 3},
		{"comment: same events in commit order", x, y, sourceB, []int{0, 1, 2, 3}, "app_b", "app_a", true, 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := NewStore()
			snapshot(t, s, tc.a, tc.b)
			for _, i := range tc.order {
				mustApply(t, s, "route.upsert", tc.events[i])
			}
			if got := owner(s, h); got != tc.wantH {
				t.Fatalf("expected %q on %s, got %q", tc.wantH, h, got)
			}
			if got := owner(s, x); got != tc.wantX {
				t.Fatalf("expected %q on %s, got %q", tc.wantX, x, got)
			}
			if got := owner(s, y); tc.emptyY && got != "" {
				t.Fatalf("expected %s empty, got %q", y, got)
			}
			if r := s.Load().RoutesByID["app_a"]; r.RouteVersion != tc.wantAVer {
				t.Fatalf("expected app_a at v%d, got %+v", tc.wantAVer, r)
			}
			// Every hostname entry is its app's current route.
			st := s.Load()
			for host, r := range st.RoutesByHost {
				if byID := st.RoutesByID[r.AppID]; !reflect.DeepEqual(r, byID) || strings.ToLower(byID.Hostname) != host {
					t.Fatalf("entry %s=%+v isn't its app's route %+v", host, r, byID)
				}
			}
		})
	}

	t.Run("a late refresh of the previous holder doesn't take the name back", func(t *testing.T) {
		s := NewStore()
		snapshot(t, s, h, x)
		mustApply(t, s, "route.upsert", upsert("app_b", 2, h, 4))
		mustApply(t, s, "route.upsert", upsert("app_a", 1, h, 1)) // A's container state, built before B's claim
		if got := owner(s, h); got != "app_b" {
			t.Fatalf("a late refresh took app_b's entry: %q", got)
		}
	})

	t.Run("a snapshot's claims order later events", func(t *testing.T) {
		s := NewStore()
		snapshot(t, s, h, x)
		mustApply(t, s, "route.upsert", upsert("app_c", 1, x, 1)) // older than B's claim of x in the snapshot (2)
		if got := owner(s, x); got != "app_b" {
			t.Fatalf("a claim older than the snapshot's took the name: %q", got)
		}
		mustApply(t, s, "route.upsert", upsert("app_d", 1, x, 7)) // a newer one takes it
		if got := owner(s, x); got != "app_d" {
			t.Fatalf("a newer claim must take the name, got %q", got)
		}
	})

	t.Run("an equal claim number leaves the holder's entry", func(t *testing.T) {
		s := NewStore()
		snapshot(t, s, h, x)
		mustApply(t, s, "route.upsert", upsert("app_c", 1, x, 2)) // B holds x with claim 2
		if got := owner(s, x); got != "app_b" {
			t.Fatalf("an equal claim took the name: %q", got)
		}
	})

	t.Run("a claim number against an unnumbered holder, or the reverse, decides as before", func(t *testing.T) {
		s := NewStore()
		mustApply(t, s, "snapshot", `{"env_id":"e","routes":[
			{"app_id":"app_a","slug":"s","hostname":"`+h+`","route_version":1,"state":"active"}
		],"acls":[],"revoked_users":{}}`)
		mustApply(t, s, "route.upsert", upsert("app_b", 1, h, 5)) // a create, numbered: a claim takes it
		if got := owner(s, h); got != "app_b" {
			t.Fatalf("a numbered create must take an unnumbered holder's name, got %q", got)
		}
		mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_a","slug":"s","hostname":"`+h+`","route_version":1,"state":"stopped"}}`)
		if got := owner(s, h); got != "app_b" {
			t.Fatalf("an unnumbered refresh took a numbered holder's name: %q", got)
		}
		mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_c","slug":"s","hostname":"`+h+`","route_version":1,"state":"active"}}`)
		if got := owner(s, h); got != "app_c" {
			t.Fatalf("an unnumbered create must take the name as before, got %q", got)
		}
	})

	t.Run("without claim numbers, a claim takes another app's entry as before", func(t *testing.T) {
		s := NewStore()
		snapshot(t, s, h, x)
		mustApply(t, s, "route.upsert", `{"type":"route.upsert","route":{"app_id":"app_c","slug":"s","hostname":"`+h+`","route_version":1,"state":"active"}}`)
		if got := owner(s, h); got != "app_c" {
			t.Fatalf("an unnumbered create must take the name, got %q", got)
		}
	})
}

func TestLastContactTracksSnapshotsAndTouches(t *testing.T) {
	s := NewStore()
	if !s.LastContact().IsZero() {
		t.Fatal("contact before anything arrived")
	}
	s.ApplySnapshot(Snapshot{})
	if s.LastContact().IsZero() || time.Since(s.LastContact()) > time.Minute {
		t.Fatalf("snapshot didn't count as contact: %v", s.LastContact())
	}
	at := time.Now().Add(-time.Hour)
	s.TouchAt(at)
	if !s.LastContact().Equal(at) {
		t.Fatalf("TouchAt: %v", s.LastContact())
	}
	s.Touch()
	if time.Since(s.LastContact()) > time.Minute {
		t.Fatal("Touch didn't move last contact to now")
	}
}
