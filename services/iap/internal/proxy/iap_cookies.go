package proxy

import (
	"net/http"
	"strings"
)

// The IAP's own cookies (the app session, the sign-in state) are credentials of the platform, not of the app: they
// never reach app code, and app code can't set them. Without this, every request handed the viewer's session cookie to
// the app's server (its logs, its error tracker), where anyone who got hold of it could use the app as that viewer
// until it expired; and an app's response could overwrite or delete it (a Set-Cookie can replace an HttpOnly cookie,
// the app's JavaScript can't; so can a Clear-Site-Data: "cookies").
//
// Both the secure (__Host-) and the development names, compared case-insensitively: stripping a look-alike an app
// might have chosen costs nothing, letting one through could.
func isIAPCookie(name string) bool {
	n := strings.ToLower(strings.TrimSpace(name))
	n = strings.TrimPrefix(n, "__host-")
	return n == "easier_sess" || n == "easier_state"
}

// stripIAPCookies removes the IAP's cookies from a request's Cookie header(s) before it goes to the app, keeping the
// app's own cookies (as one header, the form HTTP/1.1 upstreams expect).
func stripIAPCookies(h http.Header) {
	lines := h.Values("Cookie")
	if len(lines) == 0 {
		return
	}
	kept := make([]string, 0, 8)
	for _, line := range lines {
		for _, part := range strings.Split(line, ";") {
			pair := strings.TrimSpace(part)
			if pair == "" {
				continue
			}
			name := pair
			if i := strings.IndexByte(pair, '='); i >= 0 {
				name = pair[:i]
			}
			if isIAPCookie(name) {
				continue
			}
			kept = append(kept, pair)
		}
	}
	h.Del("Cookie")
	if len(kept) > 0 {
		h.Set("Cookie", strings.Join(kept, "; "))
	}
}

// setsIAPCookie reports whether a Set-Cookie value would set (or delete) one of the IAP's cookies. Besides the named
// form (`easier_sess=…`), a nameless cookie counts: browsers send `=easier_sess=x` back as `easier_sess=x`, and one
// without `=` (`easier_sess`) as the bare word, which cookie parsers then read as that name.
func setsIAPCookie(v string) bool {
	pair := v
	if i := strings.IndexByte(pair, ';'); i >= 0 {
		pair = pair[:i]
	}
	name, value, hasEq := strings.Cut(pair, "=")
	if !hasEq || strings.TrimSpace(name) != "" {
		return isIAPCookie(name)
	}
	// Nameless: the value is what the browser will send, so its own name part decides.
	inner, _, _ := strings.Cut(value, "=")
	return isIAPCookie(inner)
}

// dropIAPSetCookies removes an app response's Set-Cookie headers that would set (or delete) one of the IAP's cookies.
func dropIAPSetCookies(h http.Header) {
	values := h.Values("Set-Cookie")
	if len(values) == 0 {
		return
	}
	kept := make([]string, 0, len(values))
	for _, v := range values {
		if !setsIAPCookie(v) {
			kept = append(kept, v)
		}
	}
	if len(kept) == len(values) {
		return
	}
	h.Del("Set-Cookie")
	for _, v := range kept {
		h.Add("Set-Cookie", v)
	}
}

// clearSiteDataKeeps are the Clear-Site-Data directives an app keeps; "cookies" (and the "*" that includes it) would
// delete the IAP's cookies, and, until the app domain is on the Public Suffix List, every other app's too.
var clearSiteDataKeeps = map[string]bool{
	`"cache"`: true, `"storage"`: true, `"executionContexts"`: true, `"clientHints"`: true,
	`"prefetchCache"`: true, `"prerenderCache"`: true,
}

// limitClearSiteData rewrites an app response's Clear-Site-Data so it can't clear cookies: "cookies" is dropped and "*"
// becomes everything else. The header goes when nothing is left.
func limitClearSiteData(h http.Header) {
	values := h.Values("Clear-Site-Data")
	if len(values) == 0 {
		return
	}
	kept := make([]string, 0, 4)
	seen := map[string]bool{}
	add := func(d string) {
		if !seen[d] {
			seen[d] = true
			kept = append(kept, d)
		}
	}
	for _, line := range values {
		for _, d := range strings.Split(line, ",") {
			d = strings.TrimSpace(d)
			switch {
			case d == `"*"`:
				for _, keep := range []string{`"cache"`, `"storage"`, `"executionContexts"`, `"clientHints"`} {
					add(keep)
				}
			case clearSiteDataKeeps[d]:
				add(d)
			}
		}
	}
	h.Del("Clear-Site-Data")
	if len(kept) > 0 {
		h.Set("Clear-Site-Data", strings.Join(kept, ", "))
	}
}
