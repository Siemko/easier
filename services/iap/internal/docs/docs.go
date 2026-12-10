// Package docs reads the control documents the control plane writes for the
// data plane: per-app secrets and connector credentials. Each document is a
// flat JSON map of strings. Local dev shares a storage directory; production
// shares the environment's S3 bucket under the control/ prefix.
package docs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/aws/smithy-go"
)

// Source returns control documents. A missing document is an empty map, not
// an error. Returned maps must be treated as read-only.
type Source interface {
	AppSecrets(ctx context.Context, appID string) (map[string]string, error)
	ConnectorSecrets(ctx context.Context) (map[string]string, error)
}

const (
	maxDocumentBytes    = 1 << 20 // the control plane refuses writes above this (LIMITS.controlDocumentBytes)
	ConnectorSecretsKey = "control/connector-secrets.json"
)

var safeAppID = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

func checkAppID(appID string) error {
	if !safeAppID.MatchString(appID) {
		return fmt.Errorf("invalid app id %q", appID)
	}
	return nil
}

// AppSecretsKey is the S3 key of an app's secrets document.
func AppSecretsKey(appID string) string {
	return "control/apps/" + appID + "/secrets.json"
}

func parseDocument(raw []byte, where string) (map[string]string, error) {
	m := map[string]string{}
	if len(raw) == 0 {
		return m, nil
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("control document %s: %w", where, err)
	}
	return m, nil
}

// FileSource reads the dev layout under the shared storage directory.
type FileSource struct {
	dir string
}

func NewFileSource(storageDir string) *FileSource {
	return &FileSource{dir: storageDir}
}

func (f *FileSource) AppSecrets(_ context.Context, appID string) (map[string]string, error) {
	if err := checkAppID(appID); err != nil {
		return nil, err
	}
	return f.read(filepath.Join(f.dir, "apps", appID, "secrets.json"))
}

func (f *FileSource) ConnectorSecrets(_ context.Context) (map[string]string, error) {
	return f.read(filepath.Join(f.dir, "_control", "connector-secrets.json"))
}

func (f *FileSource) read(path string) (map[string]string, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return map[string]string{}, nil
	}
	if err != nil {
		return nil, err
	}
	return parseDocument(raw, path)
}

// GetObjectAPI is the subset of *s3.Client used by S3Source.
type GetObjectAPI interface {
	GetObject(ctx context.Context, params *s3.GetObjectInput, optFns ...func(*s3.Options)) (*s3.GetObjectOutput, error)
}

// S3Source reads control documents from the environment's data bucket.
type S3Source struct {
	client GetObjectAPI
	bucket string
}

func NewS3Source(client GetObjectAPI, bucket string) *S3Source {
	return &S3Source{client: client, bucket: bucket}
}

func (s *S3Source) AppSecrets(ctx context.Context, appID string) (map[string]string, error) {
	if err := checkAppID(appID); err != nil {
		return nil, err
	}
	return s.read(ctx, AppSecretsKey(appID))
}

func (s *S3Source) ConnectorSecrets(ctx context.Context) (map[string]string, error) {
	return s.read(ctx, ConnectorSecretsKey)
}

func (s *S3Source) read(ctx context.Context, key string) (map[string]string, error) {
	out, err := s.client.GetObject(ctx, &s3.GetObjectInput{Bucket: aws.String(s.bucket), Key: aws.String(key)})
	if isNoSuchKey(err) {
		return map[string]string{}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("get s3://%s/%s: %w", s.bucket, key, err)
	}
	defer out.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(out.Body, maxDocumentBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read s3://%s/%s: %w", s.bucket, key, err)
	}
	if len(raw) > maxDocumentBytes {
		return nil, fmt.Errorf("control document s3://%s/%s exceeds %d bytes", s.bucket, key, maxDocumentBytes)
	}
	return parseDocument(raw, "s3://"+s.bucket+"/"+key)
}

func isNoSuchKey(err error) bool {
	if err == nil {
		return false
	}
	var nsk *types.NoSuchKey
	if errors.As(err, &nsk) {
		return true
	}
	var apiErr smithy.APIError
	return errors.As(err, &apiErr) && apiErr.ErrorCode() == "NoSuchKey"
}
