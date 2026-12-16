package pystart

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func gunicorn(spec string) []string {
	return []string{
		"python", "-m", "gunicorn", spec, "--bind", "0.0.0.0:8080", "--worker-tmp-dir", "/tmp",
		"--threads", "8", "--timeout", "120", "--access-logfile", "-",
	}
}

func uvicorn(spec string) []string {
	return []string{"python", "-m", "uvicorn", spec, "--host", "0.0.0.0", "--port", "8080"}
}

func streamlitArgv(file string) []string {
	return []string{
		"python", "-m", "streamlit", "run", file, "--server.port", "8080", "--server.address", "0.0.0.0",
		"--server.headless", "true", "--browser.gatherUsageStats", "false",
	}
}

func TestDetect(t *testing.T) {
	tests := []struct {
		name  string
		files map[string]string
		port  string
		want  []string
		kind  Kind
		// reason is a fragment the logged reason must contain.
		reason string
	}{
		{
			name: "fastapi in app.py",
			files: map[string]string{
				"requirements.txt": "fastapi==0.115.0\n",
				"app.py":           "from fastapi import FastAPI\n\napp = FastAPI()\n",
			},
			want: uvicorn("app:app"), kind: ASGI, reason: "FastAPI in app.py",
		},
		{
			name: "fastapi in main.py with another variable name and annotation",
			files: map[string]string{
				"requirements.txt": "fastapi\nuvicorn[standard]\n",
				"main.py":          "import fastapi\n\napi_server: fastapi.FastAPI = fastapi.FastAPI(title='x')\n",
			},
			want: uvicorn("main:api_server"), kind: ASGI,
		},
		{
			name: "fastapi in app/main.py",
			files: map[string]string{
				"requirements.txt": "fastapi\n",
				"app/main.py":      "from fastapi import FastAPI\napp = FastAPI()\n",
			},
			want: uvicorn("app.main:app"), kind: ASGI,
		},
		{
			name: "starlette in an unusual file name",
			files: map[string]string{
				"requirements.txt": "starlette\n",
				"web.py":           "from starlette.applications import Starlette\napp = Starlette(routes=[])\n",
			},
			want: uvicorn("web:app"), kind: ASGI,
		},
		{
			name: "quart",
			files: map[string]string{
				"app.py": "from quart import Quart\napp = Quart(__name__)\n",
			},
			want: uvicorn("app:app"), kind: ASGI,
		},
		{
			name: "flask with app.run in a main block is served by gunicorn",
			files: map[string]string{
				"requirements.txt": "Flask>=3\n",
				"app.py": `from flask import Flask
app = Flask(__name__)

@app.route("/")
def index():
    return "hi"

if __name__ == "__main__":
    app.run(port=5000, debug=True)
`,
			},
			want: gunicorn("app:app"), kind: WSGI, reason: "__main__ block is not run",
		},
		{
			name: "flask object named server in server.py, app.py has no app",
			files: map[string]string{
				"app.py":    "print('helper')\n",
				"server.py": "import flask\nserver = flask.Flask(__name__)\n",
			},
			want: gunicorn("server:server"), kind: WSGI,
		},
		{
			name: "app.py wins over main.py when both define an app",
			files: map[string]string{
				"main.py": "from flask import Flask\nother = Flask(__name__)\n",
				"app.py":  "from flask import Flask\napp = Flask(__name__)\n",
			},
			want: gunicorn("app:app"), kind: WSGI,
		},
		{
			name: "file that defines the app beats a priority file that does not",
			files: map[string]string{
				"requirements.txt": "flask\n",
				"app.py":           "from helpers import x\nprint(x)\n",
				"main.py":          "from flask import Flask\napp = Flask(__name__)\n",
			},
			want: gunicorn("main:app"), kind: WSGI,
		},
		{
			name: "other top-level file is found",
			files: map[string]string{
				"hello.py": "from flask import Flask\napp = Flask(__name__)\n",
			},
			want: gunicorn("hello:app"), kind: WSGI,
		},
		{
			name: "tests and setup are never entry files",
			files: map[string]string{
				"test_app.py": "from flask import Flask\napp = Flask(__name__)\n",
				"setup.py":    "from flask import Flask\napp = Flask(__name__)\n",
			},
			want: []string{"python", "app.py"}, kind: Script,
		},
		{
			name: "file name that is not a module name is skipped",
			files: map[string]string{
				"my-app.py": "from flask import Flask\napp = Flask(__name__)\n",
			},
			want: []string{"python", "my-app.py"}, kind: Script,
		},
		{
			name: "flask factory",
			files: map[string]string{
				"app.py": "from flask import Flask\n\ndef create_app(config=None):\n    return Flask(__name__)\n",
			},
			want: gunicorn("app:create_app()"), kind: WSGI, reason: "factory create_app()",
		},
		{
			name: "fastapi factory uses --factory",
			files: map[string]string{
				"main.py": "from fastapi import FastAPI\n\ndef create_app():\n    return FastAPI()\n",
			},
			want: []string{"python", "-m", "uvicorn", "--factory", "main:create_app", "--host", "0.0.0.0", "--port", "8080"}, kind: ASGI,
		},
		{
			name: "factory that needs arguments is not called",
			files: map[string]string{
				"app.py": "from flask import Flask\n\ndef create_app(config_name):\n    return Flask(__name__)\n",
			},
			want: []string{"python", "app.py"}, kind: Script,
		},
		{
			name: "django project wsgi module",
			files: map[string]string{
				"requirements.txt":   "Django==5.0\n",
				"manage.py":          "import django\n",
				"mysite/__init__.py": "",
				"mysite/wsgi.py":     "import os\nfrom django.core.wsgi import get_wsgi_application\napplication = get_wsgi_application()\n",
			},
			want: gunicorn("mysite.wsgi:application"), kind: WSGI, reason: "Django",
		},
		{
			name: "top-level wsgi.py that wraps django",
			files: map[string]string{
				"wsgi.py": "from django.core.wsgi import get_wsgi_application\napplication = get_wsgi_application()\n",
			},
			want: gunicorn("wsgi:application"), kind: WSGI,
		},
		{
			name: "dash exposes a flask server",
			files: map[string]string{
				"requirements.txt": "dash\n",
				"app.py":           "import dash\napp = dash.Dash(__name__)\nserver = app.server\n",
			},
			want: gunicorn("app:server"), kind: WSGI,
		},
		{
			name: "streamlit",
			files: map[string]string{
				"requirements.txt": "streamlit\npandas\n",
				"app.py":           "import streamlit as st\nst.write('hi')\n",
			},
			want: streamlitArgv("app.py"), kind: Streamlit,
		},
		{
			name: "streamlit in another file",
			files: map[string]string{
				"requirements.txt": "streamlit\n",
				"dashboard.py":     "from streamlit import title\n",
			},
			want: streamlitArgv("dashboard.py"), kind: Streamlit,
		},
		{
			name: "streamlit declared but entry file only imports pages",
			files: map[string]string{
				"requirements.txt": "streamlit\n",
				"Home.py":          "import pages\n",
			},
			want: streamlitArgv("Home.py"), kind: Streamlit, reason: "dependency",
		},
		{
			name: "streamlit declared in pyproject",
			files: map[string]string{
				"pyproject.toml": "[project]\nname = \"x\"\ndependencies = [\"streamlit>=1.30\"]\n",
				"app.py":         "print('x')\n",
			},
			want: streamlitArgv("app.py"), kind: Streamlit,
		},
		{
			name: "fastapi declared, app built by an unknown call",
			files: map[string]string{
				"requirements.txt": "fastapi\n",
				"main.py":          "from x import build\napp = build()\n",
			},
			want: uvicorn("main:app"), kind: ASGI,
		},
		{
			name: "flask declared in pyproject, app built by an unknown call",
			files: map[string]string{
				"pyproject.toml": "[tool.poetry.dependencies]\npython = \"^3.12\"\nflask = \"^3.0\"\n",
				"app.py":         "from x import build\napp = build()\n",
			},
			want: gunicorn("app:app"), kind: WSGI,
		},
		{
			name: "plain script with its own server",
			files: map[string]string{
				"app.py": "import http.server\nhttp.server.test(port=8080)\n",
			},
			want: []string{"python", "app.py"}, kind: Script,
		},
		{
			name: "script that is not app.py",
			files: map[string]string{
				"main.py": "print('x')\n",
			},
			want: []string{"python", "main.py"}, kind: Script,
		},
		{
			name:  "empty directory",
			files: map[string]string{},
			want:  []string{"python", "app.py"}, kind: Script,
		},
		{
			name: "port is passed on",
			files: map[string]string{
				"app.py": "from fastapi import FastAPI\napp = FastAPI()\n",
			},
			port: "9000",
			want: []string{"python", "-m", "uvicorn", "app:app", "--host", "0.0.0.0", "--port", "9000"}, kind: ASGI,
		},
		{
			name: "invalid port falls back to 8080",
			files: map[string]string{
				"app.py": "from fastapi import FastAPI\napp = FastAPI()\n",
			},
			port: "x; rm -rf /",
			want: uvicorn("app:app"), kind: ASGI,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			for name, content := range tc.files {
				p := filepath.Join(dir, filepath.FromSlash(name))
				if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			port := tc.port
			if port == "" {
				port = "8080"
			}
			got := Detect(dir, port)
			if !reflect.DeepEqual(got.Argv, tc.want) {
				t.Errorf("argv = %q\nwant   %q\nreason: %s", got.Argv, tc.want, got.Reason)
			}
			if got.Kind != tc.kind {
				t.Errorf("kind = %q, want %q", got.Kind, tc.kind)
			}
			if got.Reason == "" || strings.Contains(got.Reason, "\n") {
				t.Errorf("reason must be one non-empty line: %q", got.Reason)
			}
			if tc.reason != "" && !strings.Contains(got.Reason, tc.reason) {
				t.Errorf("reason = %q, want it to contain %q", got.Reason, tc.reason)
			}
		})
	}
}

func TestDetectMissingDirectory(t *testing.T) {
	got := Detect(filepath.Join(t.TempDir(), "nope"), "8080")
	if !reflect.DeepEqual(got.Argv, []string{"python", "app.py"}) || got.Kind != Script {
		t.Fatalf("got %+v", got)
	}
}

func TestDetectIgnoresHugeFiles(t *testing.T) {
	dir := t.TempDir()
	big := "from flask import Flask\napp = Flask(__name__)\n" + strings.Repeat("#", maxSource)
	if err := os.WriteFile(filepath.Join(dir, "app.py"), []byte(big), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := Detect(dir, "8080"); got.Kind != Script {
		t.Fatalf("got %+v", got)
	}
}

func TestReadDeps(t *testing.T) {
	dir := t.TempDir()
	req := "# comment\n-r other.txt\nFastAPI[all]==0.1  # trailing\nuvicorn>=0.3\nSome_Package.name~=1\n\n-e .\n"
	if err := os.WriteFile(filepath.Join(dir, "requirements.txt"), []byte(req), 0o644); err != nil {
		t.Fatal(err)
	}
	deps := readDeps(dir)
	for _, want := range []string{"fastapi", "uvicorn", "some-package-name"} {
		if !deps[want] {
			t.Errorf("missing %q in %v", want, deps)
		}
	}
	if deps["comment"] || deps["r"] || deps["e"] {
		t.Errorf("comments/options leaked into %v", deps)
	}
}

func TestFactoryNeedsNoArgs(t *testing.T) {
	for params, want := range map[string]bool{
		"": true, "config=None": true, "*args, **kwargs": true, "a, b=1": false, "name": false, " ": true,
	} {
		if got := factoryNeedsNoArgs(params); got != want {
			t.Errorf("factoryNeedsNoArgs(%q) = %v, want %v", params, got, want)
		}
	}
}
