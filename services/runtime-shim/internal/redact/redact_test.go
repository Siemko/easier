package redact

import (
	"encoding/base64"
	"strings"
	"testing"
)

func TestRedactorScrubsRawAndEncodedSecrets(t *testing.T) {
	secret := "sk_live_supersecret12345"
	r := New(map[string]string{"STRIPE_KEY": secret})

	line := "failed request with key=" + secret + " and b64=" + base64.StdEncoding.EncodeToString([]byte(secret))
	got := r.Line(line)

	if strings.Contains(got, secret) {
		t.Fatalf("raw secret leaked into redacted output: %q", got)
	}
	if strings.Count(got, "[REDACTED:STRIPE_KEY]") != 2 {
		t.Fatalf("expected 2 redactions, got %q", got)
	}
}
