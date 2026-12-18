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
	"sync"
	"sync/atomic"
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
	// MaxInFlightPerApp caps one app's Lambda invocations in flight (EASIER_APP_MAX_INFLIGHT): above it, 429. 0: 20;
	// < 0: no cap. Container apps are not capped. See limits.go.
	MaxInFlightPerApp int
	// MaxInFlightPerOwner caps the Lambda invocations in flight of all the apps of one owner (EASIER_OWNER_MAX_INFLIGHT):
	// above it, 429. 0: 32; < 0: no cap.
	MaxInFlightPerOwner int
	// MaxLambdaInFlight caps all apps' Lambda invocations in flight on this task (EASIER_LAMBDA_MAX_INFLIGHT): above
	// it, 503. 0: 150; < 0: no cap.
	MaxLambdaInFlight int
	// RequestBufferBytes is the pool for request bodies held in memory (EASIER_REQUEST_BUFFER_MB): a request that would
	// exceed it gets 503. 0: 192 MiB; < 0: no pool. See limits.go.
	RequestBufferBytes int64
	// RequestBufferAppPercent is the share of that pool one app may hold (EASIER_REQUEST_BUFFER_APP_PERCENT): above it,
	// 429 for that app only. 0: 40; < 0 or >= 100: no per-app share.
	RequestBufferAppPercent int
	// RequestBufferOwnerPercent is the share all the apps of one owner may hold together
	// (EASIER_REQUEST_BUFFER_OWNER_PERCENT): above it, 429 for that owner's apps only. 0: 50; < 0 or >= 100: no share.
	RequestBufferOwnerPercent int
	// ResponseBufferBytes is the pool for Lambda responses held in memory (EASIER_RESPONSE_BUFFER_MB): a response that
	// would exceed it is answered 503. 0: 256 MiB; < 0: no pool.
	ResponseBufferBytes int64
	// ResponseBufferAppPercent is the share of that pool one app may hold (EASIER_RESPONSE_BUFFER_APP_PERCENT). 0: 30;
	// < 0 or >= 100: no per-app share.
	ResponseBufferAppPercent int
	// ResponseBufferOwnerPercent is the share all the apps of one owner may hold together
	// (EASIER_RESPONSE_BUFFER_OWNER_PERCENT). 0: 50; < 0 or >= 100: no share.
	ResponseBufferOwnerPercent int
	// SyncStaleAfter is how long without contact from the control plane the IAP serves non-public apps from its
	// cached state (EASIER_SYNC_STALE_AFTER). 0: 10 minutes; < 0: never fail closed. See stale.go.
	SyncStaleAfter time.Duration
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
	// Load limits (limits.go): Lambda invocations in flight per app, per owner and in all; request bodies and Lambda
	// responses buffered in memory (two pools).
	limiter       *appLimiter
	ownerLimiter  *appLimiter
	lambdaLimiter *appLimiter
	requests      *byteBudget
	responses     *byteBudget
	// How long a buffered body may go without a byte, and take altogether (tests shorten them).
	bodyIdle, bodyTotal time.Duration
	// Whether the last staleness check found the control plane silent past the deadline (stale.go).
	stale atomic.Bool
	// The clock and logger of those lines (tests replace them), and the rate limit of the refusal lines (refuselog.go).
	now      func() time.Time
	logf     func(format string, args ...any)
	refusals refusalLog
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
		limiter:            newAppLimiter(limitOrDefault(cfg.MaxInFlightPerApp, defaultMaxInFlightPerApp)),
		ownerLimiter:       newAppLimiter(limitOrDefault(cfg.MaxInFlightPerOwner, defaultMaxInFlightPerOwner)),
		lambdaLimiter:      newAppLimiter(limitOrDefault(cfg.MaxLambdaInFlight, defaultMaxLambdaInFlight)),
		requests: newByteBudget("request", limitOrDefault(cfg.RequestBufferBytes, defaultRequestBufferBytes),
			limitOrDefault(cfg.RequestBufferAppPercent, defaultRequestAppPercent), limitOrDefault(cfg.RequestBufferOwnerPercent, defaultRequestOwnerPercent)),
		responses: newByteBudget("response", limitOrDefault(cfg.ResponseBufferBytes, defaultResponseBufferBytes),
			limitOrDefault(cfg.ResponseBufferAppPercent, defaultResponseAppPercent), limitOrDefault(cfg.ResponseBufferOwnerPercent, defaultResponseOwnerPercent)),
		bodyIdle:  bodyIdleTimeout,
		bodyTotal: bodyTotalTimeout,
		now:       time.Now,
		logf:      log.Printf,
	}
	if cfg.ControlPlaneURL != "" && cfg.ControlPlaneURL != "none" {
		srv.waker = newWaker(cfg.ControlPlaneURL, cfg.EnvID, cfg.DataPlaneToken)
	}
	return srv
}

// limitOrDefault: 0 is the default, a negative value turns the limit off (returned as 0, which means unlimited).
func limitOrDefault[T int | int64](v T, def T) T {
	switch {
	case v < 0:
		return 0
	case v == 0:
		return def
	}
	return v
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
		// Always 200 once ready, stale or not (stale.go: a failing check would only make ECS restart a healthy task).
		body := map[string]any{"ok": true, "service": "easier-iap"}
		if s.cfg.ControlPlaneURL != "" && s.cfg.ControlPlaneURL != "none" {
			body["sync"] = s.syncHealth()
		}
		_ = json.NewEncoder(w).Encode(body)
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

	// Every path an app is served is canonicalised once (pathgate.go): refused here when it hides a backslash, a NUL or
	// a dot segment behind percent-encoding (a slash too, for an app with gates), and compared with the webhook and
	// cron rules in that form.
	gated := len(route.Webhooks) > 0 || len(route.Crons) > 0
	canon, err := canonicalPath(r.URL.EscapedPath(), gated)
	if err != nil {
		w.Header().Set(undeliveredHeader, "1")
		http.Error(w, "invalid request path", http.StatusBadRequest)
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
		redirectTo(w, "/")
		return
	}

	acl, _ := s.store.ACLForApp(route.AppID)
	public := acl.Visibility == "public"
	reportURL := ""
	if public {
		reportURL = s.reportAbuseURL(route.AppID)
	}

	// The control plane has been silent past the deadline: what the IAP knows of who may see an app is out of date,
	// so only public apps (whose access doesn't depend on it) are served; webhooks and crons count as the app (stale.go).
	stale := s.syncStale()
	if !public && stale {
		staleUnavailable(w)
		return
	}

	// 1. Proxy-layer Cron Gate (RFC-002 §7)
	if cronRule, matched := matchCron(route.Crons, canon); matched {
		if !exactForm(r, cronRule.Path) {
			nearMissRefused(w)
			return
		}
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
	if wh := matchWebhook(route.Webhooks, r.Method, canon); wh.pathMatched {
		if !exactForm(r, wh.path) {
			nearMissRefused(w)
			return
		}
		switch {
		case wh.methodOK:
			whRule := wh.rule
			releaseBody, err := s.verifyWebhook(w, r, route, whRule)
			defer releaseBody()
			if err != nil {
				switch {
				case errors.Is(err, errSecretsUnavailable):
					http.Error(w, "webhook verification temporarily unavailable", http.StatusServiceUnavailable)
				case isBodyBudgetError(err):
					s.refuseBody(w, route, s.requests, err)
				case errors.Is(err, errBodyReadTimed):
					w.Header().Set(undeliveredHeader, "1")
					http.Error(w, "request body too slow", http.StatusRequestTimeout)
				default:
					http.Error(w, "webhook verification failed", http.StatusUnauthorized)
				}
				return
			}
			r.Header.Set("X-Easier-App-Id", route.AppID)
			r.Header.Set("X-Easier-Actor-Type", "webhook")
			rw := newReportHeaderWriter(w, reportURL)
			defer rw.finalize()
			s.dispatchApp(rw, r, route, activity.Webhook, true)
			return
		case isBodylessRead(r):
			// A body-less GET or HEAD the rule doesn't list is the provider's handshake (Meta, Dropbox, Strava, X's CRC
			// check verify the URL with an unsigned GET before sending signed POSTs): it carries nothing to verify and
			// can't change anything, so it is served as any other request to the app would be (an anonymous visitor of a
			// public app; the sign-in flow of a private one), never as a webhook. Method-override middleware only
			// overrides a POST, so such a request can't become one.
		default:
			// Any other method the rule doesn't list is never the app's to answer as an anonymous visitor: the path is
			// the webhook's.
			w.Header().Set(undeliveredHeader, "1")
			w.Header().Set("Allow", strings.Join(wh.allowed, ", "))
			http.Error(w, "method not allowed on this webhook", http.StatusMethodNotAllowed)
			return
		}
	}

	// A path that reads as a gated one to a framework without being it (pathgate.go) never reaches the app.
	if nearMiss(canon, gateKeys(route)) {
		reservedPathRefused(w)
		return
	}

	// Credentialed cross-site writes and WebSocket upgrades (another app of the domain, same site to a browser) are
	// refused unless the app opted out (crosssite.go).
	if !route.AllowCrossSiteRequests && s.crossSiteRefused(r) {
		w.Header().Set(undeliveredHeader, "1")
		http.Error(w, crossSiteRefusedMessage, http.StatusForbidden)
		return
	}

	var (
		userID      string
		userEmail   string
		userName    string
		userRole    string
		authedValid bool
	)

	// While stale, a public app is served as anonymous (stale.go): the IAP's idea of who was revoked, or of which role
	// someone holds, is out of date, and a session read now would hand its role to a user revoked since.
	if c, err := r.Cookie(s.cookieName()); err == nil && !(public && stale) {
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
	// Every forwarded request says what it is (a client-sent value was stripped above): webhook and cron are set by
	// their gates, a person with a session is a user, anyone else of a public app is anonymous.
	if authedValid {
		r.Header.Set("X-Easier-Actor-Type", "user")
	} else {
		r.Header.Set("X-Easier-Actor-Type", "anonymous")
	}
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
	s.normalizeForwardedHeaders(r)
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
		s.dispatchLambda(w, r, route)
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

// dispatchLambda invokes the app's Lambda with the request, bounding what that holds (limits.go): the body is read
// first, charged to the request pool as it arrives (1x), with no slot taken (a client that is slow to send holds neither
// a slot of the app's nor of the task's); then the slots are taken (the app's, the owner's, the SQLite queue's, the
// task's), the body's charge is topped up to what the invocation holds, and the app is invoked. The invocation isn't tied
// to the client: once dispatched the function runs to its end whether the client stays or not, so the slots and the
// charge stay held until it returns. Its response is charged to the response pool as it is read from Lambda.
func (s *Server) dispatchLambda(w http.ResponseWriter, r *http.Request, route state.RouteRecord) {
	// The body is held in memory (as a JSON event) for the whole invocation: counted against the pool meanwhile.
	body, held, err := s.bufferBody(w, r, route, maxLambdaBody)
	defer held.release()
	switch {
	case errors.Is(err, errBodyTooLarge):
		w.Header().Set(undeliveredHeader, "1")
		http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
		return
	case isBodyBudgetError(err):
		s.refuseBody(w, route, s.requests, err)
		return
	case errors.Is(err, errBodyReadTimed):
		w.Header().Set(undeliveredHeader, "1")
		http.Error(w, "request body too slow", http.StatusRequestTimeout)
		return
	case err != nil:
		http.Error(w, "failed reading request body", http.StatusBadRequest)
		return
	}

	// At most MaxInFlightPerApp invocations of an app at once, MaxInFlightPerOwner of an owner's apps, and
	// MaxLambdaInFlight of all of them. Cheap, immediate refusals first; the SQLite queue (which waits) before the task's
	// slot, so that requests queued for a database don't hold task slots others could use.
	owner := ownerKey(route)
	releaseApp, ok := s.limiter.acquire(route.AppID)
	if !ok {
		s.logRefusal(http.StatusTooManyRequests, causeAppCap, route.AppID, owner, s.inFlightDetail(route.AppID, owner))
		tooManyRequests(w, "too many concurrent requests to this app, retry shortly")
		return
	}
	defer releaseApp()
	releaseOwner, ok := s.ownerLimiter.acquire(owner)
	if !ok {
		s.logRefusal(http.StatusTooManyRequests, causeOwnerCap, route.AppID, owner, s.inFlightDetail(route.AppID, owner))
		tooManyRequests(w, "too many concurrent requests to this owner's apps, retry shortly")
		return
	}
	defer releaseOwner()

	if route.DBEngine == "sqlite" {
		release, err := s.runtime.AcquireSQLiteSlot(r.Context(), route.AppID)
		if err != nil {
			s.logRefusal(http.StatusServiceUnavailable, causeSQLiteQueue, route.AppID, owner, nil)
			w.Header().Set(undeliveredHeader, "1")
			w.Header().Set("Retry-After", "2")
			http.Error(w, "app busy (sqlite queue timeout)", http.StatusServiceUnavailable)
			return
		}
		defer release()
	}

	releaseTask, ok := s.lambdaLimiter.acquire("")
	if !ok {
		s.logRefusal(http.StatusServiceUnavailable, causeTaskCap, route.AppID, owner, s.inFlightDetail(route.AppID, owner))
		busyBody(w, errBodyBudget)
		return
	}
	defer releaseTask()

	// The body is about to be turned into an event (base64, JSON, the SDK's copy): charge the rest of what that holds
	// (the buffer's capacity is charged already; the encoded forms are as long as the body, not as the buffer), and
	// refuse here, before invoking, when it doesn't fit.
	if err := held.growTo(int64(cap(body)) + (lambdaBodyCost-1)*int64(len(body))); err != nil {
		s.refuseBody(w, route, s.requests, err)
		return
	}

	// The response is charged as it is read from Lambda (a ChargingHTTPClient reads the charger from the context), then
	// topped up when it has been read.
	response := s.newResponseCharge(route)
	defer response.release()
	var refused refusal
	// refuse remembers why the response was refused and, the first time, logs it with who holds the pool right now (the
	// charge is given back as the invocation unwinds, so a line written afterwards would show an empty pool).
	refuse := func(err error) {
		if refused.set(err) {
			s.logRefusal(http.StatusServiceUnavailable, poolCause(s.responses, err), route.AppID, owner, s.responses.holders)
		}
	}
	charger := func(n int) error {
		err := response.grow(int64(n) * lambdaResponseReadCost)
		if err != nil {
			refuse(err)
		}
		return err
	}
	opts := iapruntime.InvokeOptions{
		AdmitResponse: func(payloadBytes int) (func(), bool) {
			// The request isn't needed any more: its charge makes room for the response's.
			held.release()
			if err := response.growTo(int64(payloadBytes) * lambdaResponseCost); err != nil {
				refuse(err)
				return nil, false
			}
			return response.release, true
		},
		WriteTimeout: lambdaWriteTimeout,
	}

	// Once dispatched, the function runs to its end whether the client stays or not: Lambda would keep running it after
	// a cancelled call anyway, and freeing the slots (and the charge) on a disconnect would let a client that aborts in
	// a loop run any number of functions at once. So the invocation's context is the request's without its cancellation
	// (its values are kept), under a deadline of Lambda's own maximum.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), lambdaInvokeTimeout)
	defer cancel()
	ctx = iapruntime.WithResponseCharger(ctx, charger)

	err = iapruntime.InvokeLambdaHTTPBodyWith(ctx, s.cfg.LambdaClient, route.LambdaArn, w, r, body, opts)
	switch {
	case err == nil:
	case errors.Is(err, iapruntime.ErrPayloadTooLarge):
		w.Header().Set(undeliveredHeader, "1")
		http.Error(w, "request too large for this app: the body, once encoded, doesn't fit a Lambda invocation (about 4 MB of body)", http.StatusRequestEntityTooLarge)
	case errors.Is(err, iapruntime.ErrResponseBudget):
		// The app has run: not marked undelivered, no Retry-After, and a message that doesn't invite a retry (it would
		// run the app again).
		cause := refused.get() // logged when it happened
		w.Header().Set("Cache-Control", "no-store")
		if errors.Is(cause, errBodyAppShare) || errors.Is(cause, errBodyOwnerShare) {
			http.Error(w, "the app ran, but its response is more than this app (or its owner's apps together) may hold in memory right now: the response was dropped, and the request was processed (don't repeat it blindly)", http.StatusServiceUnavailable)
			return
		}
		http.Error(w, "the app ran, but its response couldn't be held in memory: the response was dropped, and the request was processed (don't repeat it blindly)", http.StatusServiceUnavailable)
	default:
		log.Printf("[iap] lambda invocation failed for %s: %v", route.AppID, err)
		http.Error(w, "upstream service unavailable", http.StatusBadGateway)
	}
}

// refusal remembers why a response was refused (the charger runs on the SDK's read, the handler reads it afterwards).
type refusal struct {
	mu  sync.Mutex
	err error
}

// set remembers err when it is the first, and reports whether it was.
func (f *refusal) set(err error) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return false
	}
	f.err = err
	return true
}

func (f *refusal) get() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.err
}

// ownerKey is what a route's owner is counted as: the owner's email, lower-cased (an app without one counts alone).
func ownerKey(route state.RouteRecord) string {
	if o := strings.ToLower(strings.TrimSpace(route.OwnerEmail)); o != "" {
		return "owner:" + o
	}
	return "app:" + route.AppID
}

// tooManyRequests answers 429 for a cap on invocations in flight: the request wasn't delivered, and may be retried.
func tooManyRequests(w http.ResponseWriter, msg string) {
	w.Header().Set(undeliveredHeader, "1")
	w.Header().Set("Retry-After", "1")
	w.Header().Set("Cache-Control", "no-store")
	http.Error(w, msg, http.StatusTooManyRequests)
}

func isBodyBudgetError(err error) bool {
	return errors.Is(err, errBodyBudget) || errors.Is(err, errBodyAppShare) || errors.Is(err, errBodyOwnerShare)
}

// refuseBody logs and answers a request that a pool turned away: 429 over the app's or owner's share, 503 over the whole.
func (s *Server) refuseBody(w http.ResponseWriter, route state.RouteRecord, pool *byteBudget, cause error) {
	status := http.StatusServiceUnavailable
	if errors.Is(cause, errBodyAppShare) || errors.Is(cause, errBodyOwnerShare) {
		status = http.StatusTooManyRequests
	}
	s.logRefusal(status, poolCause(pool, cause), route.AppID, ownerKey(route), pool.holders)
	busyBody(w, cause)
}

// inFlightDetail describes the in-flight counts a cap refusal is about, computed when its line is written.
func (s *Server) inFlightDetail(appID, owner string) func() string {
	return func() string {
		return fmt.Sprintf("in flight: app %d of %d, owner %d of %d, task %d of %d",
			s.limiter.count(appID), s.limiter.max, s.ownerLimiter.count(owner), s.ownerLimiter.max,
			s.lambdaLimiter.count(""), s.lambdaLimiter.max)
	}
}

// nearMissRefused answers a request to a gated route's own path in another spelling (pathgate.go).
func nearMissRefused(w http.ResponseWriter) {
	w.Header().Set(undeliveredHeader, "1")
	http.Error(w, "the path of this webhook or cron is case- and encoding-sensitive: use it exactly as configured", http.StatusBadRequest)
}

// reservedPathRefused answers a request to a path that reads as a gated route's (pathgate.go): one under it, or one a
// framework may take for it.
func reservedPathRefused(w http.ResponseWriter) {
	w.Header().Set(undeliveredHeader, "1")
	http.Error(w, "this path is reserved: paths under a webhook or cron path (and spellings of it) belong to that webhook or cron, so no other route of the app can use them", http.StatusBadRequest)
}

// isBodylessRead: a GET or HEAD that carries no body.
func isBodylessRead(r *http.Request) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	return r.ContentLength == 0 && (r.Body == nil || r.Body == http.NoBody)
}

// busyBody answers a request that doesn't fit the memory budget right now: 429 when it is the app's own share or its
// owner's that is used up (the other apps and owners are unaffected), 503 when the whole budget is.
func busyBody(w http.ResponseWriter, cause error) {
	w.Header().Set(undeliveredHeader, "1")
	w.Header().Set("Retry-After", "1")
	w.Header().Set("Cache-Control", "no-store")
	if errors.Is(cause, errBodyAppShare) {
		http.Error(w, "too much of this app's requests in flight, retry shortly", http.StatusTooManyRequests)
		return
	}
	if errors.Is(cause, errBodyOwnerShare) {
		http.Error(w, "too much of this owner's requests in flight, retry shortly", http.StatusTooManyRequests)
		return
	}
	http.Error(w, "server busy, retry shortly", http.StatusServiceUnavailable)
}

// webhookMatch is what the request's path and method say about the route's webhook rules.
type webhookMatch struct {
	// pathMatched: the canonical path is a rule's path (in any method).
	pathMatched bool
	// path, rule: the one rule the request is bound to, with its own spelling of the path, methods and verifier: the
	// first rule of that path that lists the request's method (methodOK), else the first rule of that path.
	path string
	rule state.WebhookRule
	// methodOK: the selected rule lists the request's method; allowed is every method the rules of the path list.
	methodOK bool
	allowed  []string
}

// matchWebhook and matchCron take the request's canonical path (canonicalPath) and compare it with the rules' paths
// in the same form: decoded, cleaned and case-folded. HEAD is a GET's.
//
// Rules whose paths fold to the same key (a deploy refuses them, but an older manifest may hold them) are never mixed:
// the request is bound to one rule, and its exact spelling, its methods and its verifier are that rule's.
func matchWebhook(rules []state.WebhookRule, method, canon string) webhookMatch {
	var m webhookMatch
	var first *state.WebhookRule
	for i := range rules {
		rule := &rules[i]
		if gateKey(rule.Path) != canon {
			continue
		}
		if first == nil {
			first = rule
		}
		for _, allowed := range rule.Methods {
			up := strings.ToUpper(allowed)
			if !containsString(m.allowed, up) {
				m.allowed = append(m.allowed, up)
			}
			if !m.methodOK && (strings.EqualFold(allowed, method) || (method == http.MethodHead && strings.EqualFold(allowed, http.MethodGet))) {
				m.methodOK, m.rule, m.path = true, *rule, rule.Path
			}
		}
	}
	if first != nil {
		m.pathMatched = true
		if !m.methodOK {
			m.rule, m.path = *first, first.Path
		}
	}
	return m
}

func containsString(list []string, v string) bool {
	for _, s := range list {
		if s == v {
			return true
		}
	}
	return false
}

func matchCron(rules []state.CronRule, canon string) (state.CronRule, bool) {
	for _, rule := range rules {
		if gateKey(rule.Path) == canon {
			return rule, true
		}
	}
	return state.CronRule{}, false
}

var errSecretsUnavailable = errors.New("secrets unavailable")

// verifyWebhook checks the rule's signature over the body. The body is buffered (at most 5 MB, counted against the
// body budget until the returned release is called, which is never nil: call it when the request is done).
func (s *Server) verifyWebhook(w http.ResponseWriter, r *http.Request, route state.RouteRecord, rule state.WebhookRule) (func(), error) {
	appID := route.AppID
	if rule.Verify == nil {
		return func() {}, fmt.Errorf("webhook verification config is required")
	}
	const maxWebhookBody = 5 << 20 // 5 MB cap (RFC-002 §7)
	body, held, err := s.bufferBody(w, r, route, maxWebhookBody)
	release := held.release
	if err != nil {
		if isBodyBudgetError(err) || errors.Is(err, errBodyReadTimed) {
			return release, err
		}
		if errors.Is(err, errBodyTooLarge) {
			return release, fmt.Errorf("body exceeds 5MB limit")
		}
		return release, fmt.Errorf("failed reading body")
	}
	r.Body = io.NopCloser(bytes.NewReader(body))
	return release, s.verifyWebhookBody(r, appID, rule, body)
}

func (s *Server) verifyWebhookBody(r *http.Request, appID string, rule state.WebhookRule, body []byte) error {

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

func (s *Server) handleCallback(w http.ResponseWriter, r *http.Request, route state.RouteRecord) {
	code := r.URL.Query().Get("code")
	// The cleaned, validated path to return to, or "/": what is redirected to is what was checked (returnto.go).
	returnTo := sanitizeReturnTo(r.URL.Query().Get("return_to"))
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
	redirectTo(w, returnTo)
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
