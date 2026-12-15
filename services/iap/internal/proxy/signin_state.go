package proxy

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"html"
	"net/http"
	"net/url"
	"strings"

	"github.com/Siemko/easier/services/iap/internal/state"
)

// Sign-in state binds an app's /__easier/callback to the browser that was sent to sign in (login CSRF): before the
// redirect to the control plane's /auth/authorize the IAP puts a random state in a host-only cookie and in the URL;
// the control plane echoes it to the callback, which redeems the code only when the two match. Without it, anyone
// with access to an app could send someone a callback link carrying a code of their own and have them use the app as
// the sender.
//
// One cookie per browser (and app host), reused by every sign-in while it lives: tabs signing in at once share it, and
// a signed-out app polling its API can't pile up cookies. Reuse doesn't renew it: a state lives at most 10 minutes
// from when it was minted (it shows up in URLs, so it must not stay valid indefinitely).
//
// A callback that doesn't match starts the sign-in over once (the code is never redeemed): a magic link opened in
// another browser then still signs that browser in. States minted by such a restart start with "r"; a restart that
// doesn't match either (cookies blocked, or a crafted link) ends on an error page instead of looping.

const signInStateMaxAge = 600 // seconds: as long as a magic link or a sign-in at Google may take

func (s *Server) signInStateCookieName() string {
	if s.cfg.SecureCookies {
		return "__Host-easier_state"
	}
	return "easier_state"
}

// newSignInState is "a" (first attempt) or "r" (a restart) followed by 256 random bits, base64url.
func newSignInState(restart bool) string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(fmt.Sprintf("crypto/rand failed: %v", err))
	}
	prefix := "a"
	if restart {
		prefix = "r"
	}
	return prefix + base64.RawURLEncoding.EncodeToString(b)
}

func isSignInState(v string) bool {
	if len(v) != 44 || (v[0] != 'a' && v[0] != 'r') {
		return false
	}
	_, err := base64.RawURLEncoding.DecodeString(v[1:])
	return err == nil
}

// currentSignInState is the request's state cookie, if it carries exactly one well-formed value.
func (s *Server) currentSignInState(r *http.Request) string {
	found := ""
	for _, c := range r.Cookies() {
		if c.Name != s.signInStateCookieName() {
			continue
		}
		if found != "" && found != c.Value {
			return "" // several different values (a tossed cookie next to ours): none
		}
		found = c.Value
	}
	if !isSignInState(found) {
		return ""
	}
	return found
}

// redirectToSignIn sends the browser to the control plane's sign-in for the app, returning to returnTo afterwards,
// with this browser's sign-in state (the current one, or a new one; always a new one for a restart).
func (s *Server) redirectToSignIn(w http.ResponseWriter, r *http.Request, route state.RouteRecord, returnTo string, restart bool) {
	st := s.currentSignInState(r)
	if st == "" || restart {
		st = newSignInState(restart)
		http.SetCookie(w, &http.Cookie{
			Name:     s.signInStateCookieName(),
			Value:    st,
			Path:     "/",
			MaxAge:   signInStateMaxAge,
			HttpOnly: true,
			Secure:   s.cfg.SecureCookies,
			SameSite: http.SameSiteLaxMode,
		})
	}
	authURL := fmt.Sprintf("%s/auth/authorize?app=%s&return_to=%s&state=%s",
		strings.TrimRight(s.cfg.ControlPlaneURL, "/"),
		url.QueryEscape(route.AppID),
		url.QueryEscape(returnTo),
		url.QueryEscape(st),
	)
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, authURL, http.StatusFound)
}

// checkCallbackState reports whether the callback may redeem its code. When it may not, it has answered: a restart
// of the sign-in, or (a restart that didn't match either) an error page.
func (s *Server) checkCallbackState(w http.ResponseWriter, r *http.Request, route state.RouteRecord, returnTo string) bool {
	got := r.URL.Query().Get("state")
	want := s.currentSignInState(r)
	if want != "" && len(got) == len(want) && subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1 {
		return true
	}
	if strings.HasPrefix(got, "r") {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = fmt.Fprintf(w, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`+
			`<title>Sign-in didn't complete</title><h1>Sign-in didn't complete</h1>`+
			`<p>This browser didn't keep the sign-in cookie for <strong>%s</strong>, or the sign-in link came from somewhere else. `+
			`Allow cookies for this site and try again.</p><p><a href="%s">Try again</a></p>`,
			html.EscapeString(route.Slug), html.EscapeString(returnTo))
		return false
	}
	s.redirectToSignIn(w, r, route, returnTo, true)
	return false
}
