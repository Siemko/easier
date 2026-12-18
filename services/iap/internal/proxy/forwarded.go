package proxy

import "net/http"

// Forwarded headers: what the app is told about the client's connection.
//
// The ALB in front of the IAP appends the connecting client's address to X-Forwarded-For and sets X-Forwarded-Proto
// and X-Forwarded-Port, but it doesn't set X-Forwarded-Host, so a client's own X-Forwarded-Host (which frameworks use
// to build absolute URLs, password-reset links, redirects) used to reach the app unchanged. Before an app sees a
// request the IAP now
//   - sets X-Forwarded-Host to the Host the request was addressed to, and X-Forwarded-Proto to https (apps are only
//     served over TLS; with EASIER_SECURE_COOKIES off, local development over HTTP, to http),
//   - removes the RFC 7239 Forwarded header (nothing in front of the IAP sets it, and a client's would contradict the
//     two above),
//   - leaves X-Forwarded-For as it arrived. Its last entry is the address the ALB saw connect, so it is the only one a
//     client can't choose; the entries before it are whatever the client sent. An app that needs the client's address
//     takes the last entry (a trusted proxy count of 1), never the first.
func (s *Server) forwardedProto() string {
	if s.cfg.SecureCookies {
		return "https"
	}
	return "http"
}

func (s *Server) normalizeForwardedHeaders(r *http.Request) {
	r.Header.Set("X-Forwarded-Host", r.Host)
	r.Header.Set("X-Forwarded-Proto", s.forwardedProto())
	r.Header.Del("Forwarded")
}
