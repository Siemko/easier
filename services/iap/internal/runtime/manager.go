package runtime

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/s3"
)

type runningProc struct {
	appID     string
	releaseID string
	port      int
	cmd       *exec.Cmd
	cancel    context.CancelFunc
}

type Manager struct {
	storageDir string
	s3Bucket   string
	s3Client   *s3.Client
	mu         sync.Mutex
	procs      map[string]*runningProc
	// Per-app FIFO semaphore for single-writer SQLite serialization (RFC-002 §5.2)
	sqliteLocks map[string]chan struct{}
}

func NewManager(storageDir, s3Bucket string, s3Client *s3.Client) *Manager {
	return &Manager{
		storageDir:  storageDir,
		s3Bucket:    s3Bucket,
		s3Client:    s3Client,
		procs:       make(map[string]*runningProc),
		sqliteLocks: make(map[string]chan struct{}),
	}
}

func (m *Manager) AcquireSQLiteSlot(ctx context.Context, appID string) (func(), error) {
	m.mu.Lock()
	sem, ok := m.sqliteLocks[appID]
	if !ok {
		sem = make(chan struct{}, 1)
		m.sqliteLocks[appID] = sem
	}
	m.mu.Unlock()

	select {
	case sem <- struct{}{}:
		return func() { <-sem }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-time.After(15 * time.Second):
		return nil, fmt.Errorf("sqlite queue timeout for %s", appID)
	}
}

func (m *Manager) Stop(appID string) {
	m.mu.Lock()
	proc, ok := m.procs[appID]
	if ok {
		delete(m.procs, appID)
	}
	m.mu.Unlock()
	if ok && proc != nil {
		proc.cancel()
		if proc.cmd.Process != nil {
			_ = proc.cmd.Process.Kill()
		}
	}
}

func (m *Manager) EnsureRunning(ctx context.Context, appID, releaseID string) (int, error) {
	m.mu.Lock()
	if existing, ok := m.procs[appID]; ok {
		if existing.releaseID == releaseID && existing.cmd.ProcessState == nil {
			port := existing.port
			m.mu.Unlock()
			return port, nil
		}
		existing.cancel()
		if existing.cmd.Process != nil {
			_ = existing.cmd.Process.Kill()
		}
		delete(m.procs, appID)
	}
	m.mu.Unlock()

	releaseDir := filepath.Join(m.storageDir, "apps", appID, "releases", releaseID)
	if _, err := os.Stat(releaseDir); os.IsNotExist(err) && m.s3Bucket != "" && m.s3Client != nil {
		if err := m.downloadReleaseFromS3(ctx, appID, releaseID, releaseDir); err != nil {
			return 0, fmt.Errorf("failed downloading release from S3: %w", err)
		}
	}
	cmdName, cmdArgs, err := detectCommand(releaseDir)
	if err != nil {
		return 0, err
	}

	port, err := freePort()
	if err != nil {
		return 0, err
	}

	dataDir := filepath.Join(m.storageDir, "apps", appID, "data")
	logsDir := filepath.Join(m.storageDir, "apps", appID, "logs")
	_ = os.MkdirAll(dataDir, 0o755)
	_ = os.MkdirAll(logsDir, 0o755)

	dbPath := filepath.Join(dataDir, "app.db")
	secrets := loadSecretsMap(filepath.Join(m.storageDir, "apps", appID, "secrets.json"))
	redactor := newRedactor(secrets)

	procCtx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(procCtx, cmdName, cmdArgs...)
	cmd.Dir = releaseDir

	// Scrubbed allowlist env ONLY — never inherit IAP master/cron secrets or AWS task credentials!
	env := []string{
		fmt.Sprintf("PATH=%s", os.Getenv("PATH")),
		fmt.Sprintf("HOME=%s", dataDir),
		fmt.Sprintf("PORT=%d", port),
		fmt.Sprintf("EASIER_DB_PATH=%s", dbPath),
		fmt.Sprintf("EASIER_DATA_DIR=%s", dataDir),
		fmt.Sprintf("EASIER_APP_ID=%s", appID),
	}
	for k, v := range secrets {
		env = append(env, fmt.Sprintf("%s=%s", k, v))
	}
	cmd.Env = env

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		return 0, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		cancel()
		return 0, err
	}

	if err := cmd.Start(); err != nil {
		cancel()
		return 0, fmt.Errorf("failed to start %s %v: %w", cmdName, cmdArgs, err)
	}

	logFilePath := filepath.Join(logsDir, "runtime.log")
	go pipeRedactedLogs(stdout, "stdout", logFilePath, redactor)
	go pipeRedactedLogs(stderr, "stderr", logFilePath, redactor)

	rp := &runningProc{
		appID:     appID,
		releaseID: releaseID,
		port:      port,
		cmd:       cmd,
		cancel:    cancel,
	}

	m.mu.Lock()
	m.procs[appID] = rp
	m.mu.Unlock()

	go func() {
		_ = cmd.Wait()
		m.mu.Lock()
		if cur, ok := m.procs[appID]; ok && cur == rp {
			delete(m.procs, appID)
		}
		m.mu.Unlock()
	}()

	if err := waitForPort(ctx, port, 5*time.Second); err != nil {
		m.Stop(appID)
		return 0, err
	}
	return port, nil
}

func (m *Manager) downloadReleaseFromS3(ctx context.Context, appID, releaseID, destDir string) error {
	prefix := fmt.Sprintf("apps/%s/releases/%s/", appID, releaseID)
	listed, err := m.s3Client.ListObjectsV2(ctx, &s3.ListObjectsV2Input{
		Bucket: &m.s3Bucket,
		Prefix: &prefix,
	})
	if err != nil {
		return err
	}
	if len(listed.Contents) == 0 {
		return fmt.Errorf("no objects found at s3://%s/%s", m.s3Bucket, prefix)
	}
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return err
	}
	for _, obj := range listed.Contents {
		if obj.Key == nil {
			continue
		}
		rel := strings.TrimPrefix(*obj.Key, prefix)
		if rel == "" || strings.Contains(rel, "..") {
			continue
		}
		out, err := m.s3Client.GetObject(ctx, &s3.GetObjectInput{
			Bucket: &m.s3Bucket,
			Key:    obj.Key,
		})
		if err != nil {
			return err
		}
		data, err := io.ReadAll(out.Body)
		_ = out.Body.Close()
		if err != nil {
			return err
		}
		targetPath := filepath.Join(destDir, rel)
		_ = os.MkdirAll(filepath.Dir(targetPath), 0o755)
		if err := os.WriteFile(targetPath, data, 0o644); err != nil {
			return err
		}
	}
	return nil
}

func detectCommand(releaseDir string) (string, []string, error) {
	candidates := []struct {
		file string
		cmd  string
		args []string
	}{
		{"server.ts", "bun", []string{"run", "server.ts"}},
		{"index.ts", "bun", []string{"run", "index.ts"}},
		{"server.js", "bun", []string{"run", "server.js"}},
		{"index.js", "bun", []string{"run", "index.js"}},
		{"app.py", "python3", []string{"app.py"}},
	}
	for _, c := range candidates {
		if _, err := os.Stat(filepath.Join(releaseDir, c.file)); err == nil {
			return c.cmd, c.args, nil
		}
	}
	return "", nil, fmt.Errorf("no dynamic entrypoint (server.ts, index.ts, server.js, app.py) found in %s", releaseDir)
}

func freePort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port, nil
}

func waitForPort(ctx context.Context, port int, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	client := &http.Client{Timeout: 300 * time.Millisecond}
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 150*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			_ = client
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	return fmt.Errorf("app did not bind port %d within %v", port, timeout)
}

func loadSecretsMap(path string) map[string]string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return map[string]string{}
	}
	var out map[string]string
	if err := json.Unmarshal(raw, &out); err != nil {
		return map[string]string{}
	}
	return out
}

func newRedactor(secrets map[string]string) *strings.Replacer {
	var pairs []string
	for name, val := range secrets {
		if len(val) < 8 {
			continue
		}
		ph := "[REDACTED:" + name + "]"
		pairs = append(pairs, val, ph)
		if b64 := base64.StdEncoding.EncodeToString([]byte(val)); b64 != val {
			pairs = append(pairs, b64, ph)
		}
		if esc := url.QueryEscape(val); esc != val {
			pairs = append(pairs, esc, ph)
		}
	}
	if len(pairs) == 0 {
		return nil
	}
	return strings.NewReplacer(pairs...)
}

func pipeRedactedLogs(r io.Reader, streamName, logPath string, redactor *strings.Replacer) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 16*1024), 512*1024)
	for scanner.Scan() {
		line := scanner.Text()
		if redactor != nil {
			line = redactor.Replace(line)
		}
		entry, _ := json.Marshal(map[string]string{
			"ts":      time.Now().UTC().Format(time.RFC3339),
			"stream":  streamName,
			"message": line,
		})
		f, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
		if err == nil {
			_, _ = f.Write(append(entry, '\n'))
			_ = f.Close()
		}
	}
}
