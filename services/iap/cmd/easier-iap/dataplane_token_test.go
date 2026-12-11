package main

import (
	"strings"
	"testing"
)

func env(vars map[string]string) func(string) string {
	return func(k string) string { return vars[k] }
}

func TestLoadDataPlaneToken(t *testing.T) {
	const token = "edp_0123456789abcdef0123456789abcdef0123456789abcdef"

	t.Run("a per-environment token, injected from its secret with a trailing newline", func(t *testing.T) {
		got, describe, err := loadDataPlaneToken(env(map[string]string{"EASIER_DATAPLANE_TOKEN": token + "\n"}), false, "https://api.easier.sh")
		if err != nil || got != token {
			t.Fatalf("got %q, %v", got, err)
		}
		if describe != "per-environment token edp_01234567" || strings.Contains(describe, token) {
			t.Fatalf("describe = %q", describe)
		}
	})

	t.Run("the shared token of the migration still works, and is named as such without being logged", func(t *testing.T) {
		got, describe, err := loadDataPlaneToken(env(map[string]string{"EASIER_DATAPLANE_TOKEN": "shared-secret-value"}), false, "https://api.easier.sh")
		if err != nil || got != "shared-secret-value" {
			t.Fatalf("got %q, %v", got, err)
		}
		if !strings.Contains(describe, "deprecated shared token") || strings.Contains(describe, "shared-secret-value") {
			t.Fatalf("describe = %q", describe)
		}
	})

	t.Run("required in production when a control plane is configured", func(t *testing.T) {
		if _, _, err := loadDataPlaneToken(env(nil), false, "https://api.easier.sh"); err == nil {
			t.Fatal("expected an error")
		}
		if _, _, err := loadDataPlaneToken(env(map[string]string{"EASIER_DATAPLANE_TOKEN": "  "}), false, "https://api.easier.sh"); err == nil {
			t.Fatal("expected an error for a blank token")
		}
		// Bring-up without a control plane.
		if got, describe, err := loadDataPlaneToken(env(nil), false, "none"); err != nil || got != "" || describe != "none" {
			t.Fatalf("got %q, %q, %v", got, describe, err)
		}
	})

	t.Run("local development: an environment variable, or nothing", func(t *testing.T) {
		if got, _, err := loadDataPlaneToken(env(nil), true, "http://localhost:4000"); err != nil || got != "" {
			t.Fatalf("got %q, %v", got, err)
		}
		got, _, err := loadDataPlaneToken(env(map[string]string{"EASIER_DATAPLANE_TOKEN": token}), true, "http://localhost:4000")
		if err != nil || got != token {
			t.Fatalf("got %q, %v", got, err)
		}
	})

	t.Run("refuses a token that can't be a header value, without echoing it", func(t *testing.T) {
		for _, bad := range []string{"edp_abc def", "edp_abc\r\nX-Injected: 1", "edp_\x00abc"} {
			_, _, err := loadDataPlaneToken(env(map[string]string{"EASIER_DATAPLANE_TOKEN": bad}), true, "http://localhost:4000")
			if err == nil || strings.Contains(err.Error(), "edp_") {
				t.Fatalf("%q: err = %v", bad, err)
			}
		}
	})
}
