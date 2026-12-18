package proxy

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/lambda"

	iapcrypto "github.com/Siemko/easier/services/iap/internal/crypto"
	"github.com/Siemko/easier/services/iap/internal/state"
)

// Fixtures for the pre-launch security tests: a Lambda app and a container app behind one IAP, each with a recording
// backend, so the same expectations run on both tiers.

const (
	cronSecretForTests = "cron-secret-xyz"
	webhookSecret      = "whsec_launch"
	hookPath           = "/hooks/stripe"
	cronPath           = "/cron/daily"
)

// seenReq is what an app received.
type seenReq struct {
	path   string            // the path as the app saw it, still escaped
	header map[string]string // lower-cased names
	body   string
}

type backend interface {
	seen() []seenReq
}

// lambdaRecorder is a LambdaInvoker that records events; an ARN with a gate blocks until the gate closes or the
// request's context ends.
type lambdaRecorder struct {
	mu     sync.Mutex
	events []seenReq
	enter  chan string
	gates  map[string]chan struct{}
	// replyBytes: the length of the response body (0: "ok").
	replyBytes int
}

func newLambdaRecorder() *lambdaRecorder {
	return &lambdaRecorder{enter: make(chan string, 256), gates: map[string]chan struct{}{}}
}

func (l *lambdaRecorder) Invoke(ctx context.Context, in *lambda.InvokeInput, _ ...func(*lambda.Options)) (*lambda.InvokeOutput, error) {
	var ev struct {
		RawPath         string            `json:"rawPath"`
		Headers         map[string]string `json:"headers"`
		Body            string            `json:"body"`
		IsBase64Encoded bool              `json:"isBase64Encoded"`
	}
	if err := json.Unmarshal(in.Payload, &ev); err != nil {
		return nil, err
	}
	l.mu.Lock()
	l.events = append(l.events, seenReq{path: ev.RawPath, header: ev.Headers, body: ev.Body})
	gate := l.gates[*in.FunctionName]
	l.mu.Unlock()
	l.enter <- *in.FunctionName
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	reply := "ok"
	if l.replyBytes > 0 {
		reply = strings.Repeat("r", l.replyBytes)
	}
	resp, _ := json.Marshal(map[string]any{"statusCode": 200, "headers": map[string]string{"Content-Type": "text/plain"}, "body": reply})
	return &lambda.InvokeOutput{Payload: resp}, nil
}

func (l *lambdaRecorder) seen() []seenReq {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]seenReq(nil), l.events...)
}

func (l *lambdaRecorder) gate(arn string) chan struct{} {
	l.mu.Lock()
	defer l.mu.Unlock()
	g := make(chan struct{})
	l.gates[arn] = g
	return g
}

// containerRecorder stands in for a container app's sidecar.
type containerRecorder struct {
	srv    *httptest.Server
	mu     sync.Mutex
	events []seenReq
	enter  chan struct{}
	gate   chan struct{} // when set, requests wait for it
	// gatePath: when set, only requests to this path wait for the gate (the others are answered at once).
	gatePath string
}

func newContainerRecorder(t *testing.T) *containerRecorder {
	t.Helper()
	c := &containerRecorder{enter: make(chan struct{}, 256)}
	c.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := map[string]string{}
		for k, v := range r.Header {
			h[strings.ToLower(k)] = strings.Join(v, ",")
		}
		body, _ := io.ReadAll(r.Body)
		c.mu.Lock()
		c.events = append(c.events, seenReq{path: r.URL.EscapedPath(), header: h, body: string(body)})
		gate := c.gate
		if c.gatePath != "" && r.URL.Path != c.gatePath {
			gate = nil
		}
		c.mu.Unlock()
		c.enter <- struct{}{}
		if gate != nil {
			select {
			case <-gate:
			case <-r.Context().Done():
				return
			}
		}
		_, _ = io.WriteString(w, "ok")
	}))
	t.Cleanup(c.srv.Close)
	return c
}

func (c *containerRecorder) seen() []seenReq {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]seenReq(nil), c.events...)
}

func (c *containerRecorder) hold() chan struct{} {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.gate = make(chan struct{})
	return c.gate
}

// holdPath makes requests to path wait for the returned gate; the others are answered at once.
func (c *containerRecorder) holdPath(path string) chan struct{} {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.gate = make(chan struct{})
	c.gatePath = path
	return c.gate
}

func hookRules() ([]state.WebhookRule, []state.CronRule) {
	return []state.WebhookRule{{
		Path:    hookPath,
		Methods: []string{"POST"},
		Verify:  &state.WebhookVerify{Type: "hmac-sha256", Header: "X-Hub-Signature-256", SecretEnv: "STRIPE_SECRET", Prefix: "sha256="},
	}}, []state.CronRule{{Name: "daily", Schedule: "rate(1 day)", Path: cronPath}}
}

func lambdaRoute(id, visibilityHost string) state.RouteRecord {
	wh, cr := hookRules()
	return state.RouteRecord{
		AppID: id, Slug: id, Hostname: visibilityHost, RuntimeTier: "serverless", ActiveReleaseID: "rel_1",
		State: "active", LambdaArn: "arn:" + id, Webhooks: wh, Crons: cr, OwnerEmail: "owner@acme.com",
	}
}

func containerRoute(id, host, upstream string) state.RouteRecord {
	wh, cr := hookRules()
	return state.RouteRecord{
		AppID: id, Slug: id, Hostname: host, RuntimeTier: "container", ActiveReleaseID: "rel_1", DBEngine: "sqlite",
		State: "active", ContainerHost: upstream, ContainerState: "running", ServingToken: "tok1",
		Webhooks: wh, Crons: cr, OwnerEmail: "owner@acme.com",
	}
}

func acl(appID, visibility string, grants ...state.ACLGrant) state.ACLRecord {
	return state.ACLRecord{AppID: appID, Visibility: visibility, ACLEpoch: 1, Grants: grants}
}

type launch struct {
	srv *Server
	st  *state.Store
	kr  *iapcrypto.Keyring
}

// newLaunch builds a Server over the given routes and ACLs. Secure cookies on, as in production.
func newLaunch(t *testing.T, cfg Config, lam *lambdaRecorder, routes []state.RouteRecord, acls []state.ACLRecord) *launch {
	t.Helper()
	st := state.NewStore()
	st.ApplySnapshot(state.Snapshot{EnvID: "test", Routes: routes, ACLs: acls})
	kr, _ := iapcrypto.NewKeyring("test-key")
	// The tests of the global budgets turn the per-app share off (noShare); the apps they use have one owner, whose share
	// would otherwise stand in for it.
	if cfg.RequestBufferAppPercent == noShare && cfg.RequestBufferOwnerPercent == 0 {
		cfg.RequestBufferOwnerPercent = noShare
	}
	if cfg.ResponseBufferAppPercent == noShare && cfg.ResponseBufferOwnerPercent == 0 {
		cfg.ResponseBufferOwnerPercent = noShare
	}
	cfg.EnvID = "test"
	cfg.SecureCookies = true
	cfg.CronSecret = cronSecretForTests
	cfg.Secrets = &stubSecrets{app: map[string]string{"STRIPE_SECRET": webhookSecret}}
	if lam != nil {
		cfg.LambdaClient = lam
	}
	srv := NewServer(cfg, st, kr)
	t.Cleanup(srv.Close)
	return &launch{srv: srv, st: st, kr: kr}
}

func (l *launch) do(req *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	l.srv.ServeHTTP(rec, req)
	return rec
}

func (l *launch) doAsync(req *http.Request) <-chan *httptest.ResponseRecorder {
	ch := make(chan *httptest.ResponseRecorder, 1)
	go func() { ch <- l.do(req) }()
	return ch
}

func hmacSig(body string) string {
	mac := hmac.New(sha256.New, []byte(webhookSecret))
	mac.Write([]byte(body))
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

func cronSig(appID, path string) string {
	ts := fmt.Sprintf("%d", time.Now().Unix())
	mac := hmac.New(sha256.New, []byte(cronSecretForTests))
	mac.Write([]byte(ts + ":" + appID + ":" + path))
	return "t=" + ts + ",v1=" + hex.EncodeToString(mac.Sum(nil))
}

func (l *launch) sessionCookie(t *testing.T, appID, userID string) *http.Cookie {
	t.Helper()
	now := time.Now().Unix()
	sealed, err := l.kr.SealSession(iapcrypto.SessionClaims{
		UserID: userID, Email: userID + "@acme.com", AppID: appID, SessionVer: 1, IssuedAt: now, ExpiresAt: now + 3600,
	})
	if err != nil {
		t.Fatal(err)
	}
	return &http.Cookie{Name: "__Host-easier_sess", Value: sealed}
}

func newReq(method, host, target string, body string) *http.Request {
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	return httptest.NewRequest(method, "http://"+host+target, rd)
}

// newExchangeServer is a control plane that redeems any auth code as usr_bob.
func newExchangeServer(t *testing.T) *httptest.Server {
	t.Helper()
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/auth/exchange" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"user_id": "usr_bob", "email": "bob@acme.com", "display_name": "Bob", "org_domain": "acme.com", "session_ver": 1,
			})
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(cp.Close)
	return cp
}
