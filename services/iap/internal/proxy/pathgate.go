package proxy

import (
	"errors"
	"net/http"
	"path"
	"strings"
	"unicode"
)

// Request-path canonicalisation for the webhook and cron gates.
//
// The IAP decides "is this a gated route?" from the request path, and then hands the request to an app whose
// framework routes it by its own reading of that path: case-insensitively (Express), after decoding it once more
// (a Lambda adapter forwards %65, the framework decodes it), with `..` resolved, with a trailing slash ignored. Any
// difference between the two readings is a way to reach a gated handler without its signature, or to replay a signed
// request on another route. So:
//
//  1. every request path is fully percent-decoded (to a fixed point; one that is still changing after two rounds is
//     refused), and refused when any form of it carries an encoded slash or backslash, a NUL or a dot segment;
//  2. a request whose canonical (decoded, cleaned, case-folded) path equals a webhook's or cron's configured path
//     must satisfy that gate, and must arrive at the app in exactly the configured path's form: any other spelling of
//     it (/Hooks/Stripe, /hooks/stripe/, //hooks/stripe, /hooks/%73tripe) is refused with 400. The IAP doesn't
//     rewrite the path for the app: a sender that spells the path differently gets an error it can see.
//
// Requests with dot segments or encoded slashes are refused for every app, gated route or not. Browsers never send
// them (they resolve dot segments themselves, and encode a literal slash in a segment only on purpose); a legitimate
// `%2F` in a path parameter has to be sent another way (query string, body).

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

// hasEncodedSeparator reports whether s carries an (encoded) slash, backslash or NUL, in any case of the hex digits.
func hasEncodedSeparator(s string) bool {
	if strings.ContainsAny(s, "\\\x00") {
		return true
	}
	lower := strings.ToLower(s)
	return strings.Contains(lower, "%2f") || strings.Contains(lower, "%5c") || strings.Contains(lower, "%00")
}

func hasDotSegment(s string) bool {
	for _, seg := range strings.Split(s, "/") {
		if seg == "." || seg == ".." {
			return true
		}
	}
	return false
}

// canonicalPath returns the case-folded, decoded, cleaned form of an escaped request path, or errBadPath.
func canonicalPath(escaped string) (string, error) {
	forms, ok := decodedForms(escaped)
	if !ok {
		return "", errBadPath
	}
	for _, f := range forms {
		if hasEncodedSeparator(f) || hasDotSegment(f) {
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
	if c, err := canonicalPath(configured); err == nil {
		return c
	}
	// A configured path that can't be canonicalised never matches a request: no request path folds to it.
	return "\x00" + configured
}

// exactForm reports whether the request carries the configured path in exactly that spelling, decoded and encoded.
func exactForm(r *http.Request, configured string) bool {
	return r.URL.Path == configured && r.URL.EscapedPath() == configured
}
