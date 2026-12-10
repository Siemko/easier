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

func RunLoop(ctx context.Context, controlPlaneURL, envID, bearerToken string, store *state.Store) {
	backoff := 500 * time.Millisecond
	for {
		if ctx.Err() != nil {
			return
		}
		err := streamOnce(ctx, controlPlaneURL, envID, bearerToken, store)
		if err != nil && ctx.Err() == nil {
			log.Printf("[iap-sse] stream disconnected (%v), reconnecting in %v", err, backoff)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
			if backoff < 5*time.Second {
				backoff *= 2
			}
		}
	}
}

func streamOnce(ctx context.Context, controlPlaneURL, envID, bearerToken string, store *state.Store) error {
	endpoint := fmt.Sprintf("%s/v1/dataplane/environments/%s/stream", strings.TrimRight(controlPlaneURL, "/"), envID)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "text/event-stream")
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("unexpected status %d", resp.StatusCode)
	}
	log.Printf("[iap-sse] connected to %s", endpoint)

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
	return scanner.Err()
}
