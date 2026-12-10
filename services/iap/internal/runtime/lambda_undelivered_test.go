package runtime

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/aws/aws-sdk-go-v2/service/lambda"
)

type fakeInvoker struct{ payload []byte }

func (f fakeInvoker) Invoke(context.Context, *lambda.InvokeInput, ...func(*lambda.Options)) (*lambda.InvokeOutput, error) {
	return &lambda.InvokeOutput{Payload: f.payload}, nil
}

// Only the IAP marks a response undelivered (Run Now sends the request again on it); a function never can.
func TestALambdaCannotMarkItsResponseUndelivered(t *testing.T) {
	payload, _ := json.Marshal(apigwV2Response{
		StatusCode: 200,
		Headers:    map[string]string{"X-Easier-Undelivered": "1", "x-easier-undelivered": "1", "X-App": "yes"},
		Body:       "ran",
	})
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "http://app.localhost/cron-nightly", nil)
	if err := InvokeLambdaHTTP(context.Background(), fakeInvoker{payload}, "arn:fn", rec, req); err != nil {
		t.Fatal(err)
	}
	if rec.Header().Get("X-Easier-Undelivered") != "" || rec.Header().Get("X-App") != "yes" || rec.Body.String() != "ran" {
		t.Fatalf("lambda: %v %s", rec.Header(), rec.Body.String())
	}
}
