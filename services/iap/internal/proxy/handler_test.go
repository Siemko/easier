package proxy

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestStripUntrustedEasierHeaders(t *testing.T) {
	h := http.Header{}
	h.Set("X-Easier-User-Email", "spoofed@evil.com")
	h.Set("x-easier-user-role", "owner")
	h.Set("X-Custom-Keep", "yes")

	StripUntrustedEasierHeaders(h)

	if got := h.Get("X-Easier-User-Email"); got != "" {
		t.Fatalf("expected X-Easier-User-Email to be stripped, got %q", got)
	}
	if got := h.Get("X-Easier-User-Role"); got != "" {
		t.Fatalf("expected X-Easier-User-Role to be stripped, got %q", got)
	}
	if got := h.Get("X-Custom-Keep"); got != "yes" {
		t.Fatalf("expected X-Custom-Keep to be preserved, got %q", got)
	}
}

func TestHealthz(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	rec := httptest.NewRecorder()

	NewHandler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
}
