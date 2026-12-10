// Command runtime-shim runs an app and redacts its secrets from its logs:
//
//	runtime-shim -- <command> [args...]
//
// The values of the variables named in EASIER_REDACT_KEYS are removed from the child's stdout/stderr.
package main

import (
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/Siemko/easier/services/runtime-shim/internal/shim"
)

func main() {
	args := os.Args[1:]
	if len(args) > 0 && args[0] == "--" {
		args = args[1:]
	}
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: runtime-shim -- <command> [args...]")
		os.Exit(2)
	}
	signals := make(chan os.Signal, 4)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	os.Exit(shim.Run(args, os.Environ(), os.Stdin, os.Stdout, os.Stderr, signals))
}
