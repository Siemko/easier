package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestBuildChildEnvMergesConfigThenSecretsAndProtectsReserved(t *testing.T) {
	reserved := map[string]string{
		"PATH":            "/usr/bin",
		"HOME":            "/data/app",
		"PORT":            "1234",
		"EASIER_DB_PATH":  "/data/app/app.db",
		"EASIER_DATA_DIR": "/data/app",
		"EASIER_APP_ID":   "app_1",
	}
	config := map[string]string{
		"GREETING":      "hello",
		"SHARED":        "from-config",
		"PORT":          "9999",
		"EASIER_APP_ID": "spoofed",
		"BAD=KEY":       "x",
		"":              "empty",
	}
	secrets := map[string]string{
		"API_KEY": "s3cret",
		"SHARED":  "from-secrets",
		"PATH":    "/evil",
		"HOME":    "/tmp",
	}

	got := buildChildEnv(reserved, config, secrets)
	want := []string{
		"API_KEY=s3cret",
		"EASIER_APP_ID=app_1",
		"EASIER_DATA_DIR=/data/app",
		"EASIER_DB_PATH=/data/app/app.db",
		"GREETING=hello",
		"HOME=/data/app",
		"PATH=/usr/bin",
		"PORT=1234",
		"SHARED=from-secrets",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("buildChildEnv =\n%v\nwant\n%v", got, want)
	}
}

func TestEnvStampChangesWithFiles(t *testing.T) {
	dir := t.TempDir()
	empty := envStamp(dir)
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(`{"A":"1"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	withConfig := envStamp(dir)
	if withConfig == empty {
		t.Fatal("stamp should change when config.json appears")
	}
	if err := os.WriteFile(filepath.Join(dir, "secrets.json"), []byte(`{"B":"2"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if envStamp(dir) == withConfig {
		t.Fatal("stamp should change when secrets.json appears")
	}
}

func TestSafeRelativeKey(t *testing.T) {
	const prefix = "apps/a/releases/r/"
	cases := map[string]bool{
		prefix + "server.ts":      true,
		prefix + "lib/util.ts":    true,
		prefix:                    false,
		prefix + "dir/":           false,
		prefix + "../escape.ts":   false,
		prefix + "a/../../escape": false,
		prefix + "/etc/passwd":    false,
	}
	for key, wantOK := range cases {
		if _, ok := safeRelativeKey(key, prefix); ok != wantOK {
			t.Errorf("safeRelativeKey(%q) ok=%v, want %v", key, ok, wantOK)
		}
	}
}

func TestLogSinkSplitsRedactsAndFlushes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "runtime.log")
	sink := openLogSink(path, newRedactor(map[string]string{"TOKEN": "supersecretvalue"}))
	stdout := sink.Stream("stdout")
	stderr := sink.Stream("stderr")

	_, _ = stdout.Write([]byte("hello "))
	_, _ = stderr.Write([]byte("boom\r\n"))
	_, _ = stdout.Write([]byte("world\nkey=supersecretvalue\npartial"))
	if err := sink.Close(); err != nil {
		t.Fatal(err)
	}

	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var got []string
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		var entry map[string]string
		if err := json.Unmarshal(sc.Bytes(), &entry); err != nil {
			t.Fatalf("invalid JSON line %q: %v", sc.Text(), err)
		}
		if entry["ts"] == "" {
			t.Fatalf("missing ts in %q", sc.Text())
		}
		got = append(got, entry["stream"]+":"+entry["message"])
	}
	want := []string{
		"stderr:boom",
		"stdout:hello world",
		"stdout:key=[REDACTED:TOKEN]",
		"stdout:partial",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("log lines = %v, want %v", got, want)
	}
}

const testApp = `import http.server, os
with open(os.path.join(os.environ["EASIER_DATA_DIR"], "starts"), "a") as f:
    f.write(os.environ.get("GREETING", "") + "\n")
http.server.HTTPServer(("127.0.0.1", int(os.environ["PORT"])), http.server.SimpleHTTPRequestHandler).serve_forever()
`

func readStarts(t *testing.T, storage, appID string) []string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(storage, "apps", appID, "data", "starts"))
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n")
}

func TestEnsureRunningStartsOneProcessAndRestartsOnEnvChange(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 not on PATH")
	}
	storage := t.TempDir()
	const appID, releaseID = "app_1", "rel_1"
	releaseDir := filepath.Join(storage, "apps", appID, "releases", releaseID)
	if err := os.MkdirAll(releaseDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(releaseDir, "app.py"), []byte(testApp), 0o644); err != nil {
		t.Fatal(err)
	}

	m := NewManager(storage, "", nil)
	t.Cleanup(m.StopAll)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	const n = 16
	ports := make([]int, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ports[i], errs[i] = m.EnsureRunning(ctx, appID, releaseID)
		}()
	}
	wg.Wait()
	for i := range n {
		if errs[i] != nil {
			t.Fatalf("EnsureRunning[%d]: %v", i, errs[i])
		}
		if ports[i] != ports[0] {
			t.Fatalf("got different ports %d and %d; expected one shared process", ports[0], ports[i])
		}
	}
	if starts := readStarts(t, storage, appID); len(starts) != 1 {
		t.Fatalf("expected exactly 1 process start, got %d", len(starts))
	}

	// Writing config.json must restart the process with the new env.
	if err := os.WriteFile(filepath.Join(storage, "apps", appID, "config.json"), []byte(`{"GREETING":"hi"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	port2, err := m.EnsureRunning(ctx, appID, releaseID)
	if err != nil {
		t.Fatal(err)
	}
	if port2 == ports[0] {
		t.Fatal("expected a restarted process on a new port after config change")
	}
	starts := readStarts(t, storage, appID)
	if len(starts) != 2 || starts[1] != "hi" {
		t.Fatalf("expected restart with GREETING=hi, got starts=%q", starts)
	}

	// Unchanged env reuses the running process.
	if port3, err := m.EnsureRunning(ctx, appID, releaseID); err != nil || port3 != port2 {
		t.Fatalf("expected reuse of port %d, got %d err=%v", port2, port3, err)
	}

	m.StopAll()
	if _, err := m.EnsureRunning(ctx, appID, releaseID); err == nil {
		t.Fatal("expected EnsureRunning to fail after StopAll")
	}
}
