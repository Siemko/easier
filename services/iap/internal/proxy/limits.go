package proxy

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"

	iapruntime "github.com/Siemko/easier/services/iap/internal/runtime"
	"github.com/Siemko/easier/services/iap/internal/state"
)

// Load limits. The IAP is two small tasks (1024 MB each, GOMEMLIMIT 800 MiB) shared by every app of the environment,
// and a Lambda request is buffered whole (body, its base64 form, the JSON event, the response and its decoded form), so
// these limits keep one app from taking the others down, and the heap under GOMEMLIMIT:
//
//   - Lambda invocations in flight, counted per task: per app (default 20; EASIER_APP_MAX_INFLIGHT, 429), per owner
//     (the account that owns the app; default 32; EASIER_OWNER_MAX_INFLIGHT, 429) and in all (default 150;
//     EASIER_LAMBDA_MAX_INFLIGHT, 503). They bound how much of the account's shared Lambda concurrency one app or
//     owner can use, without reserving concurrency per function (the account limit couldn't cover hundreds of apps).
//     The task-wide cap doesn't bound memory (the pools below do): it is a ceiling on goroutines and on the concurrency
//     one task takes, set high enough (about five owners at their cap) that a few busy owners can't fill a task alone.
//     The slots are taken once the request body has been read, never while a client is still sending it, and held until
//     the invocation has returned and its response has been written: a client that disconnects doesn't free them, as
//     the function keeps running (the invocation isn't cancelled with the client);
//   - two pools of bytes held in memory, separate so that uploads can't starve responses:
//     the request pool (default 192 MiB; EASIER_REQUEST_BUFFER_MB) holds request bodies, charged 1x while they are
//     received (and 1x for a webhook's body, read to verify its signature) and topped up to 4x (lambdaBodyCost) when
//     the request is about to be invoked: refused then, before invoking, when that doesn't fit;
//     the response pool (default 256 MiB; EASIER_RESPONSE_BUFFER_MB) holds Lambda responses, charged as they are read
//     from Lambda (see runtime/lambda_charge.go) and topped up to 3x the payload (lambdaResponseCost) when it has been
//     read. A response that doesn't fit is answered 503, without Retry-After: the function has already run.
//     A request that finds its pool full is answered 503 with Retry-After;
//   - one app's share of each pool (default 40% of the request pool, 30% of the response pool;
//     EASIER_REQUEST_BUFFER_APP_PERCENT, EASIER_RESPONSE_BUFFER_APP_PERCENT) and one owner's share, all the owner's apps
//     together (default 50% of each pool; EASIER_REQUEST_BUFFER_OWNER_PERCENT, EASIER_RESPONSE_BUFFER_OWNER_PERCENT): an
//     app or an owner over its share is answered 429 (a response 503) and the others are unaffected. The owner's share
//     is what keeps one owner with several apps from filling a pool one app's share at a time (three apps at 40% would
//     take all of the request pool, four at 30% all of the response pool). 40% of 192 MiB is 76.8 MiB: five concurrent
//     3 MB uploads of one app (5 x 4 x 3 MB = 60 MB charged at invoke) fit.
//
// Every refusal by one of these caps or pools is logged (refuselog.go): the cause, the app, its owner and, for a pool,
// who holds the most of it, at most once per cause and app every 30 seconds.
//
// Bytes are charged as they arrive, by the memory actually allocated for them, never up front on the strength of a
// Content-Length header (or of the size Lambda says its response is).
//
// Memory arithmetic (per task, MiB). GOMEMLIMIT 800. Baseline (runtime, connections, the state store, the SDK): about 120,
// an allowance, not a measurement. Every byte the IAP holds for a Lambda request or response is charged to a pool, so what
// is held is bounded by the pools, not by the number of requests: 192 (requests) + 256 (responses) + 120 = 568, leaving
// ~230 (29%) for the garbage the collector hasn't collected yet and for the copies a growing buffer briefly keeps
// (the response reader's buffer doubles: a 4 MiB one is copied into an 8 MiB one). It is the response pool, not the
// in-flight cap, that bounds those buffers: it refuses a response as it is read, so at most 256 MiB of them are held
// whatever the number of invocations (150 x 8 MiB = 1200 would be above GOMEMLIMIT, which the pool never lets happen); a
// response of Lambda's 6 MiB maximum is charged 18 (3x), so 14 of them fit at once. (Measured: 64 apps returning 6 MiB
// each peaked at a 490 MiB heap.)
//
// Container apps' bodies and responses are streamed, not buffered, and a streaming response (SSE, long-poll, token
// streaming) lives as long as its viewer stays: none of the caps applies to them, and only what the IAP itself reads into
// memory on that tier (a webhook's body, to verify its signature) is charged to the request pool.
const (
	defaultMaxInFlightPerApp    = 20
	defaultMaxInFlightPerOwner  = 32
	defaultMaxLambdaInFlight    = 150
	defaultRequestBufferBytes   = 192 << 20
	defaultRequestAppPercent    = 40
	defaultRequestOwnerPercent  = 50
	defaultResponseBufferBytes  = 256 << 20
	defaultResponseAppPercent   = 30
	defaultResponseOwnerPercent = 50
	// lambdaBodyCost: what a request body of n bytes takes while it is invoked: the raw body, its base64 form (4/3), the
	// JSON event (4/3 plus headers) and the SDK's copy. The buffer the body is received into is charged 1x as it grows
	// (by capacity); when the request is about to be invoked the charge is topped up to the buffer plus
	// (lambdaBodyCost-1) x the body's length.
	lambdaBodyCost = 4
	// lambdaResponseReadCost: what each byte of a Lambda response takes while it is read: the buffer it is read into
	// grows by doubling, so it is at most twice what has been read.
	lambdaResponseReadCost = 2
	// lambdaResponseCost: what a Lambda response takes while it is written, per byte of the payload Lambda returned:
	// the payload itself, the JSON-parsed body string, and (base64) the decoded body, 3/4 of it.
	lambdaResponseCost = 3
	// lambdaFunctionTimeout is the timeout of every app's function (FUNCTION_TIMEOUT_SECONDS in
	// apps/control-plane/src/lambda-runtime.ts); Lambda ends a run at that point whatever the caller does.
	lambdaFunctionTimeout = 60 * time.Second
	// lambdaInvokeTimeout bounds an invocation that is no longer tied to its client's request: the function's timeout
	// plus a margin for the cold start, the payload transfer and the SDK's retries. A run that hasn't returned by then
	// is hung (a connection the SDK never gets an answer on): the slots it holds go back, instead of staying taken for as
	// long as Lambda's own 15 minute maximum.
	lambdaInvokeTimeout = lambdaFunctionTimeout + 2*time.Minute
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
	errBodyTooLarge = errors.New("request body too large")
	errBodyBudget   = errors.New("request body budget exhausted")
	errBodyAppShare = errors.New("the app's share of the request body budget is exhausted")
	// errBodyOwnerShare: the share of all the apps of one owner.
	errBodyOwnerShare = errors.New("the owner's share of the memory budget is exhausted")
	errBodyReadTimed  = errors.New("request body too slow")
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

// byteBudget is the global budget for bytes held in memory, with a cap on what one app may hold of it and one on what
// all the apps of one owner may.
type byteBudget struct {
	name     string // "request" or "response", for the log
	mu       sync.Mutex
	max      int64 // <= 0: unlimited
	appMax   int64 // <= 0: no per-app share
	ownerMax int64 // <= 0: no per-owner share
	used     int64
	perApp   map[string]int64
	perOwner map[string]int64
}

// shareOf is percent of max, or 0 (no share) when percent doesn't name one.
func shareOf(max int64, percent int) int64 {
	if max > 0 && percent > 0 && percent < 100 {
		return max * int64(percent) / 100
	}
	return 0
}

func newByteBudget(name string, max int64, appSharePercent, ownerSharePercent int) *byteBudget {
	return &byteBudget{
		name: name, max: max,
		appMax: shareOf(max, appSharePercent), ownerMax: shareOf(max, ownerSharePercent),
		perApp: map[string]int64{}, perOwner: map[string]int64{},
	}
}

// reserve charges n bytes to the app and its owner: errBodyAppShare when that is past the app's share,
// errBodyOwnerShare when it is past the owner's (all the owner's apps together), errBodyBudget when it is past the global
// budget, nil when it fits.
func (b *byteBudget) reserve(appID, ownerID string, n int64) error {
	if b.max <= 0 || n <= 0 {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.appMax > 0 && b.perApp[appID]+n > b.appMax {
		return errBodyAppShare
	}
	if b.ownerMax > 0 && b.perOwner[ownerID]+n > b.ownerMax {
		return errBodyOwnerShare
	}
	if b.used+n > b.max {
		return errBodyBudget
	}
	b.used += n
	b.perApp[appID] += n
	b.perOwner[ownerID] += n
	return nil
}

func (b *byteBudget) release(appID, ownerID string, n int64) {
	if b.max <= 0 || n <= 0 {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.used -= n
	if b.perApp[appID] -= n; b.perApp[appID] <= 0 {
		delete(b.perApp, appID)
	}
	if b.perOwner[ownerID] -= n; b.perOwner[ownerID] <= 0 {
		delete(b.perOwner, ownerID)
	}
}

func (b *byteBudget) inUseByOwner(ownerID string) int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.perOwner[ownerID]
}

// holders describes the pool's use and its biggest holders, for a refusal's log line (a scan of the holders: only
// called when the line is going to be written).
func (b *byteBudget) holders() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	topApp, topAppBytes := topHolder(b.perApp)
	topOwner, topOwnerBytes := topHolder(b.perOwner)
	return fmt.Sprintf("%s pool %d of %d MiB used by %d apps of %d owners; top app %s %d MiB, top owner %s %d MiB",
		b.name, b.used>>20, b.max>>20, len(b.perApp), len(b.perOwner), topApp, topAppBytes>>20, logOwner(topOwner), topOwnerBytes>>20)
}

func topHolder(m map[string]int64) (key string, n int64) {
	for k, v := range m {
		if v > n || (v == n && k < key) {
			key, n = k, v
		}
	}
	return key, n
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

// charge is one holder's charge on a pool: grow takes more, release gives all of it back (idempotent).
type charge struct {
	b       *byteBudget
	appID   string
	ownerID string
	mu      sync.Mutex
	n       int64
}

func (s *Server) newRequestCharge(route state.RouteRecord) *charge {
	return &charge{b: s.requests, appID: route.AppID, ownerID: ownerKey(route)}
}

func (s *Server) newResponseCharge(route state.RouteRecord) *charge {
	return &charge{b: s.responses, appID: route.AppID, ownerID: ownerKey(route)}
}

func (c *charge) grow(n int64) error {
	if err := c.b.reserve(c.appID, c.ownerID, n); err != nil {
		return err
	}
	c.mu.Lock()
	c.n += n
	c.mu.Unlock()
	return nil
}

// growTo takes what is missing for the charge to be total (nothing when it already is).
func (c *charge) growTo(total int64) error {
	c.mu.Lock()
	missing := total - c.n
	c.mu.Unlock()
	if missing <= 0 {
		return nil
	}
	return c.grow(missing)
}

func (c *charge) held() int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.n
}

func (c *charge) release() {
	c.mu.Lock()
	n := c.n
	c.n = 0
	c.mu.Unlock()
	c.b.release(c.appID, c.ownerID, n)
}

// bufferBody reads the request body (at most limit bytes) into memory for the route's app, charging the memory held to the
// request pool as it arrives (1x: a Lambda request is topped up to lambdaBodyCost when it is about to be invoked). The
// returned charge is always non-nil: release it when the request is done. A body over limit is
// errBodyTooLarge (refused up front when the Content-Length says so, before a byte is read), one that doesn't fit the
// budget errBodyBudget, errBodyAppShare or errBodyOwnerShare, one that stops arriving for bodyIdleTimeout or takes longer than
// bodyTotalTimeout errBodyReadTimed.
//
// Nothing is reserved for a declared Content-Length: a client that declares 6 MB and sends nothing holds nothing. The
// buffer grows by doubling as bytes arrive, and each growth charges the capacity it added, so the charge matches what
// is held (a chunked body of 6 MB holds up to twice that while it grows, and is charged for it).
//
// After an error the response carries Connection: close, so the server doesn't try to read the rest of the body, and a
// read deadline that expired stays expired.
func (s *Server) bufferBody(w http.ResponseWriter, r *http.Request, route state.RouteRecord, limit int64) (body []byte, held *charge, err error) {
	held = s.newRequestCharge(route)
	fail := func(err error) ([]byte, *charge, error) {
		w.Header().Set("Connection", "close")
		held.release()
		return nil, held, err
	}
	if r.Body == nil || r.Body == http.NoBody {
		return nil, held, nil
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
			if err := held.grow(int64(newCap - cap(buf))); err != nil {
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
			return buf, held, nil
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
