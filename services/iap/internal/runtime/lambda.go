package runtime

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"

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

// InvokeLambdaHTTP translates an authenticated HTTP request into an API Gateway HTTP API v2.0
// event (native wire format for AWS Lambda Web Adapter), invokes the dedicated per-app
// Firecracker microVM directly, and writes the HTTP response back to w.
func InvokeLambdaHTTP(ctx context.Context, client LambdaInvoker, lambdaArn string, w http.ResponseWriter, r *http.Request) error {
	const maxBody = 6 << 20 // 6 MB AWS Lambda synchronous payload cap
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, maxBody))
	if err != nil {
		return err
	}

	headers := make(map[string]string, len(r.Header))
	for k, vals := range r.Header {
		if len(vals) > 0 {
			headers[strings.ToLower(k)] = strings.Join(vals, ",")
		}
	}
	headers["host"] = r.Host

	reqPayload := apigwV2Request{
		Version:         "2.0",
		RouteKey:        "$default",
		RawPath:         r.URL.Path,
		RawQueryString:  r.URL.RawQuery,
		Headers:         headers,
		Body:            base64.StdEncoding.EncodeToString(rawBody),
		IsBase64Encoded: len(rawBody) > 0,
		RequestContext: apigwV2Context{
			HTTP: apigwV2HTTP{
				Method:   r.Method,
				Path:     r.URL.Path,
				Protocol: r.Proto,
				SourceIP: r.RemoteAddr,
			},
		},
	}

	payloadBytes, err := json.Marshal(reqPayload)
	if err != nil {
		return err
	}

	out, err := client.Invoke(ctx, &lambda.InvokeInput{
		FunctionName: &lambdaArn,
		Payload:      payloadBytes,
	})
	if err != nil {
		return fmt.Errorf("lambda invoke failed: %w", err)
	}
	if out.FunctionError != nil && *out.FunctionError != "" {
		return fmt.Errorf("lambda execution error (%s)", *out.FunctionError)
	}

	var resp apigwV2Response
	if err := json.Unmarshal(out.Payload, &resp); err != nil {
		return fmt.Errorf("invalid lambda web adapter response: %w", err)
	}
	if resp.StatusCode == 0 {
		resp.StatusCode = http.StatusOK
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

	var outBody []byte
	if resp.IsBase64Encoded {
		outBody, err = base64.StdEncoding.DecodeString(resp.Body)
		if err != nil {
			return err
		}
	} else {
		outBody = []byte(resp.Body)
	}

	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(outBody)
	return nil
}
