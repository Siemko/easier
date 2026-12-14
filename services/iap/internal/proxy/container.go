package proxy

import (
	"context"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"path"
	"sync"
	"time"

	"github.com/Siemko/easier/services/iap/internal/activity"
	"github.com/Siemko/easier/services/iap/internal/state"
)

const (
	// containerTargetHeader tells the app's proxy sidecar which app and task definition revision the request is for.
	containerTargetHeader = "X-Easier-Target"
	// containerMarkerHeader is set by the sidecar only on rejections made before forwarding (wrong app, stale token):
	// the app never saw the request, so retrying it is safe.
	containerMarkerHeader = "X-Easier-Sidecar"
	containerDialTimeout  = 2 * time.Second
)

var errSidecarMismatch = errors.New("the task doesn't serve this app revision (yet)")

// containerPool holds one app's connections to its sidecar. Requests that may be replayed (GET, HEAD, OPTIONS) reuse
// connections; every other method gets a fresh connection each time (keep-alives disabled): Go's transport only
// re-sends a request it already wrote when the connection was reused, and it considers any request carrying an
// Idempotency-Key or X-Idempotency-Key header replayable, whatever its method.
type containerPool struct {
	host  string
	reuse *http.Transport
	fresh *http.Transport
}

func newContainerTransport(dial func(ctx context.Context, network, addr string) (net.Conn, error), keepAlive bool) *http.Transport {
	return &http.Transport{
		Proxy:               nil,
		DialContext:         dial,
		DisableKeepAlives:   !keepAlive,
		DisableCompression:  true,
		MaxIdleConnsPerHost: 32,
		// Shorter than the sidecar's idle timeout, so the IAP closes idle connections first.
		IdleConnTimeout: 60 * time.Second,
	}
}

type containerPools struct {
	mu    sync.Mutex
	pools map[string]*containerPool
	dial  func(ctx context.Context, network, addr string) (net.Conn, error)
}

func newContainerPools() *containerPools {
	return &containerPools{
		pools: map[string]*containerPool{},
		dial:  (&net.Dialer{Timeout: containerDialTimeout, KeepAlive: 30 * time.Second}).DialContext,
	}
}

// get returns the app's pool for host, replacing one built for an older host.
func (p *containerPools) get(appID, host string) *containerPool {
	p.mu.Lock()
	defer p.mu.Unlock()
	pool := p.pools[appID]
	if pool != nil && pool.host == host {
		return pool
	}
	if pool != nil {
		pool.reuse.CloseIdleConnections()
	}
	pool = &containerPool{
		host:  host,
		reuse: newContainerTransport(p.dial, true),
		fresh: newContainerTransport(p.dial, false),
	}
	p.pools[appID] = pool
	return pool
}

func (p *containerPools) closeIdle() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, pool := range p.pools {
		pool.reuse.CloseIdleConnections()
	}
}

func replayable(method string) bool {
	return method == http.MethodGet || method == http.MethodHead || method == http.MethodOptions
}

func isDialError(err error) bool {
	var op *net.OpError
	return errors.As(err, &op) && op.Op == "dial"
}

// RoundTrip sends the request; a replayable one without a body is sent exactly once more, after evicting idle
// connections (so the host is resolved again), when the sidecar rejected it before forwarding or the dial failed.
func (pool *containerPool) RoundTrip(req *http.Request) (*http.Response, error) {
	if !replayable(req.Method) {
		return pool.fresh.RoundTrip(req)
	}
	res, err := pool.reuse.RoundTrip(req)
	mismatch := err == nil && res.Header.Get(containerMarkerHeader) != ""
	if !mismatch && !(err != nil && isDialError(err)) {
		return res, err
	}
	if req.Body != nil && req.Body != http.NoBody {
		return res, err
	}
	if mismatch {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
		_ = res.Body.Close()
	}
	pool.reuse.CloseIdleConnections()
	return pool.reuse.RoundTrip(req)
}

// dispatchContainer serves a container app (a SQLite app on ECS) through its proxy sidecar, or the page matching
// what the app is doing. A sleeping app is asked to wake (serveAsleep); no request is held. Every response the IAP
// makes itself, for a request the app never saw, carries X-Easier-Undelivered: 1.
func (s *Server) dispatchContainer(w http.ResponseWriter, r *http.Request, route state.RouteRecord, class activity.Class, authenticated bool) {
	if path.Clean("/"+r.URL.Path) == "/__easier/status" {
		s.containerStatus(w, r, route, authenticated)
		return
	}
	switch route.ContainerState {
	case "asleep", "waking":
		s.serveAsleep(w, r, route, class, authenticated)
		return
	case "updating":
		containerPage(w, http.StatusServiceUnavailable, 30, "Updating "+route.Slug,
			"A new version of this app is starting. This page refreshes on its own.")
		return
	case "restarting":
		restartingPage(w, route)
		return
	case "failed":
		containerPage(w, http.StatusServiceUnavailable, 0, route.Slug+" is unavailable",
			"This app couldn't start. Its owner can see why in the Easier dashboard.")
		return
	}
	if route.ContainerHost == "" || route.ServingToken == "" {
		containerPage(w, http.StatusServiceUnavailable, 30, "Updating "+route.Slug,
			"This app is starting. This page refreshes on its own.")
		return
	}
	if r.Method == http.MethodTrace {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	pool := s.containers.get(route.AppID, route.ContainerHost)
	upstream := &url.URL{Scheme: "http", Host: route.ContainerHost}
	target := route.AppID + "." + route.ServingToken
	rp := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(upstream)
			pr.Out.Host = pr.In.Host
			// Rewrite drops X-Forwarded-*; the app sees what reached the IAP, as on Lambda.
			for _, h := range []string{"X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"} {
				if v, ok := pr.In.Header[h]; ok {
					pr.Out.Header[h] = v
				}
			}
			pr.Out.Header.Set(containerTargetHeader, target)
		},
		Transport:     pool,
		FlushInterval: -1,
		ModifyResponse: func(res *http.Response) error {
			// Only the IAP says a request wasn't delivered: an app setting it could make Run Now send its POST again.
			res.Header.Del(undeliveredHeader)
			enforceUpstreamReportHeader(w, res)
			// A pre-forward rejection still there after the retry (or of a request that can't be retried).
			if res.Header.Get(containerMarkerHeader) != "" {
				return errSidecarMismatch
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			switch {
			case errors.Is(err, context.Canceled):
			case errors.Is(err, errSidecarMismatch):
				w.Header().Set(undeliveredHeader, "1")
				w.Header().Set("Retry-After", "1")
				w.Header().Set("Cache-Control", "no-store")
				http.Error(w, "app is updating, try again", http.StatusServiceUnavailable)
			case isDialError(err):
				// Typically ECS replacing a crashed task; the control plane sets the real state on its next pass.
				s.noteEarlyDialFailure(route, err)
				restartingPage(w, route)
			default:
				// The request may have reached the app: never replayed.
				log.Printf("[iap] container request to %s failed: %v", route.AppID, err)
				w.Header().Set("Cache-Control", "no-store")
				http.Error(w, "upstream service unavailable", http.StatusBadGateway)
			}
		},
	}
	rp.ServeHTTP(w, r)
}

// earlyDialWindow: a dial failing this soon after the route became running points at the control plane marking the app
// running before the IAP could reach its task (e.g. Cloud Map's DNS not answering the new task yet).
const earlyDialWindow = 120 * time.Second

// earlyDials remembers, by app, the RunningSince of the last early dial failure logged: one line per running
// transition.
type earlyDials struct {
	mu     sync.Mutex
	logged map[string]time.Time
}

// noteEarlyDialFailure logs, once per app and route transition to running, a dial that failed (after the retry)
// within earlyDialWindow of the route becoming running.
func (s *Server) noteEarlyDialFailure(route state.RouteRecord, err error) {
	if route.RunningSince.IsZero() {
		return
	}
	after := s.now().Sub(route.RunningSince)
	if after < 0 || after > earlyDialWindow {
		return
	}
	s.earlyDials.mu.Lock()
	if s.earlyDials.logged == nil {
		s.earlyDials.logged = map[string]time.Time{}
	}
	// Not after the transition already logged, nor an older one (a slow request still holding an earlier route).
	if !route.RunningSince.After(s.earlyDials.logged[route.AppID]) {
		s.earlyDials.mu.Unlock()
		return
	}
	s.earlyDials.logged[route.AppID] = route.RunningSince
	s.earlyDials.mu.Unlock()
	s.logf("[iap] container dial to %s (%s) failed %d s after the route became running; served the restarting page: %v",
		route.AppID, route.ContainerHost, int(after.Round(time.Second)/time.Second), err)
}

func restartingPage(w http.ResponseWriter, route state.RouteRecord) {
	containerPage(w, http.StatusServiceUnavailable, 5, route.Slug+" is restarting",
		"The app is starting again. This page refreshes on its own.")
}

// containerPage is a page the IAP serves instead of the app (the app never saw the request), refreshing itself
// every refreshSeconds (0: never).
func containerPage(w http.ResponseWriter, status, refreshSeconds int, title, message string) {
	renderPage(w, status, refreshSeconds, refreshSeconds, title, message)
}

func renderPage(w http.ResponseWriter, status, refreshSeconds, retryAfter int, title, message string) {
	h := w.Header()
	h.Set(undeliveredHeader, "1")
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	if retryAfter > 0 {
		h.Set("Retry-After", fmt.Sprint(retryAfter))
	}
	refresh := ""
	if refreshSeconds > 0 {
		refresh = fmt.Sprintf(`<meta http-equiv="refresh" content="%d">`, refreshSeconds)
	}
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, `<!doctype html><html><head><meta charset="utf-8">%s<title>%s</title></head>`+
		`<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">`+
		`<h1>%s</h1><p>%s</p></body></html>`,
		refresh, html.EscapeString(title), html.EscapeString(title), html.EscapeString(message))
}
