package proxy

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"html"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/Siemko/easier/services/iap/internal/activity"
	"github.com/Siemko/easier/services/iap/internal/state"
)

// undeliveredHeader marks a response the IAP generated for a request that never reached the app (it is safe to send
// again, e.g. by Run Now).
const undeliveredHeader = "X-Easier-Undelivered"

const (
	// One wake call per app per this long while it starts (the route's events tell the rest).
	wakeStartingCache = 10 * time.Second
	// At most this many wake calls per second, all apps together.
	wakeCallsPerSecond = 10
)

// WakeAnswer is the control plane's answer to a wake (docs/design/4b-ecs-efs.md §6.6).
type WakeAnswer struct {
	State      string `json:"state"` // running | starting | refused | failed
	Reason     string `json:"reason,omitempty"`
	RetryAfter int    `json:"retry_after,omitempty"`
	Message    string `json:"message,omitempty"`
}

type cachedWake struct {
	answer WakeAnswer
	until  time.Time
}

// waker asks the control plane to wake sleeping apps, at most once per app per wakeStartingCache while one starts;
// a refused or failed answer is cached until its retry_after, so requests meanwhile get the page without a call.
type waker struct {
	cpURL, envID, token string
	client              *http.Client
	now                 func() time.Time

	mu sync.Mutex
	// Answers about the app itself (starting, failed, full caps, hold, …), by app.
	cache map[string]cachedWake
	// Refusals of anonymous wakes (budgets, the anonymous share), by app and client: never served to anyone else.
	anonCache map[string]cachedWake
	second    time.Time
	callsThis int
}

func newWaker(cpURL, envID, token string) *waker {
	return &waker{
		cpURL: strings.TrimRight(cpURL, "/"), envID: envID, token: token,
		client: &http.Client{Timeout: 5 * time.Second}, now: time.Now,
		cache: map[string]cachedWake{}, anonCache: map[string]cachedWake{},
	}
}

var errWakeThrottled = fmt.Errorf("too many wake calls")

// Wake returns the (possibly cached) answer for appID; an error when the control plane couldn't be asked.
func (w *waker) Wake(ctx context.Context, appID, trigger, class string, anonymous bool, client string) (WakeAnswer, error) {
	w.mu.Lock()
	now := w.now()
	anonKey := appID + "|" + client
	if c, ok := w.cache[appID]; ok && now.Before(c.until) {
		w.mu.Unlock()
		return c.answer, nil
	}
	if c, ok := w.anonCache[anonKey]; ok && anonymous && now.Before(c.until) {
		w.mu.Unlock()
		return c.answer, nil
	}
	if now.Truncate(time.Second) != w.second {
		w.second, w.callsThis = now.Truncate(time.Second), 0
	}
	if w.callsThis >= wakeCallsPerSecond {
		w.mu.Unlock()
		return WakeAnswer{}, errWakeThrottled
	}
	w.callsThis++
	w.mu.Unlock()

	body, _ := json.Marshal(map[string]any{"trigger": trigger, "class": class, "anonymous": anonymous, "client": client})
	url := fmt.Sprintf("%s/v1/dataplane/environments/%s/apps/%s/wake", w.cpURL, w.envID, appID)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return WakeAnswer{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	if w.token != "" {
		req.Header.Set("Authorization", "Bearer "+w.token)
	}
	res, err := w.client.Do(req)
	if err != nil {
		return WakeAnswer{}, err
	}
	defer res.Body.Close()
	var answer WakeAnswer
	if err := json.NewDecoder(res.Body).Decode(&answer); err != nil || answer.State == "" {
		return WakeAnswer{}, fmt.Errorf("control plane answered %d without a wake answer", res.StatusCode)
	}
	var until time.Time
	switch answer.State {
	case "starting":
		until = now.Add(wakeStartingCache)
	case "refused", "failed":
		until = now.Add(time.Duration(max(answer.RetryAfter, 1)) * time.Second)
	}
	if !until.IsZero() {
		w.mu.Lock()
		switch {
		case answer.State == "refused" && isAnonymousRefusal(answer.Reason):
			if anonymous {
				w.anonCache[anonKey] = cachedWake{answer: answer, until: until}
			}
		default:
			w.cache[appID] = cachedWake{answer: answer, until: until}
		}
		w.mu.Unlock()
	}
	return answer, nil
}

// isAnonymousRefusal: refusals that only concern anonymous visitors (their budgets, their share of the slots).
func isAnonymousRefusal(reason string) bool {
	return reason == "anonymous_limit" || reason == "anonymous_share"
}

// clientKey is an anonymous visitor's address for the wake budgets: the rightmost X-Forwarded-For entry (the one the
// ALB appended; earlier ones are the client's to choose), else the connection's; IPv6 addresses grouped by /64.
func clientKey(r *http.Request) string {
	addr := ""
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		parts := strings.Split(xff, ",")
		addr = strings.TrimSpace(parts[len(parts)-1])
	}
	if addr == "" {
		addr = r.RemoteAddr
		if host, _, err := net.SplitHostPort(addr); err == nil {
			addr = host
		}
	}
	ip := net.ParseIP(addr)
	if ip == nil {
		return "unknown"
	}
	if v4 := ip.To4(); v4 != nil {
		return v4.String()
	}
	return (&net.IPNet{IP: ip.Mask(net.CIDRMask(64, 128)), Mask: net.CIDRMask(64, 128)}).String()
}

func isUpgrade(r *http.Request) bool {
	return r.Header.Get("Upgrade") != "" && strings.Contains(strings.ToLower(r.Header.Get("Connection")), "upgrade")
}

// wantsHTML: a browser (any method) gets a page; everything else a JSON answer.
func wantsHTML(r *http.Request) bool {
	return strings.Contains(r.Header.Get("Accept"), "text/html") && !isUpgrade(r)
}

func wakeTrigger(class activity.Class) string {
	switch class {
	case activity.Cron:
		return "cron"
	case activity.Webhook:
		return "webhook"
	}
	return "request"
}

func undeliveredJSON(w http.ResponseWriter, status, retryAfter int, body map[string]any) {
	h := w.Header()
	h.Set(undeliveredHeader, "1")
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", "no-store")
	if retryAfter > 0 {
		h.Set("Retry-After", fmt.Sprint(retryAfter))
	}
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// serveAsleep answers a request for a sleeping (or waking) app: it asks for a wake, and never holds the request.
// Browsers get the Starting page; webhooks, WebSockets and API calls a 503 with Retry-After.
func (s *Server) serveAsleep(w http.ResponseWriter, r *http.Request, route state.RouteRecord, class activity.Class, authenticated bool) {
	answer, err := s.wakeApp(r.Context(), route, wakeTrigger(class), class, authenticated, r)
	browser := wantsHTML(r)
	switch {
	case err != nil:
		if browser {
			containerPage(w, http.StatusServiceUnavailable, 30, route.Slug+" is temporarily unavailable",
				"This app is asleep, and Easier can't start it right now. This page tries again on its own.")
			return
		}
		undeliveredJSON(w, http.StatusServiceUnavailable, 30, map[string]any{"error": "temporarily_unavailable"})
	case answer.State == "failed":
		if browser {
			failedWakePage(w, route, answer)
			return
		}
		undeliveredJSON(w, http.StatusServiceUnavailable, answer.RetryAfter, map[string]any{"error": "app_failed"})
	case answer.State == "refused":
		if browser {
			renderPage(w, http.StatusServiceUnavailable, 0, max(answer.RetryAfter, 60), route.Slug+" can't start right now",
				answer.Message+". Try again in a few minutes.")
			return
		}
		undeliveredJSON(w, http.StatusServiceUnavailable, max(answer.RetryAfter, 60),
			map[string]any{"error": "app_unavailable", "reason": answer.Reason})
	case isUpgrade(r):
		undeliveredJSON(w, http.StatusServiceUnavailable, 10, map[string]any{"error": "app_starting"})
	case class == activity.Webhook:
		undeliveredJSON(w, http.StatusServiceUnavailable, 30, map[string]any{"error": "app_starting"})
	case browser:
		startingPage(w, route, s.sharePromoURL("starting"))
	default:
		undeliveredJSON(w, http.StatusServiceUnavailable, 15, map[string]any{"error": "app_starting"})
	}
}

func (s *Server) wakeApp(ctx context.Context, route state.RouteRecord, trigger string, class activity.Class, authenticated bool, r *http.Request) (WakeAnswer, error) {
	if s.waker == nil {
		return WakeAnswer{}, fmt.Errorf("no control plane")
	}
	client := ""
	if !authenticated {
		client = clientKey(r)
	}
	return s.waker.Wake(ctx, route.AppID, trigger, string(class), !authenticated, client)
}

// containerStatus answers the Starting page's polls (/__easier/status): the app's state, asking for a wake while it
// sleeps. Not activity; never reaches the app.
func (s *Server) containerStatus(w http.ResponseWriter, r *http.Request, route state.RouteRecord, authenticated bool) {
	st := route.ContainerState
	body := map[string]any{"state": st}
	if st == "asleep" || st == "waking" {
		// Polled by the Starting page: a browser.
		answer, err := s.wakeApp(r.Context(), route, "status", activity.Browser, authenticated, r)
		switch {
		case err != nil:
			body["state"] = "unavailable"
		case answer.State == "running":
			body["state"] = "starting" // the route turns running in a moment
		default:
			body["state"] = answer.State
			if answer.RetryAfter > 0 {
				body["retry_after"] = answer.RetryAfter
			}
		}
	}
	undeliveredJSON(w, http.StatusOK, 0, body)
}

// startingPage: shown at once (the request isn't held); it polls /__easier/status every 3 s and loads the app (with a
// GET: a form isn't sent again) once it runs, or the page explaining why it can't. promoURL: the "Shared with Easier"
// line's link (people wait here a while), or "" for none.
func startingPage(w http.ResponseWriter, route state.RouteRecord, promoURL string) {
	h := w.Header()
	h.Set(undeliveredHeader, "1")
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("Retry-After", "15")
	w.WriteHeader(http.StatusServiceUnavailable)
	title := html.EscapeString("Starting " + route.Slug + "…")
	promo := ""
	if promoURL != "" {
		promo = `<p style="margin-top:3rem;font-size:0.8rem"><a href="` + html.EscapeString(promoURL) +
			`" target="_blank" rel="noopener noreferrer" style="color:#6b7280;text-decoration:none">` +
			`Shared with <strong>Easier</strong> · Deploy and share your own app →</a></p>`
	}
	_, _ = fmt.Fprintf(w, `<!doctype html><html><head><meta charset="utf-8"><title>%s</title></head>`+
		`<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">`+
		`<h1>%s</h1><p id="msg">This app was asleep. It usually takes about two minutes to start; this page loads it `+
		`once it runs.</p>%s<script>
const started = Date.now();
async function poll() {
  try {
    const res = await fetch("/__easier/status", { cache: "no-store", credentials: "same-origin" });
    const s = await res.json();
    if (s.state === "running" || s.state === "failed" || s.state === "refused") { location.href = location.href; return; }
  } catch (e) {}
  if (Date.now() - started > 240000) {
    document.getElementById("msg").textContent = "This is taking longer than usual. The page keeps trying.";
  }
  setTimeout(poll, 3000);
}
setTimeout(poll, 3000);
</script></body></html>`, title, title, promo)
}

// failedWakePage: the app failed to wake; wakes are refused until Retry-After. It doesn't poll or refresh by itself.
func failedWakePage(w http.ResponseWriter, route state.RouteRecord, answer WakeAnswer) {
	renderPage(w, http.StatusServiceUnavailable, 0, max(answer.RetryAfter, 1), route.Slug+" is unavailable",
		"This app couldn't start. Its owner can see why in the Easier dashboard. Try again in a few minutes.")
}
