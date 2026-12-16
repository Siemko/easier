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

// helpOutput is a probe for a server module that is installed and prints help (with the given extra text).
func helpOutput(help string) func([]string) (string, error) {
	return func([]string) (string, error) { return help, nil }
}

func notInstalled([]string) (string, error) { return "", errors.New("exit status 1") }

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
	}, helpOutput("usage: gunicorn\n  --no-control-socket  Disable control socket.\n"))
	if code != 0 {
		t.Fatalf("code = %d", code)
	}
	if gotPath != py {
		t.Errorf("path = %q, want %q", gotPath, py)
	}
	want := []string{
		"python", "-m", "gunicorn", "main:web", "--bind", "0.0.0.0:9090", "--worker-tmp-dir", "/tmp",
		"--threads", "8", "--timeout", "120", "--access-logfile", "-", "--no-control-socket",
	}
	if !reflect.DeepEqual(gotArgv, want) {
		t.Errorf("argv = %q, want %q", gotArgv, want)
	}
	if wantEnv := append(append([]string(nil), env...), "GRADIO_SERVER_NAME=0.0.0.0", "GRADIO_SERVER_PORT=9090"); !reflect.DeepEqual(gotEnv, wantEnv) {
		t.Errorf("env = %q, want %q", gotEnv, wantEnv)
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
	}, notInstalled)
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
	}, notInstalled); code != 127 || !strings.Contains(stderr.String(), "python") {
		t.Fatalf("code=%d stderr=%q", code, stderr.String())
	}

	fakePython(t)
	stderr.Reset()
	if code := startPython([]string{t.TempDir()}, nil, &stderr, func(string, []string, []string) error {
		return errors.New("exec format error")
	}, notInstalled); code != 126 || !strings.Contains(stderr.String(), "exec format error") {
		t.Fatalf("code=%d stderr=%q", code, stderr.String())
	}
}

// run is startPython with a flask or fastapi app in dir and the given probe; it returns the exec'd argv and stderr.
func runDetected(t *testing.T, source string, probe func([]string) (string, error)) ([]string, string) {
	t.Helper()
	fakePython(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "app.py"), []byte(source), 0o644); err != nil {
		t.Fatal(err)
	}
	var argv []string
	var stderr bytes.Buffer
	if code := startPython([]string{dir}, []string{"PORT=8080"}, &stderr, func(_ string, a, _ []string) error {
		argv = a
		return nil
	}, probe); code != 0 {
		t.Fatalf("code = %d: %s", code, stderr.String())
	}
	return argv, stderr.String()
}

const flaskApp = "from flask import Flask\napp = Flask(__name__)\n"

func TestStartPythonDoesNotPassFlagsAnOlderGunicornLacks(t *testing.T) {
	argv, _ := runDetected(t, flaskApp, helpOutput("usage: gunicorn [OPTIONS]\n  --threads INT\n"))
	if argv[len(argv)-1] != "-" || argv[2] != "gunicorn" {
		t.Fatalf("argv = %q", argv)
	}
}

func TestStartPythonFallsBackToTheLauncherWhenGunicornIsMissing(t *testing.T) {
	var probed []string
	argv, stderr := runDetected(t, flaskApp, func(a []string) (string, error) {
		probed = a
		return "", errors.New("No module named gunicorn")
	})
	if !reflect.DeepEqual(probed, []string{"python", "-m", "gunicorn", "--help"}) {
		t.Errorf("probed %q", probed)
	}
	if len(argv) != 6 || argv[1] != "-c" || !strings.Contains(argv[2], "_PostImportFinder") || argv[3] != "app.py" || argv[4] != "app" || argv[5] != "wsgi" {
		t.Fatalf("argv = %.80q", argv)
	}
	if !strings.Contains(stderr, "gunicorn can't be run") || strings.Contains(stderr, "_PostImportFinder") || strings.Count(stderr, "\n") != 2 {
		t.Errorf("stderr = %q", stderr)
	}
}

func TestStartPythonRunsTheScriptWhenUvicornIsMissing(t *testing.T) {
	argv, _ := runDetected(t, "from fastapi import FastAPI\napp = FastAPI()\n", notInstalled)
	if !reflect.DeepEqual(argv, []string{"python", "app.py"}) {
		t.Fatalf("argv = %q", argv)
	}
}

func TestStartPythonLauncherPlanSkipsTheProbe(t *testing.T) {
	argv, _ := runDetected(t, flaskApp+"if __name__ == '__main__':\n    app.run()\n", func([]string) (string, error) {
		t.Fatal("probed for a server the launcher plan doesn't use")
		return "", nil
	})
	if argv[1] != "-c" {
		t.Fatalf("argv = %.80q", argv)
	}
}

// Gradio's demo.launch() binds 127.0.0.1:7860 unless told otherwise: the environment tells it, for every plan.
func TestStartPythonPointsGradioAtPort(t *testing.T) {
	fakePython(t)
	for name, source := range map[string]string{
		"launcher plan": "import gradio as gr\ndemo = gr.Interface(fn=len, inputs='text', outputs='text')\ndemo.launch()\n",
		"gunicorn plan": "from flask import Flask\napp = Flask(__name__)\n",
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "app.py"), []byte(source), 0o644); err != nil {
				t.Fatal(err)
			}
			var gotEnv []string
			startPython([]string{dir}, []string{"PORT=8123"}, &bytes.Buffer{}, func(_ string, _, e []string) error {
				gotEnv = e
				return nil
			}, helpOutput(""))
			joined := strings.Join(gotEnv, "\n")
			if !strings.Contains(joined, "GRADIO_SERVER_NAME=0.0.0.0") || !strings.Contains(joined, "GRADIO_SERVER_PORT=8123") {
				t.Fatalf("env = %q", gotEnv)
			}
		})
	}
	// Values the app set itself are kept.
	var gotEnv []string
	startPython([]string{t.TempDir()}, []string{"PORT=8123", "GRADIO_SERVER_PORT=7000", "GRADIO_SERVER_NAME=::"}, &bytes.Buffer{}, func(_ string, _, e []string) error {
		gotEnv = e
		return nil
	}, notInstalled)
	if joined := strings.Join(gotEnv, " "); strings.Count(joined, "GRADIO_SERVER_PORT") != 1 || strings.Count(joined, "GRADIO_SERVER_NAME") != 1 || !strings.Contains(joined, "GRADIO_SERVER_PORT=7000") {
		t.Fatalf("env = %q", gotEnv)
	}
}
