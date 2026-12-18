package sync

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync/atomic"
	"time"

	"github.com/Siemko/easier/services/iap/internal/state"
)

const (
	initialBackoff = 500 * time.Millisecond
	maxBackoff     = 5 * time.Second
	// DefaultIdleTimeout: the control plane sends a ": keepalive" comment every 15 s (apps/control-plane/src/sse.ts,
	// KEEPALIVE_MS), so a stream that has delivered nothing for three of those intervals is dead (a half-open TCP
	// connection, a load balancer that dropped it silently): the client closes it and reconnects. Without a read
	// deadline such a stream would block forever and the IAP would serve its last state indefinitely.
	DefaultIdleTimeout = 45 * time.Second
)

// maxLineBytes is the longest line the stream may carry: a snapshot is one `data:` line holding every route, ACL and
// revoked user of the environment (a few KB per app). A var so that tests can shrink it.
var maxLineBytes = 32 << 20

// Options describe this IAP to the control plane.
type Options struct {
	// TaskARN is this IAP's ECS task ARN ("" outside ECS). Sent with every stream request: the control plane registers
	// the IAP as a member (whose activity reports count for sleep decisions) before it sends any route.
	TaskARN string
	// OnConnected runs each time the control plane accepted the stream (so it registered the IAP).
	OnConnected func()
	// Reconnect ends the current stream, so the next connection registers the IAP again.
	Reconnect <-chan struct{}
	// IdleTimeout is how long a stream may deliver nothing (no event, no keepalive) before it is closed and
	// reopened (0: DefaultIdleTimeout).
	IdleTimeout time.Duration
}

func RunLoop(ctx context.Context, controlPlaneURL, envID, bearerToken string, store *state.Store, opts Options) {
	connect := func(ctx context.Context) (bool, error) {
		conn, cancel := context.WithCancel(ctx)
		defer cancel()
		if opts.Reconnect != nil {
			go func() {
				select {
				case <-opts.Reconnect:
					log.Printf("[iap-sse] reconnecting to register again")
					cancel()
				case <-conn.Done():
				}
			}()
		}
		return streamOnce(conn, controlPlaneURL, envID, bearerToken, store, opts)
	}
	runLoop(ctx, connect, sleepCtx)
}

// runLoop reconnects with exponential backoff, resetting the backoff whenever
// the previous attempt managed to establish a stream.
func runLoop(ctx context.Context, connect func(context.Context) (bool, error), wait func(context.Context, time.Duration) bool) {
	backoff := initialBackoff
	for ctx.Err() == nil {
		connected, err := connect(ctx)
		if connected {
			backoff = initialBackoff
		}
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			log.Printf("[iap-sse] stream disconnected (%v), reconnecting in %v", err, backoff)
		}
		if !wait(ctx, backoff) {
			return
		}
		backoff = min(backoff*2, maxBackoff)
	}
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// statusError explains a refused stream: the data-plane token's problems are the operator's to fix.
func statusError(code int) error {
	switch code {
	case http.StatusUnauthorized:
		return fmt.Errorf("unexpected status %d: the control plane refused EASIER_DATAPLANE_TOKEN (unknown or revoked)", code)
	case http.StatusForbidden:
		return fmt.Errorf("unexpected status %d: refused for this environment (EASIER_DATAPLANE_TOKEN belongs to another, or the task isn't this environment's IAP)", code)
	default:
		return fmt.Errorf("unexpected status %d", code)
	}
}

// streamOnce consumes one SSE connection. connected reports whether the
// control plane accepted the stream (HTTP 200), regardless of how it ended.
func streamOnce(parent context.Context, controlPlaneURL, envID, bearerToken string, store *state.Store, opts Options) (connected bool, err error) {
	idle := opts.IdleTimeout
	if idle <= 0 {
		idle = DefaultIdleTimeout
	}
	// The watchdog covers the whole attempt, connecting included: it cancels the request when nothing has arrived for
	// `idle` (every line read re-arms it).
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	var idled atomic.Bool
	watchdog := time.AfterFunc(idle, func() {
		idled.Store(true)
		cancel()
	})
	defer watchdog.Stop()
	idleErr := func(err error) error {
		if idled.Load() && parent.Err() == nil {
			return fmt.Errorf("no data (not even a keepalive) from the control plane for %v", idle)
		}
		return err
	}

	endpoint := fmt.Sprintf("%s/v1/dataplane/environments/%s/stream", strings.TrimRight(controlPlaneURL, "/"), envID)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return false, err
	}
	req.Header.Set("Accept", "text/event-stream")
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	if opts.TaskARN != "" {
		req.Header.Set("X-Easier-Iap-Task", opts.TaskARN)
	}

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return false, idleErr(err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return false, statusError(resp.StatusCode)
	}
	log.Printf("[iap-sse] connected to %s", endpoint)
	if opts.OnConnected != nil {
		opts.OnConnected()
	}

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, min(64*1024, maxLineBytes)), maxLineBytes)

	var eventName string
	var dataLines []string
	// Whether this stream has delivered a snapshot that was applied. Contact (what the proxy's staleness deadline
	// counts, store.Touch) is recorded only from then on: a stream that connects and keepalives but never gets a
	// snapshot applied (a snapshot over the line limit, one that doesn't parse) must not keep the IAP looking fresh
	// while it serves old state.
	snapshotApplied := false

	flush := func() {
		name, lines := eventName, dataLines
		eventName, dataLines = "", nil
		if name == "" || len(lines) == 0 {
			return
		}
		raw := json.RawMessage(strings.Join(lines, "\n"))
		if err := store.ApplyEvent(name, raw); err != nil {
			log.Printf("[iap-sse] failed to apply event %q: %v", name, err)
			return
		}
		if name == "snapshot" {
			snapshotApplied = true // ApplySnapshot recorded the contact
		} else if snapshotApplied {
			store.Touch()
		}
	}

	for scanner.Scan() {
		// Anything the stream delivers re-arms the watchdog (it only says the connection is alive). It counts as
		// contact with the control plane, for the staleness deadline, once this stream's snapshot was applied.
		watchdog.Reset(idle)
		if snapshotApplied {
			store.Touch()
		}
		line := scanner.Text()
		if line == "" {
			flush()
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		if strings.HasPrefix(line, "event:") {
			eventName = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		} else if strings.HasPrefix(line, "data:") {
			dataLines = append(dataLines, strings.TrimSpace(strings.TrimPrefix(line, "data:")))
		}
	}
	flush()
	if err := scanner.Err(); err != nil {
		if errors.Is(err, bufio.ErrTooLong) {
			log.Printf("[iap-sse] a line from the control plane is longer than %d MiB: the snapshot of this environment is too big for the IAP, "+
				"so it was not applied and this stream is not counted as contact (the IAP goes stale after its deadline); "+
				"raise maxLineBytes or shrink the snapshot", maxLineBytes>>20)
		}
		return true, idleErr(err)
	}
	return true, idleErr(nil)
}
