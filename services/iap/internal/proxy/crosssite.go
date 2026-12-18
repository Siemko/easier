package proxy

import (
	"net/http"
	"strings"
)

// Cross-site requests with the viewer's session.
//
// Every app is a subdomain of one app domain (easierapps.online), which isn't on the Public Suffix List (yet), so
// browsers treat `evil.easierapps.online` and `victim.easierapps.online` as the same site: SameSite=Lax doesn't keep
// the victim's `__Host-` session cookie off a POST sent from the first to the second, nor off a WebSocket opened from
// it. (A `__Host-` cookie is host-only, which keeps it from being *set* across apps, not from being *sent*.)
//
// So a request that carries the proxy's session cookie and is unsafe (POST, PUT, PATCH, DELETE) or a WebSocket upgrade
// is refused with 403 when
//   - Sec-Fetch-Site says same-site or cross-site (browsers send it on every request; a page can't forge it), or
//   - Sec-Fetch-Site is absent (an older browser, or not a browser) and Origin is present but isn't the app's own
//     origin. (`Origin: null`, from sandboxed frames and some redirects, isn't either.)
//
// A request without either header (curl, a server-to-server client) passes: it has no ambient browser credentials to
// abuse. Webhook and cron routes are decided before this check and never reach it (they don't use the session). An app
// that serves other apps of the domain on purpose opts out with `[security] allow_cross_site_requests = true`.

func isUnsafeMethod(m string) bool {
	switch m {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	}
	return false
}

func hasToken(values []string, want string) bool {
	for _, v := range values {
		for _, tok := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(tok), want) {
				return true
			}
		}
	}
	return false
}

func isWebSocketUpgrade(r *http.Request) bool {
	return hasToken(r.Header.Values("Connection"), "upgrade") && hasToken(r.Header.Values("Upgrade"), "websocket")
}

// crossSiteRefused reports whether a request with the session cookie must be refused as cross-site.
func (s *Server) crossSiteRefused(r *http.Request) bool {
	if !isUnsafeMethod(r.Method) && !isWebSocketUpgrade(r) {
		return false
	}
	if _, err := r.Cookie(s.cookieName()); err != nil {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site"))) {
	case "same-site", "cross-site":
		return true
	case "same-origin", "none":
		return false
	}
	// No (or an unknown) Sec-Fetch-Site: judge by Origin.
	origin := r.Header.Get("Origin")
	if origin == "" {
		return false
	}
	return !strings.EqualFold(origin, s.forwardedProto()+"://"+r.Host)
}
