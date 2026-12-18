package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/Siemko/easier/services/iap/internal/activity"
	iapcrypto "github.com/Siemko/easier/services/iap/internal/crypto"
	"github.com/Siemko/easier/services/iap/internal/docs"
	"github.com/Siemko/easier/services/iap/internal/proxy"
	iapruntime "github.com/Siemko/easier/services/iap/internal/runtime"
	"github.com/Siemko/easier/services/iap/internal/state"
	iapsync "github.com/Siemko/easier/services/iap/internal/sync"
	awshttp "github.com/aws/aws-sdk-go-v2/aws/transport/http"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/lambda"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func requireSecret(name, devDefault string, devMode bool) string {
	val := strings.TrimSpace(os.Getenv(name))
	if val == "" {
		if devMode {
			return devDefault
		}
		log.Fatalf("FATAL: %s must be set in production (refusing to start with default secret)", name)
	}
	if !devMode && (len(val) < 32 || strings.HasPrefix(val, "dev-local-")) {
		log.Fatalf("FATAL: %s is too weak or uses a dev default in production", name)
	}
	return val
}

// ecsTaskARN is this task's ARN from the ECS task metadata endpoint, retried briefly at startup. Outside ECS (no
// ECS_CONTAINER_METADATA_URI_V4) it is "" in development; in production, and on ECS, the IAP must register with the
// control plane (whose sleep decisions count its traffic), so it exits rather than serve unregistered.
func ecsTaskARN(ctx context.Context, devMode bool) string {
	client := &http.Client{Timeout: 2 * time.Second}
	onECS := os.Getenv("ECS_CONTAINER_METADATA_URI_V4") != ""
	for attempt := 1; ; attempt++ {
		arn, err := activity.TaskARN(ctx, client)
		if err == nil && arn == "" && !onECS && !devMode {
			err = errors.New("ECS_CONTAINER_METADATA_URI_V4 is not set (production IAPs run on ECS)")
		}
		if err == nil {
			return arn
		}
		if attempt == 5 || ctx.Err() != nil {
			log.Fatalf("FATAL: no ECS task ARN, so this IAP can't register with the control plane: %v", err)
		}
		time.Sleep(time.Duration(attempt) * time.Second)
	}
}

// sharePromoOff: EASIER_SHARE_PROMO turns the "Shared with Easier" line off when set to off, false or 0.
func sharePromoOff(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "off", "false", "0":
		return true
	}
	return false
}

// envInt reads a whole-number setting; unset or malformed (logged) is fallback.
func envInt(key string, fallback int64) int64 {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil {
		log.Printf("ignoring %s=%q: not a whole number", key, v)
		return fallback
	}
	return n
}

// envDuration reads a duration setting ("10m", "90s"); unset or malformed (logged) is fallback.
func envDuration(key string, fallback time.Duration) time.Duration {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		log.Printf("ignoring %s=%q: not a duration like 10m", key, v)
		return fallback
	}
	return d
}

func main() {
	devMode := os.Getenv("EASIER_DEV_MODE") == "true"
	port := envOr("IAP_PORT", "8080")
	cpURL := envOr("CONTROL_PLANE_URL", "http://localhost:4000")
	envID := envOr("EASIER_ENV_ID", "local")
	dpToken, dpTokenKind, err := loadDataPlaneToken(os.Getenv, devMode, cpURL)
	if err != nil {
		log.Fatalf("FATAL: %v", err)
	}
	log.Printf("easier-iap data-plane credential: %s", dpTokenKind)

	masterSecret := requireSecret("EASIER_IAP_MASTER_SECRET", "dev-local-master-secret-change-in-prod", devMode)
	cronSecret := requireSecret("EASIER_CRON_SECRET", "dev-local-cron-secret", devMode)
	connectorSecret := requireSecret("EASIER_CONNECTOR_SECRET", "dev-local-connector-secret", devMode)

	// Secure cookies ON by default; only disabled when explicitly running local HTTP dev mode
	secureCookies := !devMode || os.Getenv("EASIER_SECURE_COOKIES") == "true"
	allowLocalRuntime := os.Getenv("EASIER_LOCAL_RUNTIME") == "true"
	if !devMode && allowLocalRuntime {
		log.Fatalf("FATAL: EASIER_LOCAL_RUNTIME=true is forbidden when EASIER_DEV_MODE!=true")
	}

	storageDir := os.Getenv("EASIER_STORAGE_DIR")
	if storageDir == "" {
		cwd, _ := os.Getwd()
		storageDir = filepath.Join(cwd, "..", "..", ".easier-dev", "storage")
	}

	s3Bucket := os.Getenv("EASIER_S3_BUCKET")
	var s3Client *s3.Client
	var lambdaClient *lambda.Client
	if s3Bucket != "" {
		awsCfg, err := awsconfig.LoadDefaultConfig(context.Background())
		if err != nil {
			log.Fatalf("failed loading AWS config for S3 bucket %s: %v", s3Bucket, err)
		}
		s3Client = s3.NewFromConfig(awsCfg)
		// Lambda responses are read through a client that charges them to the response pool as they arrive, so a large
		// response is refused while it is read, not after the SDK has buffered it (internal/proxy/limits.go).
		var inner iapruntime.HTTPDoer = awsCfg.HTTPClient
		if awsCfg.HTTPClient == nil {
			inner = awshttp.NewBuildableClient()
		}
		chargingClient := iapruntime.NewChargingHTTPClient(inner)
		lambdaClient = lambda.NewFromConfig(awsCfg, func(o *lambda.Options) { o.HTTPClient = chargingClient })
		log.Printf("easier-iap AWS backends enabled (s3=%s, lambda=enabled)", s3Bucket)
	}

	st := state.NewStore()
	// Production: the control plane is a separate task, so its documents are shared via S3.
	var secrets docs.Source = docs.NewFileSource(storageDir)
	if s3Client != nil {
		cache := docs.NewCache(docs.NewS3Source(s3Client, s3Bucket), docs.DefaultTTL)
		st.SetSecretsInvalidator(cache)
		secrets = cache
	}

	kr, err := iapcrypto.NewKeyring(masterSecret)
	if err != nil {
		log.Fatal(err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	syncCtx, cancelSync := context.WithCancel(ctx)
	defer cancelSync()
	tracker := activity.NewTracker()
	var reporter *activity.Reporter
	if cpURL != "" && cpURL != "none" {
		if !devMode && !strings.HasPrefix(cpURL, "https://") {
			log.Fatalf("FATAL: CONTROL_PLANE_URL must use https:// in production (got %q)", cpURL)
		}
		opts := iapsync.Options{}
		// On ECS, this IAP registers with the control plane and reports activity (for container apps' sleep).
		if arn := ecsTaskARN(ctx, devMode); arn != "" {
			registered := make(chan struct{})
			reconnect := make(chan struct{}, 1)
			var once sync.Once
			opts = iapsync.Options{
				TaskARN:     arn,
				OnConnected: func() { once.Do(func() { close(registered) }) },
				Reconnect:   reconnect,
			}
			reporter = &activity.Reporter{
				ControlPlaneURL: cpURL, EnvID: envID, Token: dpToken, TaskARN: arn, Tracker: tracker,
				OnNotRegistered: func() {
					select {
					case reconnect <- struct{}{}:
					default:
					}
				},
			}
			go reporter.Run(syncCtx, registered, activity.Interval)
			log.Printf("easier-iap reporting activity as %s", arn)
		}
		go iapsync.RunLoop(syncCtx, cpURL, envID, dpToken, st, opts)
	}

	srv := proxy.NewServer(proxy.Config{
		EnvID:             envID,
		ControlPlaneURL:   cpURL,
		DataPlaneToken:    dpToken,
		StorageDir:        storageDir,
		S3Bucket:          s3Bucket,
		S3Client:          s3Client,
		Secrets:           secrets,
		LambdaClient:      lambdaClient,
		CronSecret:        cronSecret,
		ConnectorSecret:   connectorSecret,
		SecureCookies:     secureCookies,
		AllowLocalRuntime: allowLocalRuntime,
		AllowPrivateProxy: devMode,
		Activity:          tracker,
		NoSharePromo:      sharePromoOff(os.Getenv("EASIER_SHARE_PROMO")),
		// Load limits and the sync staleness deadline (docs/05-security-and-isolation.md §5, docs/operations/iap-sync.md).
		// 0 (unset) is the default; a negative value turns the limit off.
		MaxInFlightPerApp:          int(envInt("EASIER_APP_MAX_INFLIGHT", 0)),
		MaxInFlightPerOwner:        int(envInt("EASIER_OWNER_MAX_INFLIGHT", 0)),
		MaxLambdaInFlight:          int(envInt("EASIER_LAMBDA_MAX_INFLIGHT", 0)),
		RequestBufferBytes:         envInt("EASIER_REQUEST_BUFFER_MB", 0) * (1 << 20),
		RequestBufferAppPercent:    int(envInt("EASIER_REQUEST_BUFFER_APP_PERCENT", 0)),
		RequestBufferOwnerPercent:  int(envInt("EASIER_REQUEST_BUFFER_OWNER_PERCENT", 0)),
		ResponseBufferBytes:        envInt("EASIER_RESPONSE_BUFFER_MB", 0) * (1 << 20),
		ResponseBufferAppPercent:   int(envInt("EASIER_RESPONSE_BUFFER_APP_PERCENT", 0)),
		ResponseBufferOwnerPercent: int(envInt("EASIER_RESPONSE_BUFFER_OWNER_PERCENT", 0)),
		SyncStaleAfter:             envDuration("EASIER_SYNC_STALE_AFTER", 0),
	}, st, kr)
	go srv.WatchSync(syncCtx)

	httpSrv := &http.Server{
		Addr:              ":" + port,
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
	}
	log.Printf("easier-iap listening on :%s (env=%s, secure_cookies=%v, local_runtime=%v)", port, envID, secureCookies, allowLocalRuntime)

	serveErr := make(chan error, 1)
	go func() {
		serveErr <- httpSrv.ListenAndServe()
	}()

	select {
	case err := <-serveErr:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			srv.Close()
			log.Fatal(err)
		}
	case <-ctx.Done():
		log.Printf("easier-iap shutting down")
		stop()
		shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancelShutdown()
		if err := httpSrv.Shutdown(shutdownCtx); err != nil {
			log.Printf("http shutdown: %v", err)
		}
		if reporter != nil {
			// Shutdown doesn't wait for hijacked connections (WebSockets): give them a while to close, within ECS's
			// stop timeout. The bye carries what is still in flight; with anything left, the control plane keeps this
			// IAP a member (blocking sleeps) until ECS reports the task STOPPED.
			drainCtx, cancelDrain := context.WithTimeout(context.Background(), 12*time.Second)
			if !tracker.WaitIdle(drainCtx) {
				log.Printf("easier-iap: %d request(s) still in flight at shutdown", tracker.InFlight())
			}
			cancelDrain()
			byeCtx, cancelBye := context.WithTimeout(context.Background(), 3*time.Second)
			if err := reporter.Bye(byeCtx); err != nil {
				log.Printf("activity bye: %v", err)
			}
			cancelBye()
		}
	}

	cancelSync()
	srv.Close()
	log.Printf("easier-iap stopped")
}
