package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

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

// The event carries the body base64-encoded: a body that cannot fit Lambda's 6 MB synchronous payload once encoded is
// refused before anything is sent, and so is an event that the headers push over it.
func TestInvokeLambdaRefusesAnEventOverThePayloadLimitBeforeInvoking(t *testing.T) {
	fake := &fakeLambda{}
	req := httptest.NewRequest(http.MethodPost, "https://tool.easierapps.online/", nil)
	// 5 MiB raw is ~7 MB encoded.
	err := InvokeLambdaHTTPBody(context.Background(), fake, "arn:x", httptest.NewRecorder(), req, make([]byte, 5<<20))
	if !errors.Is(err, ErrPayloadTooLarge) {
		t.Fatalf("5 MiB: err = %v, want ErrPayloadTooLarge", err)
	}
	// The largest accepted body fits.
	if err := InvokeLambdaHTTPBody(context.Background(), fake, "arn:x", httptest.NewRecorder(), req, make([]byte, MaxLambdaBody)); err != nil {
		t.Fatalf("MaxLambdaBody: %v", err)
	}
	if len(fake.lastPayload) > MaxInvokePayload {
		t.Fatalf("sent a %d byte event, over the %d byte limit", len(fake.lastPayload), MaxInvokePayload)
	}
	// Headers can push a fitting body over.
	fake = &fakeLambda{}
	req.Header.Set("X-Padding", strings.Repeat("p", 1<<20))
	err = InvokeLambdaHTTPBody(context.Background(), fake, "arn:x", httptest.NewRecorder(), req, make([]byte, MaxLambdaBody))
	if !errors.Is(err, ErrPayloadTooLarge) {
		t.Fatalf("fat headers: err = %v, want ErrPayloadTooLarge", err)
	}
	if fake.functionName != "" {
		t.Fatal("an event over the limit was sent to Lambda")
	}
}

func TestMaxLambdaBodyFitsTheEventLimitWithRoomForHeaders(t *testing.T) {
	encoded := (MaxLambdaBody + 2) / 3 * 4
	if room := MaxInvokePayload - encoded; room < 256<<10 {
		t.Fatalf("a body of MaxLambdaBody leaves %d bytes for headers and the rest of the event, want at least 256 KiB", room)
	}
}

// A response that the caller doesn't admit is refused (the app has run) and nothing is written; one that is admitted is
// released once it is written.
func TestInvokeLambdaAdmitsAndReleasesTheResponse(t *testing.T) {
	fake := &fakeLambda{}
	req := httptest.NewRequest(http.MethodGet, "https://tool.easierapps.online/", nil)

	var sawBytes int
	rec := httptest.NewRecorder()
	err := InvokeLambdaHTTPBodyWith(context.Background(), fake, "arn:x", rec, req, nil, InvokeOptions{
		AdmitResponse: func(n int) (func(), bool) { sawBytes = n; return nil, false },
	})
	if !errors.Is(err, ErrResponseBudget) {
		t.Fatalf("err = %v, want ErrResponseBudget", err)
	}
	if sawBytes == 0 || rec.Body.Len() != 0 {
		t.Fatalf("admit saw %d bytes; body %q written", sawBytes, rec.Body.String())
	}

	released := 0
	var releasedBeforeWrite bool
	rec = httptest.NewRecorder()
	err = InvokeLambdaHTTPBodyWith(context.Background(), fake, "arn:x", rec, req, nil, InvokeOptions{
		AdmitResponse: func(n int) (func(), bool) {
			return func() { released++; releasedBeforeWrite = rec.Body.Len() == 0 }, true
		},
	})
	if err != nil || rec.Code != http.StatusOK {
		t.Fatalf("admitted: err=%v code=%d", err, rec.Code)
	}
	if released != 1 || releasedBeforeWrite {
		t.Fatalf("released %d times, before the write: %v", released, releasedBeforeWrite)
	}
}

// writeDeadlineRecorder records the write deadlines set through http.ResponseController.
type writeDeadlineRecorder struct {
	*httptest.ResponseRecorder
	deadlines []time.Time
}

func (w *writeDeadlineRecorder) SetWriteDeadline(t time.Time) error {
	w.deadlines = append(w.deadlines, t)
	return nil
}

// A buffered response gets a write deadline so a client that reads slowly can't hold it in memory forever, and the
// deadline is cleared afterwards (it belongs to the connection, whose next request may be a stream).
func TestInvokeLambdaSetsAndClearsAWriteDeadline(t *testing.T) {
	fake := &fakeLambda{}
	req := httptest.NewRequest(http.MethodGet, "https://tool.easierapps.online/", nil)
	w := &writeDeadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
	start := time.Now()
	if err := InvokeLambdaHTTPBodyWith(context.Background(), fake, "arn:x", w, req, nil, InvokeOptions{WriteTimeout: 60 * time.Second}); err != nil {
		t.Fatal(err)
	}
	if len(w.deadlines) != 2 {
		t.Fatalf("deadlines set: %v, want one then a clear", w.deadlines)
	}
	if d := w.deadlines[0].Sub(start); d < 55*time.Second || d > 65*time.Second {
		t.Errorf("deadline %v from now, want about 60 s", d)
	}
	if !w.deadlines[1].IsZero() {
		t.Errorf("the deadline wasn't cleared: %v", w.deadlines[1])
	}
	// Without a timeout, none is set.
	w = &writeDeadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
	if err := InvokeLambdaHTTPBody(context.Background(), fake, "arn:x", w, req, nil); err != nil || len(w.deadlines) != 0 {
		t.Fatalf("err=%v deadlines=%v", err, w.deadlines)
	}
}

func TestInvokeLambdaWritesUnencodedAndBase64Bodies(t *testing.T) {
	for _, b64 := range []bool{false, true} {
		body := "hello"
		if b64 {
			body = "aGVsbG8="
		}
		resp, _ := json.Marshal(apigwV2Response{StatusCode: 201, Body: body, IsBase64Encoded: b64})
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "https://tool.easierapps.online/", nil)
		if err := InvokeLambdaHTTP(context.Background(), staticLambda{resp}, "arn:x", rec, req); err != nil {
			t.Fatal(err)
		}
		if rec.Code != 201 || rec.Body.String() != "hello" {
			t.Errorf("base64=%v: %d %q", b64, rec.Code, rec.Body.String())
		}
	}
}

type staticLambda struct{ payload []byte }

func (s staticLambda) Invoke(context.Context, *lambda.InvokeInput, ...func(*lambda.Options)) (*lambda.InvokeOutput, error) {
	return &lambda.InvokeOutput{Payload: s.payload}, nil
}
