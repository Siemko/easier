package state

import (
	"encoding/json"
	"testing"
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
