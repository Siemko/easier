// Package proxy is the sidecar in front of a container app: it accepts only requests the IAP addressed to this app's
// current task definition (X-Easier-Target: <app_id>.<serving_token>) and forwards them to the app on loopback.
package proxy

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"time"
)

const (
	// TargetHeader carries "<app_id>.<serving_token>"; it is removed before forwarding.
	TargetHeader = "X-Easier-Target"
	// MarkerHeader is set only on rejections made before forwarding (the app never saw the request), which tells the
	// IAP a retry is safe. It is stripped from app responses so an app can't forge it.
	MarkerHeader = "X-Easier-Sidecar"
	MarkerValue  = "mismatch"
	// HealthPath answers the container health check, from loopback only.
	HealthPath = "/__easier/proxy-health"
)

// Config of the sidecar.
type Config struct {
	AppID string
	Token string
	// Upstream is the app's host:port.
	Upstream    string
	DialTimeout time.Duration
	// ResponseHeaderTimeout bounds the wait for the app's response headers (then 504); a response that has started,
	// including WebSocket and SSE streams, has no idle timeout.
	ResponseHeaderTimeout time.Duration
}

// ConfigFromEnv reads EASIER_APP_ID, EASIER_SERVING_TOKEN and EASIER_PROXY_UPSTREAM (default 127.0.0.1:8080).
func ConfigFromEnv() (Config, error) {
	cfg := Config{
		AppID:                 os.Getenv("EASIER_APP_ID"),
		Token:                 os.Getenv("EASIER_SERVING_TOKEN"),
		Upstream:              os.Getenv("EASIER_PROXY_UPSTREAM"),
		DialTimeout:           2 * time.Second,
		ResponseHeaderTimeout: 5 * time.Minute,
	}
	if cfg.Upstream == "" {
		cfg.Upstream = "127.0.0.1:8080"
	}
	if cfg.AppID == "" || cfg.Token == "" || strings.Contains(cfg.Token, ".") {
		return Config{}, errors.New("EASIER_APP_ID and EASIER_SERVING_TOKEN (without dots) are required")
	}
	return cfg, nil
}

// appTransport sends GET, HEAD and OPTIONS over reused connections and every other method over a fresh one: Go's
// transport re-sends a request it already wrote when a reused connection closes and it considers the request
// replayable, which includes any method with an empty body or an Idempotency-Key / X-Idempotency-Key header. A fresh
// connection is never "reused", so a mutation reaches the app at most once.
type appTransport struct {
	reuse *http.Transport
	fresh *http.Transport
}

func newAppTransport(cfg Config) *appTransport {
	transport := func(keepAlive bool) *http.Transport {
		return &http.Transport{
			DialContext:           (&net.Dialer{Timeout: cfg.DialTimeout, KeepAlive: 30 * time.Second}).DialContext,
			ResponseHeaderTimeout: cfg.ResponseHeaderTimeout,
			DisableKeepAlives:     !keepAlive,
			MaxIdleConnsPerHost:   64,
			IdleConnTimeout:       60 * time.Second,
			DisableCompression:    true,
		}
	}
	return &appTransport{reuse: transport(true), fresh: transport(false)}
}

func (t *appTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	switch req.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return t.reuse.RoundTrip(req)
	}
	return t.fresh.RoundTrip(req)
}

// Handler returns the sidecar's request handler.
func Handler(cfg Config) http.Handler {
	upstream := &url.URL{Scheme: "http", Host: cfg.Upstream}
	rp := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(upstream)
			pr.Out.Host = pr.In.Host
			// Rewrite drops X-Forwarded-*; the app sees what the IAP set, as on Lambda.
			for _, h := range []string{"X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"} {
				if v, ok := pr.In.Header[h]; ok {
					pr.Out.Header[h] = v
				}
			}
			pr.Out.Header.Del(TargetHeader)
		},
		Transport: newAppTransport(cfg),
		// Flush every write: SSE and other streamed responses reach the client as they are produced.
		FlushInterval: -1,
		ModifyResponse: func(res *http.Response) error {
			res.Header.Del(MarkerHeader)
			return nil
		},
		// After forwarding the request may have reached the app: never the marker here.
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if errors.Is(err, context.Canceled) {
				return
			}
			status := http.StatusBadGateway
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				status = http.StatusGatewayTimeout
			}
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, http.StatusText(status), status)
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == HealthPath && isLoopback(r.RemoteAddr) {
			w.Header().Set("Cache-Control", "no-store")
			_, _ = fmt.Fprintln(w, "ok")
			return
		}
		target := r.Header.Get(TargetHeader)
		dot := strings.LastIndexByte(target, '.')
		app, token, ok := target[:max(dot, 0)], target[dot+1:], dot >= 0
		switch {
		case !ok || app == "" || token == "" || len(r.Header.Values(TargetHeader)) != 1 ||
			subtle.ConstantTimeCompare([]byte(app), []byte(cfg.AppID)) != 1:
			reject(w, http.StatusMisdirectedRequest, "this task doesn't serve the requested app")
		case subtle.ConstantTimeCompare([]byte(token), []byte(cfg.Token)) != 1:
			w.Header().Set("Retry-After", "1")
			reject(w, http.StatusServiceUnavailable, "updating")
		default:
			rp.ServeHTTP(w, r)
		}
	})
}

func reject(w http.ResponseWriter, status int, msg string) {
	w.Header().Set(MarkerHeader, MarkerValue)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Connection", "close")
	http.Error(w, msg, status)
}

func isLoopback(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// NewServer returns the sidecar's HTTP server. Only header reads are bounded: there is no read, write or idle limit on
// a request in progress, so long-lived streams stay open.
func NewServer(addr string, cfg Config) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           Handler(cfg),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}
}
