package proxy

import (
	"bufio"
	"net"
	"net/http"
	"net/url"
	"strings"

	"github.com/Siemko/easier/services/iap/internal/state"
)

// reportAbuseHeader advertises the control-plane abuse report URL on responses
// served for public apps.
//
// Public apps expose abuse reporting via this HTTP response header and the
// /__easier/report redirect only—never by injecting visible HTML into app
// responses, so app markup is never modified. The report form itself lives on
// the control plane origin because an app's own JavaScript and service workers
// control its entire origin (including /__easier/*) and could intercept, spoof,
// or suppress an in-origin form.
const reportAbuseHeader = "X-Easier-Report-Abuse"

const maxReportPathLen = 512

// reportAbuseURL returns the control-plane abuse report URL for appID, or ""
// when no control plane is configured.
func (s *Server) reportAbuseURL(appID string) string {
	cp := strings.TrimRight(strings.TrimSpace(s.cfg.ControlPlaneURL), "/")
	if cp == "" || cp == "none" {
		return ""
	}
	return cp + "/report?app=" + url.QueryEscape(appID)
}

// sharePromoURL returns the control plane's link for the "Shared with Easier" line on the IAP's own pages (never
// on app responses; see reportAbuseHeader), or "" when it is off or no control plane is configured. The control plane
// logs the click and redirects to the web app (apps/control-plane/src/share-promo.ts).
func (s *Server) sharePromoURL(from string) string {
	cp := strings.TrimRight(strings.TrimSpace(s.cfg.ControlPlaneURL), "/")
	if s.cfg.NoSharePromo || cp == "" || cp == "none" {
		return ""
	}
	return cp + "/go/easier?from=" + url.QueryEscape(from)
}

// isSafeReportPath accepts an optional path query parameter for /__easier/report:
// it must start with a single '/' (not '//' or '/\'), contain no control
// characters (including '\r' and '\n'), and be at most 512 bytes.
func isSafeReportPath(p string) bool {
	return len(p) <= maxReportPathLen && isSafeReturnTo(p)
}

// handleReport redirects GET/HEAD /__easier/report to the control-plane abuse
// report form for the routed app. It runs right after host routing—before
// quarantine and ACL checks—so anyone can report a routed app regardless of
// visibility or pause state, and it never reaches the app or counts as activity.
func (s *Server) handleReport(w http.ResponseWriter, r *http.Request, route state.RouteRecord) {
	w.Header().Set("Cache-Control", "no-store")
	base := s.reportAbuseURL(route.AppID)
	if base == "" {
		http.Error(w, "abuse reporting not configured", http.StatusNotFound)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	target := base
	if p := r.URL.Query().Get("path"); isSafeReportPath(p) {
		target += "&path=" + url.QueryEscape(p)
	}
	http.Redirect(w, r, target, http.StatusFound)
}

// enforceReportAbuseHeader sets X-Easier-Report-Abuse to a single canonical
// value when reportURL is non-empty, or removes any upstream-supplied values
// otherwise.
func enforceReportAbuseHeader(h http.Header, reportURL string) {
	if reportURL != "" {
		h.Set(reportAbuseHeader, reportURL)
	} else {
		h.Del(reportAbuseHeader)
	}
}

// enforceAppResponseHeaders applies the IAP's policy to the headers of a response the app produced: the abuse report
// header, no Set-Cookie for the IAP's own cookies and no Clear-Site-Data that would clear cookies (iap_cookies.go).
func enforceAppResponseHeaders(h http.Header, reportURL string) {
	enforceReportAbuseHeader(h, reportURL)
	dropIAPSetCookies(h)
	limitClearSiteData(h)
}

// enforceUpstreamReportHeader applies the enclosing reportHeaderWriter's policy
// directly to an upstream *http.Response. ReverseProxy calls ModifyResponse even
// on 101 Switching Protocols upgrades (which hijack before WriteHeader), so
// enforcing here prevents upstreams from forging or dropping the header on
// WebSocket upgrades as well as normal responses.
func enforceUpstreamReportHeader(w http.ResponseWriter, res *http.Response) {
	reportURL := ""
	if rw, ok := w.(*reportHeaderWriter); ok {
		reportURL = rw.reportURL
	}
	enforceAppResponseHeaders(res.Header, reportURL)
}

// reportHeaderWriter wraps an http.ResponseWriter so X-Easier-Report-Abuse is
// always set to reportURL (for public apps when configured) or stripped (for
// non-public apps or when unconfigured) right before headers are committed.
// Upstream apps cannot forge, duplicate, or remove the header, nor set the
// IAP's own cookies (enforceAppResponseHeaders).
type reportHeaderWriter struct {
	http.ResponseWriter
	reportURL   string
	wroteHeader bool
}

var (
	_ http.ResponseWriter = (*reportHeaderWriter)(nil)
	_ http.Flusher        = (*reportHeaderWriter)(nil)
	_ http.Hijacker       = (*reportHeaderWriter)(nil)
	_ http.Pusher         = (*reportHeaderWriter)(nil)
)

func newReportHeaderWriter(w http.ResponseWriter, reportURL string) *reportHeaderWriter {
	return &reportHeaderWriter{
		ResponseWriter: w,
		reportURL:      reportURL,
	}
}

func (w *reportHeaderWriter) enforce() {
	enforceAppResponseHeaders(w.Header(), w.reportURL)
}

// finalize ensures X-Easier-Report-Abuse is still enforced if a handler returns
// without explicitly calling WriteHeader or Write (implicit 200 OK).
func (w *reportHeaderWriter) finalize() {
	if !w.wroteHeader {
		w.enforce()
		w.wroteHeader = true
	}
}

func (w *reportHeaderWriter) WriteHeader(code int) {
	if !w.wroteHeader {
		w.enforce()
		if code < 100 || code >= 200 || code == http.StatusSwitchingProtocols {
			w.wroteHeader = true
		}
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *reportHeaderWriter) Write(p []byte) (int, error) {
	if !w.wroteHeader {
		w.enforce()
		w.wroteHeader = true
	}
	return w.ResponseWriter.Write(p)
}

func (w *reportHeaderWriter) Flush() {
	if !w.wroteHeader {
		w.enforce()
	}
	if err := http.NewResponseController(w.ResponseWriter).Flush(); err == nil {
		w.wroteHeader = true
	}
}

func (w *reportHeaderWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, brw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil {
		w.wroteHeader = true
	}
	return conn, brw, err
}

func (w *reportHeaderWriter) Push(target string, opts *http.PushOptions) error {
	for rw := w.ResponseWriter; rw != nil; {
		if p, ok := rw.(http.Pusher); ok {
			return p.Push(target, opts)
		}
		u, ok := rw.(interface{ Unwrap() http.ResponseWriter })
		if !ok {
			break
		}
		rw = u.Unwrap()
	}
	return http.ErrNotSupported
}

func (w *reportHeaderWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}
