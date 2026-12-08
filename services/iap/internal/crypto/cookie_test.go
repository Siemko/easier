package crypto

import (
	"crypto/ed25519"
	"encoding/base64"
	"strings"
	"testing"
	"time"
)

func TestPerAppCookieIsolation(t *testing.T) {
	kr, err := NewKeyring("test-master-secret")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().Unix()
	tok, err := kr.SealSession(SessionClaims{
		UserID:    "usr_1",
		Email:     "alice@acme.com",
		AppID:     "app_a",
		IssuedAt:  now,
		ExpiresAt: now + 3600,
	})
	if err != nil {
		t.Fatal(err)
	}

	got, err := kr.OpenSession("app_a", tok)
	if err != nil || got.Email != "alice@acme.com" {
		t.Fatalf("expected valid decrypt for app_a, got %v err=%v", got, err)
	}

	if _, err := kr.OpenSession("app_b", tok); err == nil {
		t.Fatalf("expected app_a cookie to fail decryption on app_b")
	}
}

func TestSignAssertionJWT(t *testing.T) {
	kr, _ := NewKeyring("test-master-secret")
	jwt, err := kr.SignAssertionJWT("local", "app_1", "usr_1", "alice@acme.com", "owner")
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(jwt, ".")
	if len(parts) != 3 {
		t.Fatalf("expected 3 JWT segments, got %d", len(parts))
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		t.Fatal(err)
	}
	if !ed25519.Verify(kr.PublicKey(), []byte(parts[0]+"."+parts[1]), sig) {
		t.Fatalf("Ed25519 JWT signature failed verification")
	}
}
