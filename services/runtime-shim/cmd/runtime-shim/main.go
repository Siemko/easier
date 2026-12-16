// Command runtime-shim runs an app and redacts its secrets from its logs:
//
//	runtime-shim -- <command> [args...]
//
// The values of the variables named in EASIER_REDACT_KEYS are removed from the child's stdout/stderr. With
// EASIER_WRITER_LOCK set, the app only runs while this process holds the data directory's writer lock.
//
// Container apps' tasks also use:
//
//	runtime-shim proxy                  the sidecar in front of the app (listens on :8088)
//	runtime-shim healthcheck [--proxy]  container health checks (the app on $PORT, or the sidecar)
//	runtime-shim start-python [dir]     the generated Python image's command: detect the app in dir (default .) and exec
//	                                    it on $PORT: the entry script run as __main__ by an embedded launcher when it has
//	                                    start-up code, else uvicorn, gunicorn, streamlit run, or python <file>
//	runtime-shim version
//
// In the `--` form the shim also watches the app: one that listens on a single port other than $PORT (a hard-coded
// app.listen(3000)) is reached through a forwarder on $PORT, unless EASIER_PORT_FORWARD=0. An app that fails soon after
// the forwarder took $PORT (it bound $PORT late) is started once more with forwarding off.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/Siemko/easier/services/runtime-shim/internal/health"
	"github.com/Siemko/easier/services/runtime-shim/internal/proxy"
	"github.com/Siemko/easier/services/runtime-shim/internal/pystart"
	"github.com/Siemko/easier/services/runtime-shim/internal/shim"
)

// Version is the shim's release; the control plane refuses container deploys of images wrapped with < 0.2.0.
// 0.3.0 added start-python and the $PORT forwarder; 0.3.1 reaps the app's orphans when the shim is PID 1; 0.3.2 finds a framework imported after a `;`.
const Version = "0.3.2"

func main() {
	args := os.Args[1:]
	if len(args) > 0 {
		switch args[0] {
		case "proxy":
			os.Exit(runProxy())
		case "healthcheck":
			os.Exit(runHealthcheck(args[1:]))
		case "start-python":
			os.Exit(startPython(args[1:], os.Environ(), os.Stderr, syscall.Exec, runProbe))
		case "version":
			fmt.Println(Version)
			return
		case "--":
			args = args[1:]
		}
	}
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: runtime-shim -- <command> [args...] | proxy | healthcheck [--proxy] | start-python [dir] | version")
		os.Exit(2)
	}
	signals := make(chan os.Signal, 4)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	os.Exit(shim.Run(args, os.Environ(), os.Stdin, os.Stdout, os.Stderr, signals))
}

func runProxy() int {
	cfg, err := proxy.ConfigFromEnv()
	if err != nil {
		fmt.Fprintf(os.Stderr, "runtime-shim proxy: %v\n", err)
		return 2
	}
	addr := ":" + envOr("EASIER_PROXY_PORT", "8088")
	srv := proxy.NewServer(addr, cfg)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	go func() {
		<-ctx.Done()
		// ECS stops the app first; give requests still in flight the rest of the stop timeout.
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "runtime-shim proxy: %v\n", err)
		return 1
	}
	fmt.Fprintf(os.Stderr, "runtime-shim %s proxy: listening on %s for app %s, forwarding to %s\n", Version, ln.Addr(), cfg.AppID, cfg.Upstream)
	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintf(os.Stderr, "runtime-shim proxy: %v\n", err)
		return 1
	}
	return 0
}

func runHealthcheck(args []string) int {
	url := "http://127.0.0.1:" + envOr("PORT", "8080") + "/"
	requireOK := false
	if len(args) > 0 && args[0] == "--proxy" {
		url = "http://127.0.0.1:" + envOr("EASIER_PROXY_PORT", "8088") + proxy.HealthPath
		requireOK = true
	}
	if err := health.Check(url, requireOK, 4*time.Second); err != nil {
		fmt.Fprintf(os.Stderr, "unhealthy: %v\n", err)
		return 1
	}
	return 0
}

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

// withGradioEnv tells Gradio where to listen: `demo.launch()` with no arguments binds 127.0.0.1:7860 otherwise, and
// needs no forwarder (or settle) when it reads these. A value the app's environment already sets is the app's own.
func withGradioEnv(environ []string, port string) []string {
	out := append([]string(nil), environ...)
	for _, kv := range []struct{ key, value string }{{"GRADIO_SERVER_NAME", "0.0.0.0"}, {"GRADIO_SERVER_PORT", port}} {
		set := false
		for _, e := range environ {
			if strings.HasPrefix(e, kv.key+"=") {
				set = true
			}
		}
		if !set {
			out = append(out, kv.key+"="+kv.value)
		}
	}
	return out
}

// runProbe runs argv and returns what it printed; it fails when the command can't run or exits non-zero (for
// `python -m gunicorn --help`: gunicorn is not installed).
func runProbe(argv []string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, argv[0], argv[1:]...).CombinedOutput()
	return string(out), err
}

// startPython detects how to run the Python app in the directory args names (default: the working directory), says
// what it chose on stderr, and replaces this process with it. execFn is syscall.Exec; probe runs a command and
// returns its output (see runProbe). It returns only when it couldn't exec.
//
// The server a plan names (uvicorn, gunicorn) may not be installed: the image's install step and the detection read
// the same files separately. Then the plan's fallback runs instead, and options newer than some pinned versions
// (gunicorn's --no-control-socket) are only passed when the installed one lists them.
func startPython(args, environ []string, stderr io.Writer, execFn func(path string, argv, env []string) error, probe func(argv []string) (string, error)) int {
	dir := "."
	if len(args) > 0 {
		dir = args[0]
	}
	port := "8080"
	for _, kv := range environ {
		if v, ok := strings.CutPrefix(kv, "PORT="); ok && v != "" {
			port = v
		}
	}
	environ = withGradioEnv(environ, port)
	plan := pystart.Detect(dir, port)
	for plan.Needs != "" {
		out, err := probe([]string{"python", "-m", plan.Needs, "--help"})
		if err == nil {
			for _, flag := range plan.Flags {
				if strings.Contains(out, flag) {
					plan.Argv = append(plan.Argv, flag)
				}
			}
			break
		}
		if plan.Fallback == nil {
			break
		}
		fmt.Fprintf(stderr, "runtime-shim start-python: %s can't be run (%v), falling back\n", plan.Needs, err)
		plan = *plan.Fallback
	}
	fmt.Fprintf(stderr, "runtime-shim start-python: %s: %s\n", plan.Display(), plan.Reason)
	path, err := exec.LookPath(plan.Argv[0])
	if err != nil {
		fmt.Fprintf(stderr, "runtime-shim start-python: %v\n", err)
		return 127
	}
	if err := execFn(path, plan.Argv, environ); err != nil {
		fmt.Fprintf(stderr, "runtime-shim start-python: cannot start %s: %v\n", path, err)
		return 126
	}
	return 0
}
