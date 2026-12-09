package proxy

import (
	"bytes"
	"encoding/json"
	"fmt"
	"mime"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	iapcrypto "github.com/Siemko/easier/services/iap/internal/crypto"
	iapruntime "github.com/Siemko/easier/services/iap/internal/runtime"
	"github.com/Siemko/easier/services/iap/internal/state"
)

type Config struct {
	EnvID           string
	ControlPlaneURL string
	StorageDir      string
	SecureCookies   bool
	HTTPClient      *http.Client
}

// StripUntrustedEasierHeaders removes any client-supplied X-Easier-* headers
// before the IAP injects cryptographically verified identity headers (RFC-002).
func StripUntrustedEasierHeaders(h http.Header) {
	for k := range h {
		if strings.HasPrefix(strings.ToLower(k), "x-easier-") {
			h.Del(k)
		}
	}
}

type Server struct {
	cfg     Config
	store   *state.Store
	keyring *iapcrypto.Keyring
	runtime *iapruntime.Manager
}

func NewServer(cfg Config, store *state.Store, keyring *iapcrypto.Keyring) *Server {
	if cfg.EnvID == "" {
		cfg.EnvID = "local"
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: 5 * time.Second}
	}
	return &Server{
		cfg:     cfg,
		store:   store,
		keyring: keyring,
		runtime: iapruntime.NewManager(cfg.StorageDir),
	}
}

// NewHandler preserves a simple constructor for unit tests.
func NewHandler() http.Handler {
	kr, _ := iapcrypto.NewKeyring("dev-default-secret")
	return NewServer(Config{EnvID: "local", ControlPlaneURL: "http://localhost:4000"}, state.NewStore(), kr)
}

func (s *Server) cookieName() string {
	if s.cfg.SecureCookies {
		return "__Host-easier_sess"
	}
	return "easier_sess"
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	StripUntrustedEasierHeaders(r.Header)

	if r.URL.Path == "/healthz" {
		w.Header().Set("Content-Type", "application/json")
		snap := s.store.Load()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":           true,
			"service":      "easier-iap",
			"routes_count": len(snap.RoutesByHost),
		})
		return
	}

	if r.URL.Path == "/.well-known/easier-jwks.json" {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(s.keyring.JWKS())
		return
	}

	route, ok := s.store.RouteForHost(r.Host)
	if !ok {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusNotFound)
		_, _ = fmt.Fprintf(w, "<h1>App not found</h1><p>No Easier app is mapped to <code>%s</code>.</p>", r.Host)
		return
	}

	// Kill Switch / Quarantine check runs BEFORE anything else (RFC-002 §3.2)
	if route.State == "quarantined" || route.State == "budget_paused" {
		s.runtime.Stop(route.AppID)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusUnavailableForLegalReasons)
		_, _ = fmt.Fprintf(w, "<h1>App Paused</h1><p><strong>%s</strong> is currently paused (%s).</p>", route.Slug, route.State)
		return
	}

	if r.URL.Path == "/__easier/callback" {
		s.handleCallback(w, r, route)
		return
	}

	if r.URL.Path == "/__easier/logout" {
		http.SetCookie(w, &http.Cookie{
			Name:     s.cookieName(),
			Value:    "",
			Path:     "/",
			MaxAge:   -1,
			HttpOnly: true,
			Secure:   s.cfg.SecureCookies,
			SameSite: http.SameSiteLaxMode,
		})
		http.Redirect(w, r, "/", http.StatusFound)
		return
	}

	acl, _ := s.store.ACLForApp(route.AppID)

	var (
		userID      string
		userEmail   string
		userName    string
		userRole    string
		authedValid bool
	)

	if c, err := r.Cookie(s.cookieName()); err == nil {
		if claims, err := s.keyring.OpenSession(route.AppID, c.Value); err == nil {
			if !s.store.IsUserRevoked(claims.UserID, claims.SessionVer) {
				role := s.store.EvaluateRole(route.AppID, claims.UserID, claims.Email, claims.OrgDomain)
				if role != "" {
					userID = claims.UserID
					userEmail = claims.Email
					userName = claims.DisplayName
					userRole = role
					authedValid = true
				}
			}
		}
	}

	if !authedValid {
		if acl.Visibility == "public" {
			userRole = "public"
		} else {
			// Clear stale cookie if user was revoked, then redirect to Auth Broker
			http.SetCookie(w, &http.Cookie{
				Name:     s.cookieName(),
				Value:    "",
				Path:     "/",
				MaxAge:   -1,
				HttpOnly: true,
				Secure:   s.cfg.SecureCookies,
				SameSite: http.SameSiteLaxMode,
			})
			authURL := fmt.Sprintf("%s/auth/authorize?app=%s&return_to=%s",
				strings.TrimRight(s.cfg.ControlPlaneURL, "/"),
				url.QueryEscape(route.AppID),
				url.QueryEscape(r.URL.RequestURI()),
			)
			http.Redirect(w, r, authURL, http.StatusFound)
			return
		}
	}

	// Inject trusted X-Easier-* identity headers & Ed25519 assertion JWT
	r.Header.Set("X-Easier-App-Id", route.AppID)
	r.Header.Set("X-Easier-User-Role", userRole)
	if authedValid {
		r.Header.Set("X-Easier-User-Id", userID)
		r.Header.Set("X-Easier-User-Email", userEmail)
		r.Header.Set("X-Easier-User-Name", userName)
		if jwt, err := s.keyring.SignAssertionJWT(s.cfg.EnvID, route.AppID, userID, userEmail, userRole); err == nil {
			r.Header.Set("X-Easier-Assertion", jwt)
		}
	}

	if r.URL.Path == "/__easier/whoami" {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"app_id":    r.Header.Get("X-Easier-App-Id"),
			"user_id":   r.Header.Get("X-Easier-User-Id"),
			"email":     r.Header.Get("X-Easier-User-Email"),
			"name":      r.Header.Get("X-Easier-User-Name"),
			"role":      r.Header.Get("X-Easier-User-Role"),
			"assertion": r.Header.Get("X-Easier-Assertion"),
		})
		return
	}

	if route.RuntimeTier != "static" && route.ActiveReleaseID != "" {
		s.proxyDynamicRelease(w, r, route)
		return
	}

	s.serveStaticRelease(w, r, route)
}

func (s *Server) proxyDynamicRelease(w http.ResponseWriter, r *http.Request, route state.RouteRecord) {
	if route.DBEngine == "sqlite" {
		release, err := s.runtime.AcquireSQLiteSlot(r.Context(), route.AppID)
		if err != nil {
			w.Header().Set("Retry-After", "2")
			http.Error(w, "app busy (sqlite queue timeout)", http.StatusServiceUnavailable)
			return
		}
		defer release()
	}

	port, err := s.runtime.EnsureRunning(r.Context(), route.AppID, route.ActiveReleaseID)
	if err != nil {
		http.Error(w, fmt.Sprintf("failed to wake dynamic app %s: %v", route.Slug, err), http.StatusBadGateway)
		return
	}

	target, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", port))
	rp := httputil.NewSingleHostReverseProxy(target)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
	rp.ServeHTTP(w, r)
}

func (s *Server) handleCallback(w http.ResponseWriter, r *http.Request, route state.RouteRecord) {
	code := r.URL.Query().Get("code")
	returnTo := r.URL.Query().Get("return_to")
	if returnTo == "" || !strings.HasPrefix(returnTo, "/") {
		returnTo = "/"
	}
	if code == "" {
		http.Error(w, "missing auth code", http.StatusBadRequest)
		return
	}

	reqBody, _ := json.Marshal(map[string]string{
		"code":   code,
		"app_id": route.AppID,
	})
	endpoint := strings.TrimRight(s.cfg.ControlPlaneURL, "/") + "/v1/auth/exchange"
	resp, err := s.cfg.HTTPClient.Post(endpoint, "application/json", bytes.NewReader(reqBody))
	if err != nil {
		http.Error(w, "auth broker unreachable", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		http.Error(w, "invalid or expired auth code", http.StatusUnauthorized)
		return
	}

	var exchanged struct {
		UserID      string `json:"user_id"`
		Email       string `json:"email"`
		DisplayName string `json:"display_name"`
		OrgDomain   string `json:"org_domain"`
		SessionVer  int64  `json:"session_ver"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&exchanged); err != nil {
		http.Error(w, "invalid auth response", http.StatusBadGateway)
		return
	}

	now := time.Now().Unix()
	sealed, err := s.keyring.SealSession(iapcrypto.SessionClaims{
		UserID:      exchanged.UserID,
		Email:       exchanged.Email,
		DisplayName: exchanged.DisplayName,
		OrgDomain:   exchanged.OrgDomain,
		AppID:       route.AppID,
		SessionVer:  exchanged.SessionVer,
		IssuedAt:    now,
		ExpiresAt:   now + 43200,
	})
	if err != nil {
		http.Error(w, "session sealing failed", http.StatusInternalServerError)
		return
	}

	http.SetCookie(w, &http.Cookie{
		Name:     s.cookieName(),
		Value:    sealed,
		Path:     "/",
		MaxAge:   43200,
		HttpOnly: true,
		Secure:   s.cfg.SecureCookies,
		SameSite: http.SameSiteLaxMode,
	})
	http.Redirect(w, r, returnTo, http.StatusFound)
}

func (s *Server) serveStaticRelease(w http.ResponseWriter, r *http.Request, route state.RouteRecord) {
	if route.ActiveReleaseID == "" {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = fmt.Fprintf(w, "<h1>%s</h1><p>App created. Deploy your first release with <code>easier deploy</code>.</p>", route.Slug)
		return
	}

	releaseRoot := filepath.Join(s.cfg.StorageDir, "apps", route.AppID, "static", route.ActiveReleaseID)
	reqPath := filepath.Clean("/" + r.URL.Path)
	rel := strings.TrimPrefix(reqPath, "/")
	if rel == "" {
		rel = "index.html"
	}

	candidate := filepath.Join(releaseRoot, rel)
	if !strings.HasPrefix(candidate, filepath.Clean(releaseRoot)+string(os.PathSeparator)) && candidate != filepath.Clean(releaseRoot) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}

	info, err := os.Stat(candidate)
	if err == nil && info.IsDir() {
		candidate = filepath.Join(candidate, "index.html")
		info, err = os.Stat(candidate)
	}
	if err != nil && route.SPAFallback {
		fallback := filepath.Join(releaseRoot, "index.html")
		if fInfo, fErr := os.Stat(fallback); fErr == nil && !fInfo.IsDir() {
			candidate = fallback
			err = nil
		}
	}
	if err != nil {
		http.NotFound(w, r)
		return
	}

	// Default security headers (RFC-002 §6)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
	if ct := mime.TypeByExtension(filepath.Ext(candidate)); ct != "" {
		w.Header().Set("Content-Type", ct)
	}

	http.ServeFile(w, r, candidate)
}
