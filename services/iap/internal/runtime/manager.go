package runtime

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/s3"
)

type runningProc struct {
	appID     string
	releaseID string
	envStamp  string
	port      int
	cmd       *exec.Cmd
	cancel    context.CancelFunc
	// done is closed once cmd.Wait has returned and logs are flushed.
	done chan struct{}
}

func (p *runningProc) alive() bool {
	select {
	case <-p.done:
		return false
	default:
		return true
	}
}

func (p *runningProc) kill() {
	p.cancel()
	if p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
	}
}

type Manager struct {
	storageDir string
	s3Bucket   string
	s3Client   *s3.Client
	mu         sync.Mutex
	procs      map[string]*runningProc
	closed     bool
	// Per-app start semaphore so concurrent cold requests spawn a single process.
	startLocks map[string]chan struct{}
	// Per-app FIFO semaphore for single-writer SQLite serialization (RFC-002 §5.2)
	sqliteLocks map[string]chan struct{}
}

func NewManager(storageDir, s3Bucket string, s3Client *s3.Client) *Manager {
	return &Manager{
		storageDir:  storageDir,
		s3Bucket:    s3Bucket,
		s3Client:    s3Client,
		procs:       make(map[string]*runningProc),
		startLocks:  make(map[string]chan struct{}),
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

func (m *Manager) acquireStartLock(ctx context.Context, appID string) (func(), error) {
	m.mu.Lock()
	sem, ok := m.startLocks[appID]
	if !ok {
		sem = make(chan struct{}, 1)
		m.startLocks[appID] = sem
	}
	m.mu.Unlock()

	select {
	case sem <- struct{}{}:
		return func() { <-sem }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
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
		proc.kill()
	}
}

// StopAll kills every running process and waits (bounded) for them to exit.
// The manager refuses to start new processes afterwards.
func (m *Manager) StopAll() {
	m.mu.Lock()
	m.closed = true
	procs := make([]*runningProc, 0, len(m.procs))
	for appID, p := range m.procs {
		procs = append(procs, p)
		delete(m.procs, appID)
	}
	m.mu.Unlock()

	for _, p := range procs {
		p.kill()
	}
	timeout := time.NewTimer(5 * time.Second)
	defer timeout.Stop()
	for _, p := range procs {
		select {
		case <-p.done:
		case <-timeout.C:
			return
		}
	}
}

// stopProc stops p and unregisters it only if it is still the current process for its app.
func (m *Manager) stopProc(p *runningProc) {
	m.mu.Lock()
	if cur, ok := m.procs[p.appID]; ok && cur == p {
		delete(m.procs, p.appID)
	}
	m.mu.Unlock()
	p.kill()
}

// currentPort returns the port of a live process for appID matching the given
// release and env stamp. Any stale process is returned for the caller to stop.
func (m *Manager) currentPort(appID, releaseID, stamp string) (port int, ok bool, stale *runningProc) {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, found := m.procs[appID]
	if !found {
		return 0, false, nil
	}
	if existing.releaseID == releaseID && existing.envStamp == stamp && existing.alive() {
		return existing.port, true, nil
	}
	delete(m.procs, appID)
	return 0, false, existing
}

// EnsureRunning returns the port of a running process for appID/releaseID,
// (re)starting it if it is not running, the release changed, or the app's
// config.json/secrets.json changed since it was started.
func (m *Manager) EnsureRunning(ctx context.Context, appID, releaseID string) (int, error) {
	appDir := filepath.Join(m.storageDir, "apps", appID)
	stamp := envStamp(appDir)
	if port, ok, err := m.peekPort(appID, releaseID, stamp); err != nil || ok {
		return port, err
	}

	release, err := m.acquireStartLock(ctx, appID)
	if err != nil {
		return 0, err
	}
	defer release()

	// Re-check under the start lock: another request may have started it.
	port, ok, stale := m.currentPort(appID, releaseID, stamp)
	if ok {
		return port, nil
	}
	if stale != nil {
		stale.kill()
	}
	return m.start(ctx, appID, releaseID, appDir, stamp)
}

func (m *Manager) peekPort(appID, releaseID, stamp string) (int, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return 0, false, errors.New("runtime manager is shut down")
	}
	if p, ok := m.procs[appID]; ok && p.releaseID == releaseID && p.envStamp == stamp && p.alive() {
		return p.port, true, nil
	}
	return 0, false, nil
}

func (m *Manager) start(ctx context.Context, appID, releaseID, appDir, stamp string) (int, error) {
	releaseDir := filepath.Join(appDir, "releases", releaseID)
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

	dataDir := filepath.Join(appDir, "data")
	logsDir := filepath.Join(appDir, "logs")
	_ = os.MkdirAll(dataDir, 0o755)
	_ = os.MkdirAll(logsDir, 0o755)

	config := loadStringMap(filepath.Join(appDir, "config.json"))
	secrets := loadStringMap(filepath.Join(appDir, "secrets.json"))

	procCtx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(procCtx, cmdName, cmdArgs...)
	cmd.Dir = releaseDir
	// Scrubbed allowlist env ONLY — never inherit IAP master/cron secrets or AWS task credentials!
	cmd.Env = buildChildEnv(map[string]string{
		"PATH":            os.Getenv("PATH"),
		"HOME":            dataDir,
		"PORT":            fmt.Sprint(port),
		"EASIER_DB_PATH":  filepath.Join(dataDir, "app.db"),
		"EASIER_DATA_DIR": dataDir,
		"EASIER_APP_ID":   appID,
	}, config, secrets)

	logs := openLogSink(filepath.Join(logsDir, "runtime.log"), newRedactor(secrets))
	cmd.Stdout = logs.Stream("stdout")
	cmd.Stderr = logs.Stream("stderr")
	// Bound Wait if a grandchild keeps the output pipes open after the app exits.
	cmd.WaitDelay = 5 * time.Second

	if err := cmd.Start(); err != nil {
		cancel()
		_ = logs.Close()
		return 0, fmt.Errorf("failed to start %s %v: %w", cmdName, cmdArgs, err)
	}

	rp := &runningProc{
		appID:     appID,
		releaseID: releaseID,
		envStamp:  stamp,
		port:      port,
		cmd:       cmd,
		cancel:    cancel,
		done:      make(chan struct{}),
	}

	go func() {
		_ = cmd.Wait()
		_ = logs.Close()
		close(rp.done)
		m.mu.Lock()
		if cur, ok := m.procs[appID]; ok && cur == rp {
			delete(m.procs, appID)
		}
		m.mu.Unlock()
	}()

	m.mu.Lock()
	closed := m.closed
	if !closed {
		m.procs[appID] = rp
	}
	m.mu.Unlock()
	if closed {
		rp.kill()
		return 0, errors.New("runtime manager is shut down")
	}

	if err := waitForPort(ctx, port, rp.done, 5*time.Second); err != nil {
		m.stopProc(rp)
		return 0, err
	}
	return port, nil
}

func (m *Manager) downloadReleaseFromS3(ctx context.Context, appID, releaseID, destDir string) error {
	prefix := fmt.Sprintf("apps/%s/releases/%s/", appID, releaseID)

	// Download into a temp sibling and rename into place, so a failed download
	// never leaves a partial directory that later looks like a complete release.
	parent := filepath.Dir(destDir)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return err
	}
	tmpDir, err := os.MkdirTemp(parent, "."+filepath.Base(destDir)+".tmp-")
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = os.RemoveAll(tmpDir)
		}
	}()

	count := 0
	pages := s3.NewListObjectsV2Paginator(m.s3Client, &s3.ListObjectsV2Input{
		Bucket: &m.s3Bucket,
		Prefix: &prefix,
	})
	for pages.HasMorePages() {
		page, err := pages.NextPage(ctx)
		if err != nil {
			return err
		}
		for _, obj := range page.Contents {
			if obj.Key == nil {
				continue
			}
			rel, ok := safeRelativeKey(*obj.Key, prefix)
			if !ok {
				continue
			}
			if err := m.downloadObject(ctx, *obj.Key, filepath.Join(tmpDir, rel)); err != nil {
				return err
			}
			count++
		}
	}
	if count == 0 {
		return fmt.Errorf("no objects found at s3://%s/%s", m.s3Bucket, prefix)
	}
	if err := os.Chmod(tmpDir, 0o755); err != nil {
		return err
	}
	if err := os.Rename(tmpDir, destDir); err != nil {
		// Another IAP instance sharing the volume may have placed it first.
		if _, statErr := os.Stat(destDir); statErr == nil {
			return nil
		}
		return err
	}
	committed = true
	return nil
}

func (m *Manager) downloadObject(ctx context.Context, key, targetPath string) error {
	out, err := m.s3Client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: &m.s3Bucket,
		Key:    &key,
	})
	if err != nil {
		return err
	}
	defer out.Body.Close()

	if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(targetPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, out.Body); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}

// safeRelativeKey maps an S3 key under prefix to a relative local path,
// rejecting directory markers, absolute paths and any ".." traversal.
func safeRelativeKey(key, prefix string) (string, bool) {
	rel := strings.TrimPrefix(key, prefix)
	if rel == "" || strings.HasSuffix(rel, "/") || strings.Contains(rel, "..") ||
		strings.HasPrefix(rel, "/") || filepath.IsAbs(rel) {
		return "", false
	}
	return filepath.FromSlash(rel), true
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

func waitForPort(ctx context.Context, port int, exited <-chan struct{}, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		select {
		case <-exited:
			return fmt.Errorf("app exited before binding port %d", port)
		default:
		}
		conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 150*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	return fmt.Errorf("app did not bind port %d within %v", port, timeout)
}

// reservedEnvKeys are set by the runtime and can never be overridden by app config or secrets.
var reservedEnvKeys = map[string]bool{
	"PATH":            true,
	"HOME":            true,
	"PORT":            true,
	"EASIER_DB_PATH":  true,
	"EASIER_DATA_DIR": true,
	"EASIER_APP_ID":   true,
}

// buildChildEnv merges config, then secrets (secrets win), then the reserved
// runtime vars, returning a deterministic KEY=VALUE list.
func buildChildEnv(reserved, config, secrets map[string]string) []string {
	merged := make(map[string]string, len(reserved)+len(config)+len(secrets))
	for _, src := range []map[string]string{config, secrets} {
		for k, v := range src {
			if reservedEnvKeys[k] || !validEnvEntry(k, v) {
				continue
			}
			merged[k] = v
		}
	}
	for k, v := range reserved {
		merged[k] = v
	}
	keys := make([]string, 0, len(merged))
	for k := range merged {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	env := make([]string, 0, len(keys))
	for _, k := range keys {
		env = append(env, k+"="+merged[k])
	}
	return env
}

func validEnvEntry(key, value string) bool {
	return key != "" && !strings.ContainsAny(key, "=\x00") && !strings.ContainsRune(value, 0)
}

// envStamp fingerprints the app's env files so a running process can be
// restarted when they change. A missing file has a distinct stamp.
func envStamp(appDir string) string {
	var b strings.Builder
	for _, name := range []string{"config.json", "secrets.json"} {
		if fi, err := os.Stat(filepath.Join(appDir, name)); err == nil {
			fmt.Fprintf(&b, "%s:%d:%d;", name, fi.ModTime().UnixNano(), fi.Size())
		} else {
			fmt.Fprintf(&b, "%s:-;", name)
		}
	}
	return b.String()
}

func loadStringMap(path string) map[string]string {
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
