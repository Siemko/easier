package proxy

import (
	"net"
	"net/http"
	"net/url"
	"strings"
)

// Cross-site requests with the viewer's session.
//
// Every app is a subdomain of one app domain (easierapps.online), which isn't on the Public Suffix List (yet), so
// browsers treat `evil.easierapps.online` and `victim.easierapps.online` as the same site: SameSite=Lax doesn't keep
// the victim's `__Host-` session cookie off a POST sent from the first to the second, nor off a WebSocket opened from
// it. (A `__Host-` cookie is host-only, which keeps it from being *set* across apps, not from being *sent*.)
//
// So a request that is unsafe (any method but GET, HEAD and OPTIONS, compared case-insensitively: `patch` and custom
// verbs count) or a WebSocket upgrade is refused with 403 when
//   - it carries the proxy's session cookie and Sec-Fetch-Site says same-site or cross-site (browsers send it on every
//     request; a page can't forge it),
//   - it carries any Cookie header at all and Sec-Fetch-Site says same-site: the cookies an app sets for itself (its
//     own session, its CSRF token's twin) are just as ambient as the proxy's, and a same-site request can only come
//     from another app of the domain (a cross-site one is the browser's own SameSite rules' to decide: sign-in flows
//     that post back cross-site, such as Apple's form_post, rely on cookies the app sets for them), or
//   - it carries any Cookie header at all (the proxy's session or the app's own), Sec-Fetch-Site is absent (an older
//     browser: Safari before 16.4 sends none; or not a browser) and Origin is present but isn't the app's own origin.
//     (`Origin: null`, from sandboxed frames and some redirects, isn't either.)
//
// A request without either header (curl, a server-to-server client), or one without cookies, passes: it has no ambient
// browser credentials to abuse. Webhook and cron routes are decided before this check and never reach it (they don't use the session). An app
// that serves other apps of the domain on purpose opts out with `[security] allow_cross_site_requests = true`.

// crossSiteRefusedMessage is the 403 body: it names the opt-out.
const crossSiteRefusedMessage = "cross-site request refused: a request that carries cookies from another site " +
	"(or another app of this domain) is not allowed to change anything. If this app is meant to be called from other apps, " +
	"its owner can allow it with `[security] allow_cross_site_requests = true` in easier.toml."

// isUnsafeMethod: every method but GET, HEAD and OPTIONS. Methods are compared case-insensitively because an app's
// framework may read `patch` as PATCH.
func isUnsafeMethod(m string) bool {
	switch strings.ToUpper(m) {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return false
	}
	return true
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

// crossSiteRefused reports whether a request that carries cookies must be refused as cross-site.
func (s *Server) crossSiteRefused(r *http.Request) bool {
	if !isUnsafeMethod(r.Method) && !isWebSocketUpgrade(r) {
		return false
	}
	_, err := r.Cookie(s.cookieName())
	hasSession := err == nil
	hasAnyCookie := hasSession || strings.TrimSpace(strings.Join(r.Header.Values("Cookie"), "")) != ""
	switch strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site"))) {
	case "same-site":
		return hasAnyCookie
	case "cross-site":
		return hasSession
	case "same-origin", "none":
		return false
	}
	if !hasSession && !hasAnyCookie {
		return false
	}
	// No (or an unknown) Sec-Fetch-Site (Safari before 16.4 sends none): judge by Origin.
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" || strings.EqualFold(origin, s.forwardedProto()+"://"+r.Host) {
		return false
	}
	if hasSession {
		return true // any foreign origin, as with Sec-Fetch-Site: cross-site
	}
	// Only the app's own cookies: refuse what Sec-Fetch-Site would have called same-site (a sibling app on the shared
	// parent domain, or an opaque "null" origin), and leave a genuinely foreign origin to the cookies' SameSite, as with
	// Sec-Fetch-Site: cross-site. Sign in with Apple's form_post, SAML POST bindings and payment returns keep working.
	return strings.EqualFold(origin, "null") || siblingOrigin(origin, r.Host)
}

// siblingOrigin reports whether origin is another host under the same parent domain as host (another app on the shared
// apps domain): app-a.easierapps.online for app-b.easierapps.online. Ports are ignored.
func siblingOrigin(origin, host string) bool {
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return true // unparseable: treat as hostile
	}
	o := strings.ToLower(u.Hostname())
	h := strings.ToLower(host)
	if hh, _, err := net.SplitHostPort(h); err == nil {
		h = hh
	}
	dot := strings.IndexByte(h, '.')
	if dot < 0 || dot == len(h)-1 {
		return false
	}
	parent := h[dot+1:]
	return o == parent || strings.HasSuffix(o, "."+parent)
}
