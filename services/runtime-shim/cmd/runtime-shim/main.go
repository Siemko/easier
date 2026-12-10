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
//	runtime-shim version
package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/Siemko/easier/services/runtime-shim/internal/health"
	"github.com/Siemko/easier/services/runtime-shim/internal/proxy"
	"github.com/Siemko/easier/services/runtime-shim/internal/shim"
)

// Version is the shim's release; the control plane refuses container deploys of images wrapped with < 0.2.0.
const Version = "0.2.0"

func main() {
	args := os.Args[1:]
	if len(args) > 0 {
		switch args[0] {
		case "proxy":
			os.Exit(runProxy())
		case "healthcheck":
			os.Exit(runHealthcheck(args[1:]))
		case "version":
			fmt.Println(Version)
			return
		case "--":
			args = args[1:]
		}
	}
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: runtime-shim -- <command> [args...] | proxy | healthcheck [--proxy] | version")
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
