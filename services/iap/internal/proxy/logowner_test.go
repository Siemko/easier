package proxy

import (
	"strings"
	"testing"
)

// Owners' email addresses never reach the IAP's logs: an email-keyed owner is logged as a short, stable hash.
func TestLogOwnerHidesEmailAddresses(t *testing.T) {
	got := logOwner("owner:alice@example.com")
	if strings.Contains(got, "alice") || strings.Contains(got, "@") || !strings.HasPrefix(got, "owner#") || len(got) != len("owner#")+12 {
		t.Fatalf("logOwner(owner:alice@example.com) = %q, want owner# and 12 hex digits", got)
	}
	if again := logOwner("owner:alice@example.com"); again != got {
		t.Fatalf("not stable: %q then %q", got, again)
	}
	if other := logOwner("owner:bob@example.com"); other == got {
		t.Fatalf("two owners share %q", got)
	}
	if app := logOwner("app:app_1"); app != "app:app_1" {
		t.Fatalf("an app-keyed owner is logged as is: got %q", app)
	}
}

func TestSiblingOrigin(t *testing.T) {
	cases := []struct {
		origin, host string
		want         bool
	}{
		{"https://evil.easierapps.online", "app.easierapps.online", true},
		{"https://easierapps.online", "app.easierapps.online", true},
		{"https://a.b.easierapps.online:8443", "app.easierapps.online:443", true},
		{"https://appleid.apple.com", "app.easierapps.online", false},
		{"https://notrealeasierapps.online", "app.easierapps.online", false},
		{"https://easierapps.online.evil.com", "app.easierapps.online", false},
		{"not a url", "app.easierapps.online", true},
	}
	for _, c := range cases {
		if got := siblingOrigin(c.origin, c.host); got != c.want {
			t.Errorf("siblingOrigin(%q, %q) = %v, want %v", c.origin, c.host, got, c.want)
		}
	}
}
