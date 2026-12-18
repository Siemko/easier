package proxy

import (
	"net/http"
	"path"
	"strings"
)

// The sign-in callback redirects the browser to the return_to the sign-in started from. It must stay on the app: a
// browser reads `/\evil.example` as `//evil.example` (a backslash is a slash to it), a protocol-relative URL to
// another site, and http.Redirect used to *produce* such a Location from `/x/../%5Cevil.example` by cleaning the path
// (the dot segment swallowed `/x/`, leaving the backslash first). So the value is judged in the form it will be sent
// in, and the Location header is set here, not by http.Redirect.

// sanitizeReturnTo returns the Location to redirect to for a callback's return_to: an absolute path on the app,
// cleaned, or "/" when the value isn't one. A value is refused when it
//   - doesn't start with a single "/" (so no scheme, no host, no `//`),
//   - carries a backslash, raw or percent-encoded (once or twice), or a control character, anywhere,
//   - has a path that, decoded to a fixed point, starts with `//`, holds an encoded control character or a dot segment.
func sanitizeReturnTo(returnTo string) string {
	if !strings.HasPrefix(returnTo, "/") || strings.HasPrefix(returnTo, "//") {
		return "/"
	}
	forms, ok := decodedForms(returnTo)
	if !ok {
		return "/"
	}
	for _, f := range forms {
		if strings.Contains(f, "\\") {
			return "/"
		}
	}
	for i := 0; i < len(returnTo); i++ {
		if returnTo[i] < 0x20 || returnTo[i] == 0x7f {
			return "/"
		}
	}

	p, rest := returnTo, ""
	if i := strings.IndexAny(returnTo, "?#"); i >= 0 {
		p, rest = returnTo[:i], returnTo[i:]
	}
	pathForms, _ := decodedForms(p)
	for _, f := range pathForms {
		if strings.HasPrefix(f, "//") || hasDotSegment(f) || hasControl(f) {
			return "/"
		}
	}

	// What http.Redirect did, minus the surprises: clean the path, keep a trailing slash, append query and fragment.
	cleaned := path.Clean(p)
	if strings.HasSuffix(p, "/") && !strings.HasSuffix(cleaned, "/") {
		cleaned += "/"
	}
	out := cleaned + rest
	if !strings.HasPrefix(out, "/") || strings.HasPrefix(out, "//") || strings.Contains(out, "\\") {
		return "/"
	}
	return out
}

func hasControl(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

// isSafeReturnTo reports whether return_to is acceptable as it is (it needs no fallback to "/").
func isSafeReturnTo(returnTo string) bool {
	return sanitizeReturnTo(returnTo) != "/" || returnTo == "/"
}

// redirectTo answers 302 to location (already sanitised) without http.Redirect's rewriting of it.
func redirectTo(w http.ResponseWriter, location string) {
	w.Header().Set("Location", location)
	w.WriteHeader(http.StatusFound)
}
