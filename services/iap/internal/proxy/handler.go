package proxy

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/Siemko/easier/services/iap/internal/activity"
	iapcrypto "github.com/Siemko/easier/services/iap/internal/crypto"
	"github.com/Siemko/easier/services/iap/internal/docs"
	iapruntime "github.com/Siemko/easier/services/iap/internal/runtime"
	"github.com/Siemko/easier/services/iap/internal/state"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

type Config struct {
	EnvID             string
	ControlPlaneURL   string
	DataPlaneToken    string
	StorageDir        string
	S3Bucket          string
	S3Client          *s3.Client
	Secrets           docs.Source
	LambdaClient      iapruntime.LambdaInvoker
	CronSecret        string
	ConnectorSecret   string
	SecureCookies     bool
	AllowLocalRuntime bool
	AllowPrivateProxy bool
	HTTPClient        *http.Client
	// Activity counts requests to container apps for the control plane's sleep decisions (nil: not tracked).
	Activity *activity.Tracker
	// NoSharePromo leaves the "Shared with Easier" line off the IAP's own pages (EASIER_SHARE_PROMO=off).
	NoSharePromo bool
}

// StripUntrustedEasierHeaders removes any client-supplied X-Easier-* or X_Easier_* headers
// before the IAP injects cryptographically verified identity headers (RFC-002).
//
// It also removes X-Easier-* names from the client's Connection header: httputil.ReverseProxy deletes every header a
// request's Connection header names (hop-by-hop, RFC 9110 §7.6.1) after the IAP has set its own, so `Connection:
// X-Easier-App-Id` would otherwise strip the injected identity headers on the way to the app. Other tokens (upgrade,
// keep-alive, …) are kept.
func StripUntrustedEasierHeaders(h http.Header) {
	for k := range h {
		if isEasierHeaderName(k) {
			h.Del(k)
		}
	}
	values := h.Values("Connection")
	if len(values) == 0 {
		return
	}
	kept := make([]string, 0, len(values))
	changed := false
	for _, v := range values {
		tokens := make([]string, 0, 2)
		for _, tok := range strings.Split(v, ",") {
			tok = strings.TrimSpace(tok)
			if tok == "" {
				continue
			}
			if isEasierHeaderName(tok) {
				changed = true
				continue
			}
			tokens = append(tokens, tok)
		}
		if len(tokens) > 0 {
			kept = append(kept, strings.Join(tokens, ", "))
		}
	}
	if !changed {
		return
	}
	h.Del("Connection")
	for _, v := range kept {
		h.Add("Connection", v)
	}
}

func isEasierHeaderName(name string) bool {
	return strings.HasPrefix(strings.ReplaceAll(strings.ToLower(name), "_", "-"), "x-easier-")
}

type Server struct {
	cfg                Config
	store              *state.Store
	keyring            *iapcrypto.Keyring
	runtime            *iapruntime.Manager
	connectorTransport *http.Transport
	containers         *containerPools
	// Asks the control plane to wake sleeping container apps (nil without a control plane).
	waker *waker
	// Container dials failing soon after a route became running, logged once per transition.
	earlyDials earlyDials
	// The clock and logger of those lines (tests replace them).
	now  func() time.Time
	logf func(format string, args ...any)
}

// NewServer builds the IAP handler. An empty CronSecret or ConnectorSecret
// disables the corresponding gate (all requests rejected); main.go is
// responsible for supplying dev defaults. A nil Secrets source reads the
// control documents from files under StorageDir.
func NewServer(cfg Config, store *state.Store, keyring *iapcrypto.Keyring) *Server {
	if cfg.EnvID == "" {
		cfg.EnvID = "local"
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: 5 * time.Second}
	}
	if cfg.Secrets == nil {
		cfg.Secrets = docs.NewFileSource(cfg.StorageDir)
	}
	srv := &Server{
		cfg:                cfg,
		store:              store,
		keyring:            keyring,
		runtime:            iapruntime.NewManager(cfg.StorageDir, cfg.S3Bucket, cfg.S3Client),
		connectorTransport: newConnectorTransport(cfg.AllowPrivateProxy),
		containers:         newContainerPools(),
		now:                time.Now,
		logf:               log.Printf,
	}
	if cfg.ControlPlaneURL != "" && cfg.ControlPlaneURL != "none" {
		srv.waker = newWaker(cfg.ControlPlaneURL, cfg.EnvID, cfg.DataPlaneToken)
	}
	return srv
}

// Close stops all locally managed app processes and releases idle upstream
// connections. Call it after the HTTP server has shut down.
func (s *Server) Close() {
	s.runtime.StopAll()
	s.connectorTransport.CloseIdleConnections()
	s.containers.closeIdle()
}

// newConnectorTransport returns the shared transport for the connector proxy.
// Unless private targets are allowed, every dial goes through safeDialContext,
// which validates the resolved IP at connect time. Because only DialContext is
// overridden, TLS verification still uses the original URL hostname.
func newConnectorTransport(allowPrivate bool) *http.Transport {
	dial := (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	if !allowPrivate {
		dial = safeDialContext
	}
	return &http.Transport{
		Proxy:                 nil,
		DialContext:           dial,
		TLSClientConfig:       &tls.Config{MinVersion: tls.VersionTLS12},
		ForceAttemptHTTP2:     true,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		IdleConnTimeout:       90 * time.Second,
		MaxIdleConnsPerHost:   16,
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
	cronSig := r.Header.Get("X-Easier-Cron-Signature")
	connectorToken := r.Header.Get("X-Easier-Connector-Token")
	StripUntrustedEasierHeaders(r.Header)

	if r.URL.Path == "/healthz" {
		w.Header().Set("Content-Type", "application/json")
		// Readiness: with a control plane, not before its first snapshot (a refused data-plane token then fails the
		// deployment's health checks, and ECS rolls it back). Only the first: losing the stream later keeps serving.
		if s.cfg.ControlPlaneURL != "" && s.cfg.ControlPlaneURL != "none" && !s.store.Synced() {
			w.WriteHeader(http.StatusServiceUnavailable)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":      false,
				"service": "easier-iap",
				"reason":  "waiting for the control plane's first snapshot",
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":      true,
			"service": "easier-iap",
		})
		return
	}

	if r.URL.Path == "/.well-known/easier-jwks.json" {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(s.keyring.JWKS())
		return
	}

	// Internal Managed Connector Proxy (RFC-003 §6 — requires verified X-Easier-Connector-Token!)
	if strings.HasPrefix(r.URL.Path, "/__easier/connectors/") {
		s.handleConnectorProxy(w, r, connectorToken)
		return
	}

	route, ok := s.store.RouteForHost(r.Host)
	if !ok {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusNotFound)
		_, _ = fmt.Fprintf(w, "<h1>App not found</h1><p>No Easier app is mapped to <code>%s</code>.</p>", html.EscapeString(r.Host))
		return
	}

	if r.URL.Path == "/__easier/report" {
		s.handleReport(w, r, route)
		return
	}

	// Kill Switch / Quarantine check runs BEFORE anything else (RFC-002 §3.2)
	if route.State == "quarantined" || route.State == "budget_paused" {
		s.runtime.Stop(route.AppID)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusUnavailableForLegalReasons)
		_, _ = fmt.Fprintf(w, "<h1>App Paused</h1><p><strong>%s</strong> is currently paused (%s).</p>", html.EscapeString(route.Slug), html.EscapeString(route.State))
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
	reportURL := ""
	if acl.Visibility == "public" {
		reportURL = s.reportAbuseURL(route.AppID)
	}

	cleanPath := path.Clean("/" + r.URL.Path)

	// 1. Proxy-layer Cron Gate (RFC-002 §7)
	if cronRule, matched := matchCron(route.Crons, cleanPath); matched {
		if !s.verifyCronSignature(cronSig, route.AppID, cronRule.Path) {
			http.Error(w, "invalid or missing cron signature", http.StatusUnauthorized)
			return
		}
		r.Header.Set("X-Easier-App-Id", route.AppID)
		r.Header.Set("X-Easier-Actor-Type", "cron")
		r.Header.Set("X-Easier-Cron-Name", cronRule.Name)
		rw := newReportHeaderWriter(w, reportURL)
		defer rw.finalize()
		s.dispatchApp(rw, r, route, activity.Cron, true)
		return
	}

	// 2. Proxy-layer Webhook Gate (RFC-002 §7 — verifies HMAC/Slack BEFORE waking app compute!)
	if whRule, matched := matchWebhook(route.Webhooks, r.Method, cleanPath); matched {
		if err := s.verifyWebhook(r, route.AppID, whRule); err != nil {
			if errors.Is(err, errSecretsUnavailable) {
				http.Error(w, "webhook verification temporarily unavailable", http.StatusServiceUnavailable)
				return
			}
			http.Error(w, "webhook verification failed", http.StatusUnauthorized)
			return
		}
		r.Header.Set("X-Easier-App-Id", route.AppID)
		r.Header.Set("X-Easier-Actor-Type", "webhook")
		rw := newReportHeaderWriter(w, reportURL)
		defer rw.finalize()
		s.dispatchApp(rw, r, route, activity.Webhook, true)
		return
	}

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
			s.redirectToSignIn(w, r, route, r.URL.RequestURI(), false)
			return
		}
	}

	rw := newReportHeaderWriter(w, reportURL)
	defer rw.finalize()
	w = rw

	// The activation funnel's first viewer visit (docs/operations/funnel.md): a request by a signed-in user other than
	// the owner, or a page load by an anonymous visitor of a public app. Counted, never who.
	if s.cfg.Activity != nil && !strings.HasPrefix(path.Clean("/"+r.URL.Path), "/__easier/") {
		if authedValid && userRole != "owner" && !strings.EqualFold(userEmail, route.OwnerEmail) {
			s.cfg.Activity.Visit(route.AppID, activity.Viewer)
		} else if !authedValid && activity.ClassOf(r) == activity.Browser {
			s.cfg.Activity.Visit(route.AppID, activity.Anonymous)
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

	s.dispatchApp(w, r, route, activity.ClassOf(r), authedValid)
}

// dispatchApp serves a request that passed the IAP's checks; authenticated: with a session, a verified webhook
// signature or a signed cron (not an anonymous visitor of a public app).
func (s *Server) dispatchApp(w http.ResponseWriter, r *http.Request, route state.RouteRecord, class activity.Class, authenticated bool) {
	// From here the request is the app's: the IAP has read its own cookies, which never reach app code.
	stripIAPCookies(r.Header)
	if route.RuntimeTier == "container" {
		// A request to a sleeping app never reaches it: an accepted wake counts as its request (the control plane
		// records it), a refused one doesn't.
		asleep := route.ContainerState == "asleep" || route.ContainerState == "waking"
		if s.cfg.Activity != nil && !asleep && !strings.HasPrefix(path.Clean("/"+r.URL.Path), "/__easier/") {
			defer s.cfg.Activity.Begin(route.AppID, class, authenticated)()
		}
		s.dispatchContainer(w, r, route, class, authenticated)
		return
	}
	if route.LambdaArn != "" && s.cfg.LambdaClient != nil {
		if route.DBEngine == "sqlite" {
			release, err := s.runtime.AcquireSQLiteSlot(r.Context(), route.AppID)
			if err != nil {
				w.Header().Set("Retry-After", "2")
				http.Error(w, "app busy (sqlite queue timeout)", http.StatusServiceUnavailable)
				return
			}
			defer release()
		}
		if err := iapruntime.InvokeLambdaHTTP(r.Context(), s.cfg.LambdaClient, route.LambdaArn, w, r); err != nil {
			log.Printf("[iap] lambda invocation failed for %s: %v", route.AppID, err)
			http.Error(w, "upstream service unavailable", http.StatusBadGateway)
		}
		return
	}
	if route.RuntimeTier != "static" && route.ActiveReleaseID != "" {
		if !s.cfg.AllowLocalRuntime {
			http.Error(w, "isolated lambda runtime required in production", http.StatusServiceUnavailable)
			return
		}
		s.proxyDynamicRelease(w, r, route)
		return
	}
	s.serveStaticRelease(w, r, route)
}

func matchWebhook(rules []state.WebhookRule, method, path string) (state.WebhookRule, bool) {
	for _, rule := range rules {
		if rule.Path != path {
			continue
		}
		for _, m := range rule.Methods {
			if strings.EqualFold(m, method) {
				return rule, true
			}
		}
	}
	return state.WebhookRule{}, false
}

func matchCron(rules []state.CronRule, path string) (state.CronRule, bool) {
	for _, rule := range rules {
		if rule.Path == path {
			return rule, true
		}
	}
	return state.CronRule{}, false
}

var errSecretsUnavailable = errors.New("secrets unavailable")

func (s *Server) verifyWebhook(r *http.Request, appID string, rule state.WebhookRule) error {
	if rule.Verify == nil {
		return fmt.Errorf("webhook verification config is required")
	}
	const maxWebhookBody = 5 << 20 // 5 MB cap (RFC-002 §7)
	body, err := io.ReadAll(io.LimitReader(r.Body, maxWebhookBody+1))
	if err != nil {
		return fmt.Errorf("failed reading body")
	}
	if len(body) > maxWebhookBody {
		return fmt.Errorf("body exceeds 5MB limit")
	}
	r.Body = io.NopCloser(bytes.NewReader(body))

	secrets, err := s.cfg.Secrets.AppSecrets(r.Context(), appID)
	if err != nil {
		log.Printf("[iap] webhook secrets for app %s unavailable: %v", appID, err)
		return errSecretsUnavailable
	}
	secret := secrets[rule.Verify.SecretEnv]
	if secret == "" {
		return fmt.Errorf("secret %s not configured", rule.Verify.SecretEnv)
	}

	switch rule.Verify.Type {
	case "hmac-sha256":
		sigHeader := r.Header.Get(rule.Verify.Header)
		if sigHeader == "" {
			return fmt.Errorf("missing %s header", rule.Verify.Header)
		}
		if rule.Verify.Prefix != "" {
			if !strings.HasPrefix(sigHeader, rule.Verify.Prefix) {
				return fmt.Errorf("invalid signature prefix")
			}
			sigHeader = strings.TrimPrefix(sigHeader, rule.Verify.Prefix)
		}
		got, err := hex.DecodeString(sigHeader)
		if err != nil {
			return fmt.Errorf("malformed hex signature")
		}
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write(body)
		if !hmac.Equal(got, mac.Sum(nil)) {
			return fmt.Errorf("signature mismatch")
		}
		return nil

	case "slack-signing":
		tsStr := r.Header.Get("X-Slack-Request-Timestamp")
		sigHeader := r.Header.Get("X-Slack-Signature")
		ts, err := strconv.ParseInt(tsStr, 10, 64)
		if err != nil || abs64(time.Now().Unix()-ts) > 300 {
			return fmt.Errorf("invalid or stale slack timestamp")
		}
		if !strings.HasPrefix(sigHeader, "v0=") {
			return fmt.Errorf("missing v0= slack signature")
		}
		got, err := hex.DecodeString(strings.TrimPrefix(sigHeader, "v0="))
		if err != nil {
			return fmt.Errorf("malformed slack signature")
		}
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write([]byte("v0:" + tsStr + ":"))
		mac.Write(body)
		if !hmac.Equal(got, mac.Sum(nil)) {
			return fmt.Errorf("slack signature mismatch")
		}
		return nil

	default:
		return fmt.Errorf("unsupported verify type %q", rule.Verify.Type)
	}
}

func (s *Server) verifyCronSignature(raw, appID, path string) bool {
	// Format: t=<unix>,v1=<hex(hmac-sha256(cronSecret, t + ":" + appID + ":" + path))>
	if raw == "" || s.cfg.CronSecret == "" {
		return false
	}
	var tsStr, sigHex string
	for _, part := range strings.Split(raw, ",") {
		kv := strings.SplitN(strings.TrimSpace(part), "=", 2)
		if len(kv) != 2 {
			continue
		}
		if kv[0] == "t" {
			tsStr = kv[1]
		} else if kv[0] == "v1" {
			sigHex = kv[1]
		}
	}
	ts, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil || abs64(time.Now().Unix()-ts) > 60 {
		return false
	}
	got, err := hex.DecodeString(sigHex)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, []byte(s.cfg.CronSecret))
	mac.Write([]byte(tsStr + ":" + appID + ":" + path))
	return hmac.Equal(got, mac.Sum(nil))
}

func abs64(v int64) int64 {
	if v < 0 {
		return -v
	}
	return v
}

var (
	_, cgnatCIDR, _ = net.ParseCIDR("100.64.0.0/10")
	_, nat64CIDR, _ = net.ParseCIDR("64:ff9b::/96")
)

func isBlockedIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() {
		return true
	}
	if cgnatCIDR != nil && cgnatCIDR.Contains(ip) {
		return true
	}
	if nat64CIDR != nil && nat64CIDR.Contains(ip) {
		return true
	}
	return false
}

func safeDialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if strings.EqualFold(host, "localhost") || strings.HasSuffix(strings.ToLower(host), ".internal") {
		return nil, fmt.Errorf("blocked host %q", host)
	}
	ips, err := net.DefaultResolver.LookupIP(ctx, "ip", host)
	if err != nil || len(ips) == 0 {
		return nil, fmt.Errorf("failed resolving %q", host)
	}
	var chosen net.IP
	for _, ip := range ips {
		if isBlockedIP(ip) {
			return nil, fmt.Errorf("blocked private/link-local IP %s", ip.String())
		}
		if chosen == nil {
			chosen = ip
		}
	}
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	return dialer.DialContext(ctx, network, net.JoinHostPort(chosen.String(), port))
}

func (s *Server) handleConnectorProxy(w http.ResponseWriter, r *http.Request, connectorToken string) {
	// Authenticate caller via constant-time ConnectorSecret (blocks unauthenticated internet access!)
	if s.cfg.ConnectorSecret == "" || !hmac.Equal([]byte(connectorToken), []byte(s.cfg.ConnectorSecret)) {
		http.Error(w, "unauthorized connector caller", http.StatusUnauthorized)
		return
	}

	// Reject raw path traversal or encoded dot segments before routing
	rawLower := strings.ToLower(r.URL.RawPath)
	if strings.Contains(r.URL.Path, "..") || strings.Contains(rawLower, "%2e") || strings.Contains(rawLower, "%2f") {
		http.Error(w, "invalid connector path", http.StatusBadRequest)
		return
	}

	rest := strings.TrimPrefix(r.URL.Path, "/__easier/connectors/")
	slashIdx := strings.Index(rest, "/")
	var name, upstreamPath string
	if slashIdx < 0 {
		name = rest
		upstreamPath = "/"
	} else {
		name = rest[:slashIdx]
		upstreamPath = path.Clean("/" + rest[slashIdx:])
	}

	con, ok := s.store.ConnectorByName(name)
	if !ok {
		http.Error(w, "connector not found", http.StatusNotFound)
		return
	}
	if con.Revoked {
		http.Error(w, "connector revoked by administrator", http.StatusForbidden)
		return
	}

	if len(con.AllowedMethods) > 0 {
		allowed := false
		for _, m := range con.AllowedMethods {
			if strings.EqualFold(m, r.Method) {
				allowed = true
				break
			}
		}
		if !allowed {
			http.Error(w, "method not allowed on connector", http.StatusForbidden)
			return
		}
	}

	if len(con.AllowedPathPrefixes) > 0 {
		allowed := false
		for _, p := range con.AllowedPathPrefixes {
			if strings.HasPrefix(upstreamPath, path.Clean("/"+p)) {
				allowed = true
				break
			}
		}
		if !allowed {
			http.Error(w, "path not allowed on connector", http.StatusForbidden)
			return
		}
	}

	target, err := url.Parse(strings.TrimRight(con.TargetBaseURL, "/"))
	if err != nil || target.Host == "" {
		http.Error(w, "invalid connector target", http.StatusBadGateway)
		return
	}
	if !s.cfg.AllowPrivateProxy && target.Scheme != "https" {
		http.Error(w, "connector target must use https", http.StatusForbidden)
		return
	}

	connectorSecrets, err := s.cfg.Secrets.ConnectorSecrets(r.Context())
	if err != nil {
		log.Printf("[iap] connector secrets unavailable (connector %s): %v", name, err)
		http.Error(w, "connector credentials unavailable", http.StatusServiceUnavailable)
		return
	}
	secret := connectorSecrets[name]

	// ReverseProxy never follows upstream redirects; they are relayed to the caller.
	rp := &httputil.ReverseProxy{
		Transport: s.connectorTransport,
		Director: func(req *http.Request) {
			req.URL.Scheme = target.Scheme
			req.URL.Host = target.Host
			req.URL.Path = strings.TrimRight(target.Path, "/") + upstreamPath
			req.Host = target.Host
			// Strip sensitive client/proxy headers before forwarding to third parties
			req.Header.Del("Authorization")
			req.Header.Del("Cookie")
			// A nil value (rather than Del) stops ReverseProxy re-adding the client IP.
			req.Header["X-Forwarded-For"] = nil
			req.Header.Del("X-Forwarded-Host")
			req.Header.Del("X-Forwarded-Proto")
			if secret != "" {
				hdrName := con.AuthHeaderName
				if hdrName == "" {
					hdrName = "Authorization"
				}
				req.Header.Set(hdrName, con.AuthHeaderPrefix+secret)
			}
		},
	}
	rp.ServeHTTP(w, r)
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
	rp.ModifyResponse = func(res *http.Response) error {
		res.Header.Del(undeliveredHeader) // only the IAP says a request wasn't delivered
		enforceUpstreamReportHeader(w, res)
		return nil
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
	rp.ServeHTTP(w, r)
}

func isSafeReturnTo(returnTo string) bool {
	if !strings.HasPrefix(returnTo, "/") || strings.HasPrefix(returnTo, "//") || strings.HasPrefix(returnTo, "/\\") {
		return false
	}
	for i := 0; i < len(returnTo); i++ {
		if returnTo[i] < 0x20 || returnTo[i] == 0x7f {
			return false
		}
	}
	return true
}

func (s *Server) handleCallback(w http.ResponseWriter, r *http.Request, route state.RouteRecord) {
	code := r.URL.Query().Get("code")
	returnTo := r.URL.Query().Get("return_to")
	if !isSafeReturnTo(returnTo) {
		returnTo = "/"
	}
	if code == "" {
		http.Error(w, "missing auth code", http.StatusBadRequest)
		return
	}
	// Only a callback this browser was sent to sign in for redeems its code (signin_state.go).
	if !s.checkCallbackState(w, r, route, returnTo) {
		return
	}

	reqBody, _ := json.Marshal(map[string]string{
		"code":   code,
		"app_id": route.AppID,
	})
	endpoint := strings.TrimRight(s.cfg.ControlPlaneURL, "/") + "/v1/auth/exchange"
	reqOut, _ := http.NewRequestWithContext(r.Context(), http.MethodPost, endpoint, bytes.NewReader(reqBody))
	reqOut.Header.Set("Content-Type", "application/json")
	if s.cfg.DataPlaneToken != "" {
		reqOut.Header.Set("Authorization", "Bearer "+s.cfg.DataPlaneToken)
	}
	resp, err := s.cfg.HTTPClient.Do(reqOut)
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
		_, _ = fmt.Fprintf(w, "<h1>%s</h1><p>App created. Deploy your first release with <code>easier deploy</code>.</p>", html.EscapeString(route.Slug))
		return
	}

	reqPath := filepath.Clean("/" + r.URL.Path)
	rel := strings.TrimPrefix(reqPath, "/")
	if rel == "" {
		rel = "index.html"
	}

	// AWS Production Mode: stream static release directly from private S3 bucket
	if s.cfg.S3Bucket != "" && s.cfg.S3Client != nil {
		s.serveStaticFromS3(w, r, route, rel)
		return
	}

	releaseRoot := filepath.Join(s.cfg.StorageDir, "apps", route.AppID, "static", route.ActiveReleaseID)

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

func (s *Server) serveStaticFromS3(w http.ResponseWriter, r *http.Request, route state.RouteRecord, rel string) {
	prefix := fmt.Sprintf("apps/%s/static/%s/", route.AppID, route.ActiveReleaseID)
	key := prefix + rel
	out, err := s.cfg.S3Client.GetObject(r.Context(), &s3.GetObjectInput{
		Bucket: &s.cfg.S3Bucket,
		Key:    &key,
	})
	if err != nil && route.SPAFallback && rel != "index.html" {
		fallbackKey := prefix + "index.html"
		out, err = s.cfg.S3Client.GetObject(r.Context(), &s3.GetObjectInput{
			Bucket: &s.cfg.S3Bucket,
			Key:    &fallbackKey,
		})
		if err == nil {
			rel = "index.html"
		}
	}
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer out.Body.Close()

	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
	if out.ContentType != nil && *out.ContentType != "" {
		w.Header().Set("Content-Type", *out.ContentType)
	} else if ct := mime.TypeByExtension(filepath.Ext(rel)); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, out.Body)
}
