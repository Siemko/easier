package docs

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
)

func TestS3KeysUseTheControlPrefix(t *testing.T) {
	if got := AppSecretsKey("app_1"); got != "control/apps/app_1/secrets.json" {
		t.Fatalf("AppSecretsKey = %q", got)
	}
	if ConnectorSecretsKey != "control/connector-secrets.json" {
		t.Fatalf("ConnectorSecretsKey = %q", ConnectorSecretsKey)
	}
}

type fakeS3 struct {
	objects map[string]string
	err     error
	gets    []string
}

func (f *fakeS3) GetObject(_ context.Context, in *s3.GetObjectInput, _ ...func(*s3.Options)) (*s3.GetObjectOutput, error) {
	f.gets = append(f.gets, aws.ToString(in.Bucket)+"/"+aws.ToString(in.Key))
	if f.err != nil {
		return nil, f.err
	}
	body, ok := f.objects[aws.ToString(in.Key)]
	if !ok {
		return nil, &types.NoSuchKey{}
	}
	return &s3.GetObjectOutput{Body: io.NopCloser(strings.NewReader(body))}, nil
}

func TestS3SourceReadsControlKeys(t *testing.T) {
	ctx := context.Background()
	fake := &fakeS3{objects: map[string]string{
		"control/apps/app_1/secrets.json": `{"GITHUB_SECRET":"whsec"}`,
		"control/connector-secrets.json":  `{"corp":"tok"}`,
	}}
	src := NewS3Source(fake, "env-data")

	m, err := src.AppSecrets(ctx, "app_1")
	if err != nil || m["GITHUB_SECRET"] != "whsec" {
		t.Fatalf("AppSecrets = %v, %v", m, err)
	}
	c, err := src.ConnectorSecrets(ctx)
	if err != nil || c["corp"] != "tok" {
		t.Fatalf("ConnectorSecrets = %v, %v", c, err)
	}
	want := []string{"env-data/control/apps/app_1/secrets.json", "env-data/control/connector-secrets.json"}
	if strings.Join(fake.gets, ",") != strings.Join(want, ",") {
		t.Fatalf("gets = %v", fake.gets)
	}

	missing, err := src.AppSecrets(ctx, "app_2")
	if err != nil || missing == nil || len(missing) != 0 {
		t.Fatalf("missing document should be an empty map, got %v, %v", missing, err)
	}
	if _, err := src.AppSecrets(ctx, "../x"); err == nil {
		t.Fatal("expected invalid app id to be rejected")
	}

	fake.err = errors.New("access denied")
	if _, err := src.AppSecrets(ctx, "app_1"); err == nil {
		t.Fatal("expected S3 errors to propagate")
	}
}

func TestFileSourceUsesDevLayout(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(dir, "apps", "app_1"), 0o755)
	_ = os.MkdirAll(filepath.Join(dir, "_control"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "apps", "app_1", "secrets.json"), []byte(`{"K":"v"}`), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "_control", "connector-secrets.json"), []byte(`{"corp":"tok"}`), 0o600)
	src := NewFileSource(dir)

	if m, err := src.AppSecrets(ctx, "app_1"); err != nil || m["K"] != "v" {
		t.Fatalf("AppSecrets = %v, %v", m, err)
	}
	if m, err := src.ConnectorSecrets(ctx); err != nil || m["corp"] != "tok" {
		t.Fatalf("ConnectorSecrets = %v, %v", m, err)
	}
	if m, err := src.AppSecrets(ctx, "app_2"); err != nil || len(m) != 0 {
		t.Fatalf("missing file should be empty, got %v, %v", m, err)
	}
	_ = os.WriteFile(filepath.Join(dir, "apps", "app_1", "secrets.json"), []byte(`{oops`), 0o600)
	if _, err := src.AppSecrets(ctx, "app_1"); err == nil {
		t.Fatal("expected corrupt document to error")
	}
}
