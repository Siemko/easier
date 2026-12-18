package runtime

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/aws/aws-sdk-go-v2/service/lambda"
)

type fakeLambda struct {
	lastReq      apigwV2Request
	lastPayload  []byte
	functionName string
}

func (f *fakeLambda) Invoke(_ context.Context, params *lambda.InvokeInput, _ ...func(*lambda.Options)) (*lambda.InvokeOutput, error) {
	f.lastPayload = params.Payload
	_ = json.Unmarshal(params.Payload, &f.lastReq)
	f.functionName = *params.FunctionName
	resp, _ := json.Marshal(apigwV2Response{
		StatusCode: http.StatusOK,
		Headers:    map[string]string{"Content-Type": "application/json"},
		Body:       `{"ok":true,"user":"` + f.lastReq.Headers["x-easier-user-email"] + `"}`,
	})
	return &lambda.InvokeOutput{Payload: resp}, nil
}

func TestInvokeLambdaHTTPTranslatesIdentityHeaders(t *testing.T) {
	fake := &fakeLambda{}
	req := httptest.NewRequest(http.MethodPost, "https://tool.easierapps.online/api/items?a=1", strings.NewReader(`{"x":1}`))
	req.Header.Set("X-Easier-User-Email", "alice@acme.com")
	rec := httptest.NewRecorder()

	if err := InvokeLambdaHTTP(context.Background(), fake, "arn:aws:lambda:eu-west-1:378529104742:function:easier-hosted-dev-app-abc", rec, req); err != nil {
		t.Fatal(err)
	}
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "alice@acme.com") {
		t.Fatalf("unexpected response: %d %q", rec.Code, rec.Body.String())
	}
	if fake.lastReq.RawPath != "/api/items" || fake.lastReq.RawQueryString != "a=1" {
		t.Fatalf("unexpected lambda event: %+v", fake.lastReq)
	}
}

// The Lambda Web Adapter (0.8.4) turns `"rawQueryString": ""` into a trailing "?": the app saw `req.url` "/?" for
// "/", so a plain node:http server comparing `req.url === "/"` answered 404. With no query, the key must be absent.
func TestInvokeLambdaHTTPOmitsAnEmptyQueryString(t *testing.T) {
	for _, target := range []string{"https://tool.easierapps.online/", "https://tool.easierapps.online/health", "https://tool.easierapps.online/?"} {
		fake := &fakeLambda{}
		req := httptest.NewRequest(http.MethodGet, target, nil)
		if err := InvokeLambdaHTTP(context.Background(), fake, "arn:aws:lambda:eu-west-1:1:function:app", httptest.NewRecorder(), req); err != nil {
			t.Fatal(err)
		}
		var event map[string]any
		if err := json.Unmarshal(fake.lastPayload, &event); err != nil {
			t.Fatal(err)
		}
		if q, ok := event["rawQueryString"]; ok {
			t.Fatalf("%s: event carries rawQueryString %q; the adapter would append \"?\" to the path", target, q)
		}
	}
}

// Routes carry the version-qualified ARN of the release's Lambda version; it must be invoked exactly as given.
func TestInvokeLambdaHTTPInvokesTheQualifiedVersionArn(t *testing.T) {
	fake := &fakeLambda{}
	arn := "arn:aws:lambda:eu-west-1:378529104742:function:easier-hosted-dev-app-abc:7"
	req := httptest.NewRequest(http.MethodGet, "https://tool.easierapps.online/", nil)
	if err := InvokeLambdaHTTP(context.Background(), fake, arn, httptest.NewRecorder(), req); err != nil {
		t.Fatal(err)
	}
	if fake.functionName != arn {
		t.Fatalf("invoked %q, want %q", fake.functionName, arn)
	}
}

// The event carries the path as the client sent it (escaped), the form the IAP's gates matched.
func TestInvokeLambdaHTTPSendsTheEscapedPath(t *testing.T) {
	fake := &fakeLambda{}
	req := httptest.NewRequest(http.MethodGet, "https://tool.easierapps.online/files/a%20b/caf%C3%A9%2525", nil)
	if err := InvokeLambdaHTTP(context.Background(), fake, "arn:aws:lambda:eu-west-1:1:function:app", httptest.NewRecorder(), req); err != nil {
		t.Fatal(err)
	}
	const want = "/files/a%20b/caf%C3%A9%2525"
	if fake.lastReq.RawPath != want || fake.lastReq.RequestContext.HTTP.Path != want {
		t.Fatalf("rawPath=%q http.path=%q, want %q", fake.lastReq.RawPath, fake.lastReq.RequestContext.HTTP.Path, want)
	}
}

func TestInvokeLambdaHTTPRefusesAnOversizedBodyInsteadOfTruncatingIt(t *testing.T) {
	fake := &fakeLambda{}
	body := strings.NewReader(strings.Repeat("x", MaxLambdaBody+1))
	req := httptest.NewRequest(http.MethodPost, "https://tool.easierapps.online/", body)
	err := InvokeLambdaHTTP(context.Background(), fake, "arn:aws:lambda:eu-west-1:1:function:app", httptest.NewRecorder(), req)
	if err != ErrBodyTooLarge {
		t.Fatalf("err = %v", err)
	}
	if fake.functionName != "" {
		t.Fatal("an oversized body was sent to Lambda")
	}
}
