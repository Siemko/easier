package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"path/filepath"

	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/lambda"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	iapcrypto "github.com/Siemko/easier/services/iap/internal/crypto"
	"github.com/Siemko/easier/services/iap/internal/proxy"
	"github.com/Siemko/easier/services/iap/internal/state"
	iapsync "github.com/Siemko/easier/services/iap/internal/sync"
)

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func main() {
	port := envOr("IAP_PORT", "8080")
	cpURL := envOr("CONTROL_PLANE_URL", "http://localhost:4000")
	envID := envOr("EASIER_ENV_ID", "local")
	masterSecret := envOr("EASIER_IAP_MASTER_SECRET", "dev-local-master-secret-change-in-prod")
	cronSecret := envOr("EASIER_CRON_SECRET", "dev-local-cron-secret")
	secureCookies := os.Getenv("EASIER_SECURE_COOKIES") == "true"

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
		lambdaClient = lambda.NewFromConfig(awsCfg)
		log.Printf("easier-iap AWS backends enabled (s3=%s, lambda=enabled)", s3Bucket)
	}

	st := state.NewStore()
	kr, err := iapcrypto.NewKeyring(masterSecret)
	if err != nil {
		log.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if cpURL != "" && cpURL != "none" {
		go iapsync.RunLoop(ctx, cpURL, envID, st)
	}

	srv := proxy.NewServer(proxy.Config{
		EnvID:           envID,
		ControlPlaneURL: cpURL,
		StorageDir:      storageDir,
		S3Bucket:        s3Bucket,
		S3Client:        s3Client,
		LambdaClient:    lambdaClient,
		CronSecret:      cronSecret,
		SecureCookies:   secureCookies,
	}, st, kr)

	addr := ":" + port
	log.Printf("easier-iap listening on http://localhost%s (control-plane=%s, storage=%s)", addr, cpURL, storageDir)
	if err := http.ListenAndServe(addr, srv); err != nil {
		log.Fatal(err)
	}
}
