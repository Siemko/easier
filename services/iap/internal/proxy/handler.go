package proxy

import (
	"encoding/json"
	"net/http"
	"strings"
)

// StripUntrustedEasierHeaders removes any client-supplied X-Easier-* headers
// before the IAP injects cryptographically verified identity headers (RFC-002).
func StripUntrustedEasierHeaders(h http.Header) {
	for k := range h {
		if strings.HasPrefix(strings.ToLower(k), "x-easier-") {
			h.Del(k)
		}
	}
}

// NewHandler builds the core IAP HTTP router skeleton.
func NewHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":      true,
			"service": "easier-iap",
		})
	})

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		StripUntrustedEasierHeaders(r.Header)
		mux.ServeHTTP(w, r)
	})
}
