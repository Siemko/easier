package runtime

import (
	"context"
	"io"
	"net/http"
	"sync"
)

// Charging a Lambda response while it is read.
//
// The AWS SDK reads an Invoke response's whole payload into memory (a buffer that doubles as it fills: about 8 MiB for
// a 6 MiB response) before Invoke returns, so a budget consulted only afterwards (InvokeOptions.AdmitResponse) can't
// stop that read: with enough invocations in flight, the buffers alone are more than the process may hold. So the
// Lambda client is given an HTTP client (ChargingHTTPClient) that wraps each response's body in a reader that tells the
// request's ResponseCharger how many bytes it has just read, and fails the read when the charger refuses. The charger
// travels in the context of the Invoke call (WithResponseCharger), which carries the app and the budget it is charged to.

// ResponseCharger is told how many bytes of a Lambda response have just been read; an error refuses them (the read
// fails with ErrResponseBudget).
type ResponseCharger func(n int) error

type responseChargerKey struct{}

// WithResponseCharger returns ctx carrying c: the body of the response to a Lambda call made with it is charged to c.
func WithResponseCharger(ctx context.Context, c ResponseCharger) context.Context {
	return context.WithValue(ctx, responseChargerKey{}, c)
}

func responseChargerFrom(ctx context.Context) ResponseCharger {
	c, _ := ctx.Value(responseChargerKey{}).(ResponseCharger)
	return c
}

// HTTPDoer is what the AWS SDK calls (its lambda.HTTPClient).
type HTTPDoer interface {
	Do(*http.Request) (*http.Response, error)
}

// ChargingHTTPClient wraps an HTTP client so the bodies of responses to requests whose context carries a
// ResponseCharger are charged as they are read. Requests without one pass untouched.
type ChargingHTTPClient struct {
	Inner HTTPDoer
}

// NewChargingHTTPClient wraps inner (nil: http.DefaultClient).
func NewChargingHTTPClient(inner HTTPDoer) *ChargingHTTPClient {
	if inner == nil {
		inner = http.DefaultClient
	}
	return &ChargingHTTPClient{Inner: inner}
}

func (c *ChargingHTTPClient) Do(req *http.Request) (*http.Response, error) {
	resp, err := c.Inner.Do(req)
	if err != nil || resp == nil || resp.Body == nil || resp.Body == http.NoBody {
		return resp, err
	}
	if charge := responseChargerFrom(req.Context()); charge != nil {
		resp.Body = &chargedBody{rc: resp.Body, charge: charge}
	}
	return resp, nil
}

// chargedBody charges what is read from rc; once refused it stays failed (and closes rc, which stops Lambda's response
// from being read any further).
type chargedBody struct {
	rc     io.ReadCloser
	charge ResponseCharger

	mu     sync.Mutex
	failed bool
}

func (b *chargedBody) Read(p []byte) (int, error) {
	b.mu.Lock()
	failed := b.failed
	b.mu.Unlock()
	if failed {
		return 0, ErrResponseBudget
	}
	n, err := b.rc.Read(p)
	if n > 0 {
		if cerr := b.charge(n); cerr != nil {
			b.mu.Lock()
			b.failed = true
			b.mu.Unlock()
			_ = b.rc.Close()
			// What was read isn't returned: the SDK must not keep a buffer the budget refused.
			return 0, ErrResponseBudget
		}
	}
	return n, err
}

func (b *chargedBody) Close() error { return b.rc.Close() }
