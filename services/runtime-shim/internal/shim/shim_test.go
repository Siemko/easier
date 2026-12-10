package shim

import (
	"bytes"
	"os"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/Siemko/easier/services/runtime-shim/internal/redact"
)

// syncBuffer is a bytes.Buffer safe to read while the shim writes to it.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

const secret = "sk_live_supersecret12345"

func env(extra ...string) []string {
	return append([]string{"PATH=" + os.Getenv("PATH"), "STRIPE_KEY=" + secret, "EASIER_REDACT_KEYS=STRIPE_KEY,MISSING"}, extra...)
}

func run(t *testing.T, script, stdin string) (int, string, string) {
	t.Helper()
	var stdout, stderr syncBuffer
	code := Run([]string{"sh", "-c", script}, env(), strings.NewReader(stdin), &stdout, &stderr, make(chan os.Signal))
	return code, stdout.String(), stderr.String()
}

func TestRedactsStdoutAndStderrAndKeepsExitCode(t *testing.T) {
	code, out, errOut := run(t, `echo "key=$STRIPE_KEY"; echo "err $STRIPE_KEY" >&2; printf 'tail %s' "$STRIPE_KEY"; exit 3`, "")
	if code != 3 {
		t.Fatalf("exit code = %d, want 3", code)
	}
	for _, s := range []string{out, errOut} {
		if strings.Contains(s, secret) {
			t.Fatalf("secret leaked: %q", s)
		}
	}
	if out != "key=[REDACTED:STRIPE_KEY]\ntail [REDACTED:STRIPE_KEY]" {
		t.Fatalf("stdout = %q", out)
	}
	if errOut != "err [REDACTED:STRIPE_KEY]\n" {
		t.Fatalf("stderr = %q", errOut)
	}
}

func TestPassesStdinThrough(t *testing.T) {
	code, out, _ := run(t, "cat", "hello "+secret+"\n")
	if code != 0 || out != "hello [REDACTED:STRIPE_KEY]\n" {
		t.Fatalf("code=%d stdout=%q", code, out)
	}
}

func TestForwardsSignalsToTheChild(t *testing.T) {
	var stdout, stderr syncBuffer
	signals := make(chan os.Signal, 1)
	result := make(chan int, 1)
	go func() {
		script := `trap 'echo got-term; exit 7' TERM; echo ready; while :; do sleep 0.05; done`
		result <- Run([]string{"sh", "-c", script}, env(), strings.NewReader(""), &stdout, &stderr, signals)
	}()
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(stdout.String(), "ready") {
		if time.Now().After(deadline) {
			t.Fatal("child never became ready")
		}
		time.Sleep(10 * time.Millisecond)
	}
	signals <- syscall.SIGTERM
	select {
	case code := <-result:
		if code != 7 || !strings.Contains(stdout.String(), "got-term") {
			t.Fatalf("code=%d stdout=%q", code, stdout.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("shim did not exit after SIGTERM")
	}
}

func TestReportsDeathBySignalAs128PlusSignal(t *testing.T) {
	if code, _, _ := run(t, `kill -TERM $$`, ""); code != 128+int(syscall.SIGTERM) {
		t.Fatalf("exit code = %d", code)
	}
}

func TestUnstartableCommandExits127WithoutLeakingTheKeyList(t *testing.T) {
	var stdout, stderr syncBuffer
	code := Run([]string{"/nonexistent/app"}, env(), strings.NewReader(""), &stdout, &stderr, make(chan os.Signal))
	if code != 127 {
		t.Fatalf("exit code = %d", code)
	}
	if strings.Contains(stderr.String(), "STRIPE_KEY") || strings.Contains(stderr.String(), secret) {
		t.Fatalf("stderr mentions secrets: %q", stderr.String())
	}
}

func TestSecretsFromEnv(t *testing.T) {
	got := SecretsFromEnv([]string{"A=alpha-secret", "B=beta=with=equals", "C=not-listed", "EASIER_REDACT_KEYS=A, B,,MISSING"})
	if len(got) != 2 || got["A"] != "alpha-secret" || got["B"] != "beta=with=equals" {
		t.Fatalf("got %v", got)
	}
}

func TestLineWriterSplitsVeryLongLines(t *testing.T) {
	var out bytes.Buffer
	w := &lineWriter{out: &out}
	chunk := strings.Repeat("x", maxLine)
	if _, err := w.Write([]byte(chunk + "y")); err != nil {
		t.Fatal(err)
	}
	if out.Len() != maxLine+1 {
		t.Fatalf("buffered %d bytes past the limit", maxLine+1-out.Len())
	}
	w.Flush()
}

// A secret straddling the forced split of a line longer than maxLine is still redacted, however the output arrives.
func TestLineWriterRedactsSecretsStraddlingTheForcedSplit(t *testing.T) {
	r := redact.New(map[string]string{"STRIPE_KEY": secret})
	for _, offset := range []int{1, 5, len(secret) - 1} {
		for _, chunkSize := range []int{maxLine + 64, 64 << 10, 4096} {
			var out bytes.Buffer
			w := &lineWriter{out: &out, r: r}
			line := []byte(strings.Repeat("x", maxLine-offset) + secret + " tail\n")
			for len(line) > 0 {
				n := min(chunkSize, len(line))
				if _, err := w.Write(line[:n]); err != nil {
					t.Fatal(err)
				}
				line = line[n:]
			}
			w.Flush()
			got := out.String()
			if strings.Contains(got, secret[:len(secret)/2]) || strings.Contains(got, secret[len(secret)/2:]) {
				t.Fatalf("offset %d, chunks of %d: part of the secret leaked", offset, chunkSize)
			}
			if !strings.HasSuffix(got, "[REDACTED:STRIPE_KEY] tail\n") || len(got) != maxLine-offset+len("[REDACTED:STRIPE_KEY] tail\n") {
				t.Fatalf("offset %d, chunks of %d: unexpected output tail %q", offset, chunkSize, got[max(0, len(got)-40):])
			}
		}
	}
}
