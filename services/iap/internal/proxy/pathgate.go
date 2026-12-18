package proxy

import (
	"errors"
	"net/http"
	"path"
	"slices"
	"strings"
	"unicode"

	"github.com/Siemko/easier/services/iap/internal/state"
)

// Request-path canonicalisation for the webhook and cron gates.
//
// The IAP decides "is this a gated route?" from the request path, and then hands the request to an app whose
// framework routes it by its own reading of that path: case-insensitively (Express), after decoding it once more
// (a Lambda adapter forwards %65, the framework decodes it), with `..` resolved, with a trailing slash ignored, with
// `;params` stripped (Tomcat, Spring, Python's urlparse), with a `.json` extension read as a format (Rails). Any
// difference between the two readings is a way to reach a gated handler without its signature, or to replay a signed
// request on another route. So:
//
//  1. every request path is fully percent-decoded (to a fixed point; one that is still changing after two rounds is
//     refused), and refused when any form of it carries an encoded backslash, a NUL or a dot segment (also one that
//     only becomes `.`, `..` or empty once the segment's `;params` are removed: `..;x`, `.;x`, `;x`), for every app;
//     and, for an app that declares webhooks or crons, an encoded slash too;
//  2. a request whose canonical (decoded, cleaned, case-folded) path equals a webhook's or cron's configured path
//     must satisfy that gate, and must arrive at the app in exactly the configured path's form: any other spelling of
//     it (/Hooks/Stripe, /hooks/stripe/, //hooks/stripe, /hooks/%73tripe) is refused with 400. The IAP doesn't
//     rewrite the path for the app: a sender that spells the path differently gets an error it can see;
//  3. a canonical path that is a gated path followed by anything that isn't part of a name (not a letter, digit, `_`,
//     `~` or `-`: `;`, `.`, `/`, `,`, `:`, a space, a newline … /hooks/stripe;v=1, /hooks/stripe.json, /hooks/stripe/sub),
//     or whose `;params`-stripped form is the gated path or starts with it in that way (/hooks;v=1/stripe.json), is a
//     near miss of that gate too, and refused with 400: a framework may route it to the gated handler.
//
// Requests with dot segments, encoded backslashes or NULs are refused for every app, gated route or not. Browsers
// never send them (they resolve dot segments themselves). An encoded slash (`%2F`) is refused only for apps with
// webhooks or crons: it is how a path parameter carries a slash (/files/a%2Fb, /wiki/AC%2FDC, /pkg/@scope%2Fname) and
// is legitimate on an app without gates, where nothing can be reached through it that isn't reachable anyway.
//
// A gated path is validated when the manifest is deployed (packages/schema: leading /, letters, digits and -._~/ only,
// no //, no dot segments; one trailing / is allowed, and is part of the exact form the request must use), so for a
// validated path the canonical form is the path folded to lower case without its trailing /. Two rules whose paths have
// the same canonical form are refused at deploy. A path from a manifest deployed before that validation can be unreachable (a space, a %XX,
// a non-ASCII letter: the request's escaped form never equals it); it still gates its canonical form, so such a
// request is answered 400, never forwarded unsigned.

var errBadPath = errors.New("invalid request path")

// maxDecodeRounds is how many times beyond the first a path may be decoded before it is refused as still encoded.
const maxDecodeRounds = 2

// unescapeLenient decodes every valid %XX sequence and leaves a '%' that doesn't start one as it is, as lenient
// frameworks do. (net/url's PathUnescape fails on the whole string when one sequence is malformed, which would let
// "/%2e%2e/%zz" look stable while a lenient app still sees "/../%zz".)
func unescapeLenient(s string) string {
	if !strings.Contains(s, "%") {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && i+2 < len(s) && isHex(s[i+1]) && isHex(s[i+2]) {
			b.WriteByte(unhex(s[i+1])<<4 | unhex(s[i+2]))
			i += 2
			continue
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func isHex(c byte) bool {
	return '0' <= c && c <= '9' || 'a' <= c && c <= 'f' || 'A' <= c && c <= 'F'
}

func unhex(c byte) byte {
	switch {
	case '0' <= c && c <= '9':
		return c - '0'
	case 'a' <= c && c <= 'f':
		return c - 'a' + 10
	default:
		return c - 'A' + 10
	}
}

// decodedForms returns p and each successive decoding of it, up to the fixed point. ok is false when p is still
// changing after maxDecodeRounds decodings.
func decodedForms(p string) (forms []string, ok bool) {
	forms = []string{p}
	cur := p
	for round := 0; ; round++ {
		next := unescapeLenient(cur)
		if next == cur {
			return forms, true
		}
		if round == maxDecodeRounds {
			return forms, false
		}
		forms = append(forms, next)
		cur = next
	}
}

// hasHiddenSeparator reports whether s carries a backslash or NUL, or the encoded form of one, in any case of the hex
// digits; with slashes, an encoded slash too.
func hasHiddenSeparator(s string, slashes bool) bool {
	if strings.ContainsAny(s, "\\\x00") {
		return true
	}
	lower := strings.ToLower(s)
	if strings.Contains(lower, "%5c") || strings.Contains(lower, "%00") {
		return true
	}
	return slashes && strings.Contains(lower, "%2f")
}

// hasDotSegment reports whether s has a `.` or `..` segment, as written or once the segment's `;params` are removed
// (Tomcat's and Spring's reading of `..;x` is `..`, and of `;x` an empty segment): `..;x`, `.;x` and `;x` pass the plain
// check and are dot segments or doubled slashes to a framework that strips parameters before it resolves them. A segment
// that was empty to begin with (`//`) is not one of these.
func hasDotSegment(s string) bool {
	for _, seg := range strings.Split(s, "/") {
		if seg == "." || seg == ".." {
			return true
		}
		if j := strings.IndexByte(seg, ';'); j >= 0 {
			if bare := seg[:j]; bare == "" || bare == "." || bare == ".." {
				return true
			}
		}
	}
	return false
}

// canonicalPath returns the case-folded, decoded, cleaned form of an escaped request path, or errBadPath. With
// refuseEncodedSlash (the app declares webhooks or crons) a path with an encoded slash is refused too.
func canonicalPath(escaped string, refuseEncodedSlash bool) (string, error) {
	forms, ok := decodedForms(escaped)
	if !ok {
		return "", errBadPath
	}
	for _, f := range forms {
		if hasHiddenSeparator(f, refuseEncodedSlash) || hasDotSegment(f) {
			return "", errBadPath
		}
	}
	return foldPath(path.Clean("/" + forms[len(forms)-1])), nil
}

// foldPath maps every rune to the smallest member of its case-folding orbit, so paths equal under Unicode simple case
// folding (including 'ſ' and the Kelvin sign) compare equal.
func foldPath(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		low := r
		for f := unicode.SimpleFold(r); f != r; f = unicode.SimpleFold(f) {
			if f < low {
				low = f
			}
		}
		b.WriteRune(low)
	}
	return b.String()
}

// gateKey is the comparison form of a configured webhook or cron path.
func gateKey(configured string) string {
	if c, err := canonicalPath(configured, true); err == nil {
		return c
	}
	// A configured path that can't be canonicalised never matches a request: no request path folds to it.
	return "\x00" + configured
}

// exactForm reports whether the request carries the configured path in exactly that spelling, decoded and encoded.
func exactForm(r *http.Request, configured string) bool {
	return r.URL.Path == configured && r.URL.EscapedPath() == configured
}

// stripPathParams removes the `;params` of every segment (Tomcat's and Spring's reading of /a;x=1/b is /a/b).
func stripPathParams(canon string) string {
	if !strings.Contains(canon, ";") {
		return canon
	}
	segs := strings.Split(canon, "/")
	for i, seg := range segs {
		if j := strings.IndexByte(seg, ';'); j >= 0 {
			segs[i] = seg[:j]
		}
	}
	return strings.Join(segs, "/")
}

// isNameByte: a byte that continues a name in a path segment (a route /hooks/stripe2 or /hooks/stripe-events is a
// different route from /hooks/stripe). Any other byte after a gate's path is a separator or a decoration a framework
// may strip: `;` `.` `/` `,` `:` `@` `!` space, tab, newline, `%`, anything non-ASCII.
func isNameByte(c byte) bool {
	return 'a' <= c && c <= 'z' || 'A' <= c && c <= 'Z' || '0' <= c && c <= '9' || c == '_' || c == '~' || c == '-'
}

// nearMiss reports whether a canonical request path that isn't a gate's own path reads as one to a framework. The same
// two checks are made of the canonical path and of the path with the `;params` of its segments removed (Tomcat's and
// Spring's reading of /hooks;v=1/events.json is /hooks/events.json): either form equal to a gate's path, or a gate's
// path followed by any character that isn't part of a name (isNameByte: /hooks/stripe;v=1, /hooks/stripe.json,
// /hooks/stripe/sub, /hooks/stripe,x, /hooks/stripe%20, /hooks/stripe%0A once decoded). A gate on "/" is a near miss only
// for ";" (every path starts with "/", and /.well-known/… is nothing to do with it).
//
// A path that is exactly one of the gates' own is never a near miss of another: with POST-only webhooks on /hooks and
// /hooks/stripe, a GET handshake of /hooks/stripe is the second gate's own request, not something under the first.
func nearMiss(canon string, keys []string) bool {
	if slices.Contains(keys, canon) {
		return false
	}
	bare := stripPathParams(canon)
	for _, key := range keys {
		if key == "/" {
			if bare == key || strings.HasPrefix(canon, "/;") {
				return true
			}
			continue
		}
		for _, form := range [2]string{canon, bare} {
			if form == key {
				return true
			}
			if len(form) > len(key) && strings.HasPrefix(form, key) && !isNameByte(form[len(key)]) {
				return true
			}
		}
	}
	return false
}

// gateKeys are the comparison forms of a route's webhook and cron paths.
func gateKeys(route state.RouteRecord) []string {
	keys := make([]string, 0, len(route.Webhooks)+len(route.Crons))
	for _, w := range route.Webhooks {
		keys = append(keys, gateKey(w.Path))
	}
	for _, c := range route.Crons {
		keys = append(keys, gateKey(c.Path))
	}
	return keys
}
