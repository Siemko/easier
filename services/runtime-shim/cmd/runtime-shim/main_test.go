package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// fakePython puts a `python` on PATH so LookPath finds it.
func fakePython(t *testing.T) string {
	t.Helper()
	bin := t.TempDir()
	py := filepath.Join(bin, "python")
	if err := os.WriteFile(py, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	return py
}

func TestStartPythonExecsTheDetectedServer(t *testing.T) {
	py := fakePython(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "main.py"), []byte("from flask import Flask\nweb = Flask(__name__)\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var gotPath string
	var gotArgv, gotEnv []string
	var stderr bytes.Buffer
	env := []string{"PORT=9090", "X=1"}
	code := startPython([]string{dir}, env, &stderr, func(path string, argv, e []string) error {
		gotPath, gotArgv, gotEnv = path, argv, e
		return nil
	})
	if code != 0 {
		t.Fatalf("code = %d", code)
	}
	if gotPath != py {
		t.Errorf("path = %q, want %q", gotPath, py)
	}
	want := []string{
		"python", "-m", "gunicorn", "main:web", "--bind", "0.0.0.0:9090", "--worker-tmp-dir", "/tmp",
		"--threads", "8", "--timeout", "120", "--access-logfile", "-",
	}
	if !reflect.DeepEqual(gotArgv, want) {
		t.Errorf("argv = %q, want %q", gotArgv, want)
	}
	if !reflect.DeepEqual(gotEnv, env) {
		t.Errorf("env = %q", gotEnv)
	}
	line := stderr.String()
	if strings.Count(line, "\n") != 1 || !strings.Contains(line, "Flask in main.py") || !strings.HasPrefix(line, "runtime-shim start-python: ") {
		t.Errorf("stderr = %q, want one line saying what was chosen and why", line)
	}
}

func TestStartPythonDefaultsPortAndDirectory(t *testing.T) {
	fakePython(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "app.py"), []byte("print('hi')\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)
	var gotArgv []string
	code := startPython(nil, nil, &bytes.Buffer{}, func(_ string, argv, _ []string) error {
		gotArgv = argv
		return nil
	})
	if code != 0 || !reflect.DeepEqual(gotArgv, []string{"python", "app.py"}) {
		t.Fatalf("code=%d argv=%q", code, gotArgv)
	}
}

func TestStartPythonReportsMissingPythonAndFailedExec(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	var stderr bytes.Buffer
	if code := startPython([]string{t.TempDir()}, nil, &stderr, func(string, []string, []string) error {
		t.Fatal("exec called without python")
		return nil
	}); code != 127 || !strings.Contains(stderr.String(), "python") {
		t.Fatalf("code=%d stderr=%q", code, stderr.String())
	}

	fakePython(t)
	stderr.Reset()
	if code := startPython([]string{t.TempDir()}, nil, &stderr, func(string, []string, []string) error {
		return errors.New("exec format error")
	}); code != 126 || !strings.Contains(stderr.String(), "exec format error") {
		t.Fatalf("code=%d stderr=%q", code, stderr.String())
	}
}
