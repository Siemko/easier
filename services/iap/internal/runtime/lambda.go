package runtime

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/lambda"
)

// LambdaInvoker abstracts *lambda.Client for clean unit testing.
type LambdaInvoker interface {
	Invoke(ctx context.Context, params *lambda.InvokeInput, optFns ...func(*lambda.Options)) (*lambda.InvokeOutput, error)
}

// apigwV2Request is an API Gateway HTTP API v2.0 event. RawQueryString is omitempty because the Lambda Web Adapter
// (0.8.4) turns an empty one into a trailing "?": the app would see `req.url` "/?" for "/".
type apigwV2Request struct {
	Version         string            `json:"version"`
	RouteKey        string            `json:"routeKey"`
	RawPath         string            `json:"rawPath"`
	RawQueryString  string            `json:"rawQueryString,omitempty"`
	Headers         map[string]string `json:"headers"`
	Body            string            `json:"body,omitempty"`
	IsBase64Encoded bool              `json:"isBase64Encoded"`
	RequestContext  apigwV2Context    `json:"requestContext"`
}

type apigwV2Context struct {
	HTTP apigwV2HTTP `json:"http"`
}

type apigwV2HTTP struct {
	Method   string `json:"method"`
	Path     string `json:"path"`
	Protocol string `json:"protocol"`
	SourceIP string `json:"sourceIp"`
}

type apigwV2Response struct {
	StatusCode      int               `json:"statusCode"`
	Headers         map[string]string `json:"headers"`
	Cookies         []string          `json:"cookies"`
	Body            string            `json:"body"`
	IsBase64Encoded bool              `json:"isBase64Encoded"`
}

// MaxInvokePayload is Lambda's limit on the payload of a synchronous invocation (6 MB), the JSON event as serialized.
const MaxInvokePayload = 6 << 20

// MaxLambdaBody is the largest request body forwarded to a Lambda. It travels base64-encoded inside the event, which
// inflates it by 4/3 (4 MiB becomes about 5.6 MB), so that with the request's headers and the rest of the event it
// fits MaxInvokePayload; a body this size whose event doesn't fit anyway is refused by the exact check before invoking.
const MaxLambdaBody = 4 << 20

// ErrBodyTooLarge: the request body is over MaxLambdaBody.
var ErrBodyTooLarge = errors.New("request body too large")

// ErrPayloadTooLarge: the invocation event (the body base64-encoded, plus headers) is over MaxInvokePayload.
var ErrPayloadTooLarge = errors.New("request too large for a Lambda invocation")

// ErrResponseBudget: the response Lambda returned doesn't fit the IAP's memory budget right now, whether it was refused
// while it was read (ChargingHTTPClient) or once read (InvokeOptions.AdmitResponse). The app has already run: the
// request was delivered, and must not be retried because of this.
var ErrResponseBudget = errors.New("lambda response doesn't fit the response budget")

// InvokeOptions are how the caller bounds what an invocation holds. The zero value bounds nothing.
type InvokeOptions struct {
	// AdmitResponse is called when Lambda has answered, with the size of the payload it returned, before that payload
	// is parsed. ok = false refuses the response (ErrResponseBudget); otherwise release is called when the response
	// has been written or abandoned. nil: always admitted. (The payload has been read by then; to bound that read too,
	// the client is a ChargingHTTPClient and the context carries a ResponseCharger.)
	AdmitResponse func(payloadBytes int) (release func(), ok bool)
	// WriteTimeout is how long writing the (buffered) response to the client may take; a client that reads slower
	// has the connection cut instead of holding the response in memory. 0: no deadline.
	WriteTimeout time.Duration
}

// InvokeLambdaHTTP reads the request body (refusing one over MaxLambdaBody with ErrBodyTooLarge instead of silently
// truncating it) and invokes the app; see InvokeLambdaHTTPBody.
func InvokeLambdaHTTP(ctx context.Context, client LambdaInvoker, lambdaArn string, w http.ResponseWriter, r *http.Request) error {
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, MaxLambdaBody+1))
	if err != nil {
		return err
	}
	if len(rawBody) > MaxLambdaBody {
		return ErrBodyTooLarge
	}
	return InvokeLambdaHTTPBody(ctx, client, lambdaArn, w, r, rawBody)
}

// InvokeLambdaHTTPBody is InvokeLambdaHTTPBodyWith without bounds.
func InvokeLambdaHTTPBody(ctx context.Context, client LambdaInvoker, lambdaArn string, w http.ResponseWriter, r *http.Request, rawBody []byte) error {
	return InvokeLambdaHTTPBodyWith(ctx, client, lambdaArn, w, r, rawBody, InvokeOptions{})
}

// InvokeLambdaHTTPBodyWith translates an authenticated HTTP request (whose body the caller already read, as rawBody)
// into an API Gateway HTTP API v2.0 event (native wire format for AWS Lambda Web Adapter), invokes the dedicated
// per-app Firecracker microVM directly, and writes the HTTP response back to w.
//
// The event's path is the request's escaped path, exactly as the client sent it: the app sees the same spelling the
// IAP's webhook and cron gates matched (a decoded path would let `%65` or `%2F` read differently on the two sides).
//
// An event over MaxInvokePayload is refused with ErrPayloadTooLarge before invoking (Lambda would refuse it anyway,
// after the IAP built and sent it).
func InvokeLambdaHTTPBodyWith(ctx context.Context, client LambdaInvoker, lambdaArn string, w http.ResponseWriter, r *http.Request, rawBody []byte, opts InvokeOptions) error {
	if base64.StdEncoding.EncodedLen(len(rawBody)) > MaxInvokePayload {
		return ErrPayloadTooLarge
	}
	headers := make(map[string]string, len(r.Header))
	for k, vals := range r.Header {
		if len(vals) > 0 {
			headers[strings.ToLower(k)] = strings.Join(vals, ",")
		}
	}
	headers["host"] = r.Host
	escapedPath := r.URL.EscapedPath()

	reqPayload := apigwV2Request{
		Version:         "2.0",
		RouteKey:        "$default",
		RawPath:         escapedPath,
		RawQueryString:  r.URL.RawQuery,
		Headers:         headers,
		Body:            base64.StdEncoding.EncodeToString(rawBody),
		IsBase64Encoded: len(rawBody) > 0,
		RequestContext: apigwV2Context{
			HTTP: apigwV2HTTP{
				Method:   r.Method,
				Path:     escapedPath,
				Protocol: r.Proto,
				SourceIP: r.RemoteAddr,
			},
		},
	}

	payloadBytes, err := json.Marshal(reqPayload)
	if err != nil {
		return err
	}
	if len(payloadBytes) > MaxInvokePayload {
		return ErrPayloadTooLarge
	}

	out, err := client.Invoke(ctx, &lambda.InvokeInput{
		FunctionName: &lambdaArn,
		Payload:      payloadBytes,
	})
	if err != nil {
		// The response was refused while it was read (ChargingHTTPClient): the function ran.
		if errors.Is(err, ErrResponseBudget) {
			return ErrResponseBudget
		}
		return fmt.Errorf("lambda invoke failed: %w", err)
	}
	if out.FunctionError != nil && *out.FunctionError != "" {
		return fmt.Errorf("lambda execution error (%s)", *out.FunctionError)
	}

	// From here the response is held in memory (the payload, its parsed body, the decoded body): admitted by the
	// caller's budget, and given back when it is written or abandoned.
	if opts.AdmitResponse != nil {
		release, ok := opts.AdmitResponse(len(out.Payload))
		if !ok {
			return ErrResponseBudget
		}
		defer release()
	}

	var resp apigwV2Response
	if err := json.Unmarshal(out.Payload, &resp); err != nil {
		return fmt.Errorf("invalid lambda web adapter response: %w", err)
	}
	out.Payload = nil
	if resp.StatusCode == 0 {
		resp.StatusCode = http.StatusOK
	}

	var outBody []byte
	if resp.IsBase64Encoded {
		outBody, err = base64.StdEncoding.DecodeString(resp.Body)
		if err != nil {
			return err
		}
		resp.Body = ""
	}

	for k, v := range resp.Headers {
		w.Header().Set(k, v)
	}
	for _, c := range resp.Cookies {
		w.Header().Add("Set-Cookie", c)
	}
	// Only the IAP says a request wasn't delivered (proxy.undeliveredHeader); never an app.
	w.Header().Del("X-Easier-Undelivered")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")

	if opts.WriteTimeout > 0 {
		// A reader that stalls has the write fail at the deadline instead of holding the response forever. The
		// deadline is the connection's, so it is cleared once written: the next request on it may be a stream.
		rc := http.NewResponseController(w)
		if rc.SetWriteDeadline(time.Now().Add(opts.WriteTimeout)) == nil {
			defer func() { _ = rc.SetWriteDeadline(time.Time{}) }()
		}
	}
	w.WriteHeader(resp.StatusCode)
	if resp.IsBase64Encoded {
		_, _ = w.Write(outBody)
	} else {
		_, _ = io.WriteString(w, resp.Body)
	}
	return nil
}
