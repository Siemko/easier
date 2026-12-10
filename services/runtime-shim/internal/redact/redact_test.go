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

func TestRedactorScrubsMultiLineAndJSONEscapedSecrets(t *testing.T) {
	pem := "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----"
	jsonKey := `{"type":"service_account","private_key":"a\"b"}`
	r := New(map[string]string{"PEM": pem, "SA": jsonKey, "SHORT": "true"})

	for _, line := range []string{
		"MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
		`{"pem":"-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----"}`,
		`config={"type":"service_account","private_key":"a\"b"}`,
		`escaped="{\"type\":\"service_account\",\"private_key\":\"a\\\"b\"}"`,
	} {
		got := r.Line(line)
		if strings.Contains(got, "MIIEvQ") || strings.Contains(got, "service_account") {
			t.Fatalf("secret leaked: %q -> %q", line, got)
		}
	}
	if got := r.Line("enabled=true"); got != "enabled=true" {
		t.Fatalf("short values must not be redacted: %q", got)
	}
}

func TestSafeCutNeverSplitsAnOccurrence(t *testing.T) {
	r := New(map[string]string{"K": "abcdefghij"})
	text := []byte("0123abcdefghij456")
	// The longest redacted form is the base64 encoding.
	if want := len(base64.StdEncoding.EncodeToString([]byte("abcdefghij"))); r.MaxLen() != want {
		t.Fatalf("MaxLen = %d, want %d", r.MaxLen(), want)
	}
	for pos := 0; pos <= len(text); pos++ {
		cut := r.SafeCut(text, pos)
		if cut > 4 && cut < 14 {
			t.Fatalf("SafeCut(%d) = %d splits the occurrence at [4,14)", pos, cut)
		}
		if cut < pos {
			t.Fatalf("SafeCut(%d) = %d moved backwards", pos, cut)
		}
	}
}
