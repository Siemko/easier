package sync

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/Siemko/easier/services/iap/internal/state"
)

const (
	initialBackoff = 500 * time.Millisecond
	maxBackoff     = 5 * time.Second
)

// Options describe this IAP to the control plane.
type Options struct {
	// TaskARN is this IAP's ECS task ARN ("" outside ECS). Sent with every stream request: the control plane registers
	// the IAP as a member (whose activity reports count for sleep decisions) before it sends any route.
	TaskARN string
	// OnConnected runs each time the control plane accepted the stream (so it registered the IAP).
	OnConnected func()
	// Reconnect ends the current stream, so the next connection registers the IAP again.
	Reconnect <-chan struct{}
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
func streamOnce(ctx context.Context, controlPlaneURL, envID, bearerToken string, store *state.Store, opts Options) (connected bool, err error) {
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
		return false, err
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
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)

	var eventName string
	var dataLines []string

	flush := func() {
		if eventName == "" || len(dataLines) == 0 {
			eventName = ""
			dataLines = nil
			return
		}
		raw := json.RawMessage(strings.Join(dataLines, "\n"))
		if err := store.ApplyEvent(eventName, raw); err != nil {
			log.Printf("[iap-sse] failed to apply event %q: %v", eventName, err)
		}
		eventName = ""
		dataLines = nil
	}

	for scanner.Scan() {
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
	return true, scanner.Err()
}
