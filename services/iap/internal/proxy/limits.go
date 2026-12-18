package proxy

import (
	"errors"
	"io"
	"net/http"
	"slices"
	"sync"
	"time"

	iapruntime "github.com/Siemko/easier/services/iap/internal/runtime"
)

// Load limits. The IAP is one small task (512 MB) shared by every app of the environment, and a Lambda request is
// buffered whole (body, its base64 form, the JSON event), so two limits keep one app from taking the others down:
//
//   - a per-app cap on requests in flight (default 20; EASIER_APP_MAX_INFLIGHT): above it a request is answered 429
//     with Retry-After, before anything is read. It also bounds how much of the account's shared Lambda concurrency
//     one app can use, without reserving concurrency per function (the account limit couldn't cover hundreds of apps);
//   - a global budget for request bodies held in memory (default 128 MB; EASIER_BODY_BUFFER_MB): a request whose body
//     would take it past the budget is answered 503 with Retry-After. A Lambda body is charged lambdaBodyCost times
//     its size, the memory it takes while the event is built; a webhook body (read to verify its signature) its size.
//
// Container apps' bodies are streamed, not buffered, so only the per-app cap applies to them. WebSocket upgrades are
// exempt from the cap (a socket lives as long as its page is open); static files too (streamed from S3, cheap).
const (
	defaultMaxInFlightPerApp = 20
	defaultBodyBudgetBytes   = 128 << 20
	// lambdaBodyCost: the raw body, its base64 form (4/3), the JSON event (4/3 plus headers) and the SDK's copy.
	lambdaBodyCost = 4
	// bodyReadTimeout bounds how long a buffered body may take to arrive: a client dripping bytes would otherwise hold
	// its share of the budget (and its slot) indefinitely, as http.Server has no read timeout.
	bodyReadTimeout = 30 * time.Second
)

var (
	errBodyTooLarge  = errors.New("request body too large")
	errBodyBudget    = errors.New("request body budget exhausted")
	errBodyReadTimed = errors.New("request body too slow")
)

// appLimiter counts requests in flight per app.
type appLimiter struct {
	mu       sync.Mutex
	max      int // <= 0: unlimited
	inflight map[string]int
}

func newAppLimiter(max int) *appLimiter {
	return &appLimiter{max: max, inflight: map[string]int{}}
}

// acquire takes one of the app's slots; release (idempotent) gives it back.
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

// byteBudget is the global budget for request bodies held in memory.
type byteBudget struct {
	mu   sync.Mutex
	max  int64 // <= 0: unlimited
	used int64
}

func (b *byteBudget) reserve(n int64) bool {
	if b.max <= 0 {
		return true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.used+n > b.max {
		return false
	}
	b.used += n
	return true
}

func (b *byteBudget) release(n int64) {
	if b.max <= 0 || n <= 0 {
		return
	}
	b.mu.Lock()
	b.used -= n
	b.mu.Unlock()
}

func (b *byteBudget) inUse() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.used
}

// bufferBody reads the request body (at most limit bytes) into memory, charging cost times its size to the budget
// while it is held: release gives the charge back and is always non-nil. A body over limit is errBodyTooLarge, one
// that doesn't fit the budget errBodyBudget (refused up front when the Content-Length says so, before reading a
// byte), one that doesn't arrive within bodyReadTimeout errBodyReadTimed.
func (s *Server) bufferBody(w http.ResponseWriter, r *http.Request, limit, cost int64) (body []byte, release func(), err error) {
	var charged int64
	release = func() {
		s.bodies.release(charged)
		charged = 0
	}
	if r.Body == nil || r.Body == http.NoBody {
		return nil, release, nil
	}
	if r.ContentLength > limit {
		return nil, release, errBodyTooLarge
	}
	reserve := func(n int64) bool {
		if !s.bodies.reserve(n * cost) {
			return false
		}
		charged += n * cost
		return true
	}
	if r.ContentLength > 0 {
		if !reserve(r.ContentLength) {
			return nil, release, errBodyBudget
		}
	}
	// A slow sender is cut off (best effort: not every ResponseWriter supports deadlines).
	rc := http.NewResponseController(w)
	if rc.SetReadDeadline(time.Now().Add(bodyReadTimeout)) == nil {
		defer func() { _ = rc.SetReadDeadline(time.Time{}) }()
	}

	const chunk = 32 << 10
	var buf []byte
	if r.ContentLength > 0 {
		// Already charged; the slack lets the final Read see EOF without growing the buffer.
		buf = make([]byte, 0, r.ContentLength+512)
	}
	for {
		if len(buf) == cap(buf) {
			// Unknown length (or more than declared, which net/http prevents): charge as the body arrives.
			if !reserve(chunk) {
				return nil, release, errBodyBudget
			}
			buf = slices.Grow(buf, chunk)
		}
		n, readErr := r.Body.Read(buf[len(buf):cap(buf)])
		buf = buf[:len(buf)+n]
		if int64(len(buf)) > limit {
			return nil, release, errBodyTooLarge
		}
		if readErr == io.EOF {
			return buf, release, nil
		}
		if readErr != nil {
			if isTimeout(readErr) {
				return nil, release, errBodyReadTimed
			}
			return nil, release, readErr
		}
	}
}

func isTimeout(err error) bool {
	var t interface{ Timeout() bool }
	return errors.As(err, &t) && t.Timeout()
}

// maxLambdaBody is the largest body the IAP forwards to a Lambda (its synchronous payload cap).
const maxLambdaBody = iapruntime.MaxLambdaBody
