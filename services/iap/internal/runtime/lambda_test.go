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
	lastReq apigwV2Request
}

func (f *fakeLambda) Invoke(_ context.Context, params *lambda.InvokeInput, _ ...func(*lambda.Options)) (*lambda.InvokeOutput, error) {
	_ = json.Unmarshal(params.Payload, &f.lastReq)
	resp, _ := json.Marshal(apigwV2Response{
		StatusCode: http.StatusOK,
		Headers:    map[string]string{"Content-Type": "application/json"},
		Body:       `{"ok":true,"user":"` + f.lastReq.Headers["x-easier-user-email"] + `"}`,
	})
	return &lambda.InvokeOutput{Payload: resp}, nil
}

func TestInvokeLambdaHTTPTranslatesIdentityHeaders(t *testing.T) {
	fake := &fakeLambda{}
	req := httptest.NewRequest(http.MethodPost, "https://tool.apps.easier.sh/api/items?a=1", strings.NewReader(`{"x":1}`))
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
