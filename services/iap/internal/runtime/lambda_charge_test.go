package runtime

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/lambda"
)

// fakeLambdaEndpoint serves Lambda's Invoke API: every call is answered with a web-adapter response whose body is
// bodyBytes long. calls counts the invocations that reached it (an SDK retry of a refused read would count again).
func fakeLambdaEndpoint(t *testing.T, bodyBytes int, calls *atomic.Int32) *httptest.Server {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"statusCode":200,"headers":{"Content-Type":"text/plain"},"body":"` + strings.Repeat("r", bodyBytes) + `"}`))
	}))
	t.Cleanup(ts.Close)
	return ts
}

// lambdaClientFor is a real SDK client (with its default retryer) against the fake endpoint, reading through a
// ChargingHTTPClient like the IAP's.
func lambdaClientFor(ts *httptest.Server) *lambda.Client {
	return lambda.New(lambda.Options{
		Region:       "us-east-1",
		Credentials:  aws.AnonymousCredentials{},
		BaseEndpoint: aws.String(ts.URL),
		HTTPClient:   NewChargingHTTPClient(ts.Client()),
	})
}

func invokeOnce(t *testing.T, client *lambda.Client, ctx context.Context) (*httptest.ResponseRecorder, error) {
	t.Helper()
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "http://app.localhost/", nil)
	err := InvokeLambdaHTTPBodyWith(ctx, client, "arn:app_a", w, r, nil, InvokeOptions{})
	return w, err
}

// The SDK reads a response's whole payload into memory before Invoke returns. A response that goes over the budget is
// refused while it is read: the read stops, nothing more of it is buffered, and the SDK doesn't retry the call (a retry
// would run the function again).
func TestAResponseOverTheBudgetIsRefusedWhileItIsRead(t *testing.T) {
	var calls atomic.Int32
	const total = 8 << 20
	ts := fakeLambdaEndpoint(t, total, &calls)

	var read atomic.Int64
	const limit = 1 << 20
	ctx := WithResponseCharger(context.Background(), func(n int) error {
		if read.Add(int64(n)) > limit {
			return errors.New("over budget")
		}
		return nil
	})
	w, err := invokeOnce(t, lambdaClientFor(ts), ctx)
	if !errors.Is(err, ErrResponseBudget) {
		t.Fatalf("err = %v, want ErrResponseBudget", err)
	}
	if n := calls.Load(); n != 1 {
		t.Errorf("the endpoint was called %d times: the SDK retried an invocation that had run", n)
	}
	// The charger saw what was read up to the refusal, and no more: the SDK reads into a buffer that doubles, so the read
	// that goes over the limit is at most a buffer's worth, never the rest of the response.
	if got := read.Load(); got <= limit || got > 4*limit {
		t.Errorf("charged %d bytes of a %d byte response, want just over %d and nowhere near the end", got, total, limit)
	}
	if w.Body.Len() != 0 || w.Code != http.StatusOK && w.Code != 0 {
		t.Errorf("a refused response wrote to the client: %d %d bytes", w.Code, w.Body.Len())
	}
}

func TestAResponseWithinTheBudgetIsChargedForEveryByteRead(t *testing.T) {
	var calls atomic.Int32
	const bodyBytes = 300_000
	ts := fakeLambdaEndpoint(t, bodyBytes, &calls)

	var read atomic.Int64
	ctx := WithResponseCharger(context.Background(), func(n int) error { read.Add(int64(n)); return nil })
	w, err := invokeOnce(t, lambdaClientFor(ts), ctx)
	if err != nil {
		t.Fatal(err)
	}
	if w.Code != http.StatusOK || w.Body.Len() != bodyBytes {
		t.Fatalf("got %d with %d bytes", w.Code, w.Body.Len())
	}
	// The payload is the JSON envelope: a little over the body.
	if got := read.Load(); got < bodyBytes || got > bodyBytes+200 {
		t.Errorf("charged %d bytes for a %d byte payload", got, bodyBytes+len(`{"statusCode":200,"headers":{"Content-Type":"text/plain"},"body":""}`))
	}
}

func TestWithoutAChargerTheResponseIsReadAsBefore(t *testing.T) {
	var calls atomic.Int32
	ts := fakeLambdaEndpoint(t, 1000, &calls)
	w, err := invokeOnce(t, lambdaClientFor(ts), context.Background())
	if err != nil || w.Body.Len() != 1000 {
		t.Fatalf("err %v, %d bytes", err, w.Body.Len())
	}
}

// Once refused, a body stays failed (and closed): the SDK can't read on past the refusal.
func TestARefusedBodyStaysFailed(t *testing.T) {
	var closed atomic.Bool
	body := &closeSpy{Reader: strings.NewReader(strings.Repeat("x", 100)), closed: &closed}
	b := &chargedBody{rc: body, charge: func(int) error { return errors.New("no") }}
	buf := make([]byte, 10)
	if n, err := b.Read(buf); n != 0 || !errors.Is(err, ErrResponseBudget) {
		t.Fatalf("first read: %d, %v", n, err)
	}
	if !closed.Load() {
		t.Error("the refused response's connection wasn't closed")
	}
	if n, err := b.Read(buf); n != 0 || !errors.Is(err, ErrResponseBudget) {
		t.Fatalf("read after the refusal: %d, %v", n, err)
	}
}

type closeSpy struct {
	*strings.Reader
	closed *atomic.Bool
}

func (c *closeSpy) Close() error { c.closed.Store(true); return nil }
