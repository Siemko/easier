package proxy

import (
	"errors"
	"io"
	"net/http"
	"sync"
	"time"

	iapruntime "github.com/Siemko/easier/services/iap/internal/runtime"
)

// Load limits. The IAP is two small tasks (1024 MB each, GOMEMLIMIT 800 MiB) shared by every app of the environment,
// and a Lambda request is buffered whole (body, its base64 form, the JSON event, the response and its decoded form), so
// three limits keep one app from taking the others down:
//
//   - a per-app cap on Lambda invocations in flight (default 20 per task; EASIER_APP_MAX_INFLIGHT): above it a request
//     is answered 429 with Retry-After. It bounds how much of the account's shared Lambda concurrency one app can use,
//     without reserving concurrency per function (the account limit couldn't cover hundreds of apps). A slot is taken
//     once the request body has been read, never while a client is still sending it, and is held until the response
//     has been written. A global cap on Lambda invocations in flight (default 150 per task; EASIER_LAMBDA_MAX_INFLIGHT)
//     answers 503 above it;
//   - a global budget for bytes held in memory (default 128 MB; EASIER_BODY_BUFFER_MB): request bodies and Lambda
//     responses. Bytes are charged as they arrive, by the memory actually allocated for them, never up front on the
//     strength of a Content-Length header. A request that would take the budget past its limit is answered 503 with
//     Retry-After;
//   - one app's share of that budget (default 25%; EASIER_BODY_BUFFER_APP_PERCENT): an app over its share is answered
//     429 and the others are unaffected.
//
// Container apps' bodies and responses are streamed, not buffered, and a streaming response (SSE, long-poll, token
// streaming) lives as long as its viewer stays: neither the per-app nor the global cap applies to them, and only what
// the IAP itself reads into memory on that tier (a webhook's body, to verify its signature) is charged to the budget.
const (
	defaultMaxInFlightPerApp = 20
	defaultMaxLambdaInFlight = 150
	defaultBodyBudgetBytes   = 128 << 20
	defaultAppSharePercent   = 25
	// lambdaBodyCost: the raw body, its base64 form (4/3), the JSON event (4/3 plus headers) and the SDK's copy.
	lambdaBodyCost = 4
	// lambdaResponseCost: what a Lambda response takes while it is written, per byte of the payload Lambda returned:
	// the payload itself, the JSON-parsed body string, and (base64) the decoded body, 3/4 of it.
	lambdaResponseCost = 3
	// bodyIdleTimeout bounds how long a buffered body may go without a byte arriving, bodyTotalTimeout how long it may
	// take altogether: a client dripping bytes would otherwise hold its share of the budget indefinitely, as
	// http.Server has no read timeout. The total cap is generous (a 6 MB body over a slow mobile uplink).
	bodyIdleTimeout  = 30 * time.Second
	bodyTotalTimeout = 5 * time.Minute
	// lambdaWriteTimeout bounds how long a buffered Lambda response may take to be written to the client.
	lambdaWriteTimeout = 60 * time.Second
	// bodyInitialCap is the first allocation for a body (so a connection that sends nothing holds next to nothing); it
	// doubles from there, up to what the body can still be.
	bodyInitialCap = 4 << 10
)

var (
	errBodyTooLarge  = errors.New("request body too large")
	errBodyBudget    = errors.New("request body budget exhausted")
	errBodyAppShare  = errors.New("the app's share of the request body budget is exhausted")
	errBodyReadTimed = errors.New("request body too slow")
)

// appLimiter counts requests in flight per key (an app's id, or one key for the whole task).
type appLimiter struct {
	mu       sync.Mutex
	max      int // <= 0: unlimited
	inflight map[string]int
}

func newAppLimiter(max int) *appLimiter {
	return &appLimiter{max: max, inflight: map[string]int{}}
}

// acquire takes one of the key's slots; release (idempotent) gives it back.
func (l *appLimiter) acquire(appID string) (release func(), ok bool) {
	if l.max <= 0 {
		return func() {}, true
	}
	l.mu.Lock()
	if l.inflight[appID] >= l.max {
		l.mu.Unlock()
		return nil, false
	}
	l.inflight[appID]++
	l.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			l.mu.Lock()
			if l.inflight[appID]--; l.inflight[appID] <= 0 {
				delete(l.inflight, appID)
			}
			l.mu.Unlock()
		})
	}, true
}

func (l *appLimiter) count(appID string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.inflight[appID]
}

// byteBudget is the global budget for bytes held in memory, with a cap on what one app may hold of it.
type byteBudget struct {
	mu     sync.Mutex
	max    int64 // <= 0: unlimited
	appMax int64 // <= 0: no per-app share
	used   int64
	perApp map[string]int64
}

func newByteBudget(max int64, appSharePercent int) *byteBudget {
	b := &byteBudget{max: max, perApp: map[string]int64{}}
	if max > 0 && appSharePercent > 0 && appSharePercent < 100 {
		b.appMax = max * int64(appSharePercent) / 100
	}
	return b
}

// reserve charges n bytes to the app: errBodyAppShare when that is past the app's share, errBodyBudget when it is
// past the global budget, nil when it fits.
func (b *byteBudget) reserve(appID string, n int64) error {
	if b.max <= 0 || n <= 0 {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.appMax > 0 && b.perApp[appID]+n > b.appMax {
		return errBodyAppShare
	}
	if b.used+n > b.max {
		return errBodyBudget
	}
	b.used += n
	b.perApp[appID] += n
	return nil
}

func (b *byteBudget) release(appID string, n int64) {
	if b.max <= 0 || n <= 0 {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.used -= n
	if b.perApp[appID] -= n; b.perApp[appID] <= 0 {
		delete(b.perApp, appID)
	}
}

func (b *byteBudget) inUse() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.used
}

func (b *byteBudget) inUseBy(appID string) int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.perApp[appID]
}

// charge is one holder's charge on the budget: grow takes more, release gives all of it back (idempotent).
type charge struct {
	b     *byteBudget
	appID string
	mu    sync.Mutex
	n     int64
}

func (s *Server) newCharge(appID string) *charge { return &charge{b: s.bodies, appID: appID} }

func (c *charge) grow(n int64) error {
	if err := c.b.reserve(c.appID, n); err != nil {
		return err
	}
	c.mu.Lock()
	c.n += n
	c.mu.Unlock()
	return nil
}

func (c *charge) release() {
	c.mu.Lock()
	n := c.n
	c.n = 0
	c.mu.Unlock()
	c.b.release(c.appID, n)
}

// bufferBody reads the request body (at most limit bytes) into memory for appID, charging cost times the memory held
// to the budget as it arrives: release gives the charge back and is always non-nil. A body over limit is
// errBodyTooLarge (refused up front when the Content-Length says so, before a byte is read), one that doesn't fit the
// budget errBodyBudget or errBodyAppShare, one that stops arriving for bodyIdleTimeout or takes longer than
// bodyTotalTimeout errBodyReadTimed.
//
// Nothing is reserved for a declared Content-Length: a client that declares 6 MB and sends nothing holds nothing. The
// buffer grows by doubling as bytes arrive, and each growth charges the capacity it added, so the charge matches what
// is held (a chunked body of 6 MB holds up to twice that while it grows, and is charged for it).
//
// After an error the response carries Connection: close, so the server doesn't try to read the rest of the body, and a
// read deadline that expired stays expired.
func (s *Server) bufferBody(w http.ResponseWriter, r *http.Request, appID string, limit, cost int64) (body []byte, release func(), err error) {
	held := s.newCharge(appID)
	release = held.release
	fail := func(err error) ([]byte, func(), error) {
		w.Header().Set("Connection", "close")
		held.release()
		return nil, release, err
	}
	if r.Body == nil || r.Body == http.NoBody {
		return nil, release, nil
	}
	if r.ContentLength > limit {
		return fail(errBodyTooLarge)
	}

	idle, total := s.bodyIdle, s.bodyTotal
	rc := http.NewResponseController(w)
	started := time.Now()
	totalDeadline := started.Add(total)
	var armed time.Time
	deadlinesWork := true
	arm := func() {
		if !deadlinesWork {
			return
		}
		now := time.Now()
		// Re-arming is a syscall: not more often than a quarter of the idle window.
		if !armed.IsZero() && now.Sub(armed) < idle/4 {
			return
		}
		d := now.Add(idle)
		if d.After(totalDeadline) {
			d = totalDeadline
		}
		if rc.SetReadDeadline(d) != nil {
			deadlinesWork = false // not every ResponseWriter supports deadlines (best effort)
			return
		}
		armed = now
	}
	arm()

	// The most the body can still turn out to be: its declared length (the slack lets the final Read see EOF without
	// another growth), or the limit.
	most := limit + 512
	if r.ContentLength > 0 {
		most = min(most, r.ContentLength+512)
	}
	var buf []byte
	for {
		if len(buf) == cap(buf) {
			newCap := min(max(2*cap(buf), bodyInitialCap), int(most))
			if newCap <= cap(buf) {
				// Longer than declared or than the limit (net/http prevents the first): too large.
				return fail(errBodyTooLarge)
			}
			if err := held.grow(int64(newCap-cap(buf)) * cost); err != nil {
				return fail(err)
			}
			grown := make([]byte, len(buf), newCap)
			copy(grown, buf)
			buf = grown
		}
		n, readErr := r.Body.Read(buf[len(buf):cap(buf)])
		buf = buf[:len(buf)+n]
		if int64(len(buf)) > limit {
			return fail(errBodyTooLarge)
		}
		if readErr == io.EOF {
			if deadlinesWork {
				// Done: the connection goes back to being the server's (a deadline left behind would cut the
				// background read that watches for the client going away while the app answers).
				_ = rc.SetReadDeadline(time.Time{})
			}
			return buf, release, nil
		}
		if readErr != nil {
			if isTimeout(readErr) {
				return fail(errBodyReadTimed)
			}
			return fail(readErr)
		}
		if n > 0 {
			arm()
		}
	}
}

func isTimeout(err error) bool {
	var t interface{ Timeout() bool }
	return errors.As(err, &t) && t.Timeout()
}

// maxLambdaBody is the largest body the IAP forwards to a Lambda: what fits Lambda's synchronous payload limit once
// base64-encoded in the event (runtime.MaxLambdaBody).
const maxLambdaBody = iapruntime.MaxLambdaBody
