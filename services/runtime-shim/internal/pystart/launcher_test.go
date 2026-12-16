package pystart

import (
	"bufio"
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// These tests run the real launcher with python3 against stand-ins for the server libraries (flask, werkzeug,
// waitress, uvicorn, flask_socketio) that have the same call shapes as the real ones and print what they were given.
// They skip when python3 isn't installed.

var stubs = map[string]string{
	"werkzeug/__init__.py": "",
	"werkzeug/serving.py": `
def run_simple(hostname, port, application, *args, **kwargs):
    print("STUB werkzeug.run_simple", hostname, port, sorted(kwargs))
`,
	"flask/__init__.py": "from .app import Flask\n",
	"flask/app.py": `
class Flask:
    def __init__(self, name):
        self.name = name

    def run(self, host=None, port=None, debug=None, load_dotenv=True, **options):
        print("ORIGINAL Flask.run reached", host, port, debug)
`,
	"flask/cli.py": `
def load_dotenv():
    print("STUB load_dotenv")
`,
	"flask/helpers.py": `
def get_load_dotenv(default=True):
    return default
`,
	"waitress/__init__.py": `
import os, time

def serve(app, **kwargs):
    print("STUB waitress.serve", kwargs.get("host"), kwargs.get("port"), kwargs.get("threads"), flush=True)
    try:
        time.sleep(float(os.environ.get("STUB_WAIT", "0")))
    except SystemExit:
        print("STUB drained", flush=True)
        raise
`,
	"uvicorn/__init__.py": "from uvicorn.main import run\n",
	"uvicorn/main.py": `
def run(app, **kwargs):
    print("STUB uvicorn.run", app, sorted(kwargs.items()))
`,
	"flask_socketio/__init__.py": `
class SocketIO:
    def __init__(self, app=None, **kwargs):
        pass

    def run(self, app, host=None, port=None, **kwargs):
        print("STUB SocketIO.run", host, port, sorted(kwargs.items()))
`,
}

type launched struct {
	code   int
	stdout string
	stderr string
}

func python(t *testing.T) string {
	t.Helper()
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("no python3")
	}
	return py
}

func writeTree(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for name, content := range files {
		p := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func launcherCmd(t *testing.T, files map[string]string, entry, variable, kind string, extraEnv ...string) (*exec.Cmd, string) {
	t.Helper()
	py := python(t)
	project, stubDir := t.TempDir(), t.TempDir()
	writeTree(t, stubDir, stubs)
	// Files named "stub:<path>" go next to the library stand-ins, on PYTHONPATH (that is where a sitecustomize is found).
	own := map[string]string{}
	for name, content := range files {
		if rest, ok := strings.CutPrefix(name, "stub:"); ok {
			writeTree(t, stubDir, map[string]string{rest: content})
		} else {
			own[name] = content
		}
	}
	writeTree(t, project, own)
	cmd := exec.Command(py, "-c", Launcher, entry, variable, kind)
	cmd.Dir = project
	cmd.Env = append(os.Environ(), "PORT=9123", "PYTHONPATH="+stubDir, "PYTHONUNBUFFERED=1")
	cmd.Env = append(cmd.Env, extraEnv...)
	return cmd, project
}

func launch2(t *testing.T, files map[string]string, entry, variable, kind string, extraEnv ...string) launched {
	t.Helper()
	cmd, _ := launcherCmd(t, files, entry, variable, kind, extraEnv...)
	var out, errOut bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	err := cmd.Run()
	code := 0
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		code = ee.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	return launched{code, out.String(), errOut.String()}
}

func (l launched) must(t *testing.T, code int, wants ...string) {
	t.Helper()
	if l.code != code {
		t.Fatalf("exit code %d, want %d\nstdout: %s\nstderr: %s", l.code, code, l.stdout, l.stderr)
	}
	for _, w := range wants {
		if !strings.Contains(l.stdout+l.stderr, w) {
			t.Fatalf("output lacks %q\nstdout: %s\nstderr: %s", w, l.stdout, l.stderr)
		}
	}
}

func (l launched) mustNot(t *testing.T, bad ...string) {
	t.Helper()
	for _, b := range bad {
		if strings.Contains(l.stdout+l.stderr, b) {
			t.Fatalf("output has %q\nstdout: %s\nstderr: %s", b, l.stdout, l.stderr)
		}
	}
}

// Flask-SocketIO's run takes (app, host, port, **kwargs): a caller's allow_unsafe_werkzeug=True used to come back as
// "got multiple values for keyword argument".
func TestLauncherSocketIOWithAllowUnsafeWerkzeug(t *testing.T) {
	l := launch2(t, map[string]string{"app.py": `
from flask import Flask
from flask_socketio import SocketIO

app = Flask(__name__)
socketio = SocketIO(app)

if __name__ == "__main__":
    socketio.run(app, host="127.0.0.1", port=5000, debug=True, allow_unsafe_werkzeug=True, log_output=True)
`}, "app.py", "app", "wsgi")
	l.must(t, 0, "STUB SocketIO.run 0.0.0.0 9123", "('allow_unsafe_werkzeug', True)", "('debug', False)", "('use_reloader', False)")
	l.mustNot(t, "multiple values", "Traceback", "log_output")
}

func TestLauncherSocketIOWithoutItsOwnUnsafeFlagGetsOne(t *testing.T) {
	l := launch2(t, map[string]string{"app.py": `
from flask import Flask
from flask_socketio import SocketIO
app = Flask(__name__)
socketio = SocketIO(app)
socketio.run(app)
`}, "app.py", "app", "wsgi")
	l.must(t, 0, "STUB SocketIO.run 0.0.0.0 9123", "('allow_unsafe_werkzeug', True)")
}

// The SocketIO object comes from another module: the entry file never mentions flask_socketio.
func TestLauncherPatchesSocketIOImportedFromAnotherModule(t *testing.T) {
	l := launch2(t, map[string]string{
		"extensions.py": "from flask_socketio import SocketIO\nsocketio = SocketIO()\n",
		"app.py": `
from flask import Flask
from extensions import socketio

def main():
    app = Flask(__name__)
    socketio.init_app(app) if hasattr(socketio, "init_app") else None
    socketio.run(app, allow_unsafe_werkzeug=True)

if __name__ == "__main__":
    main()
`}, "app.py", "", "wsgi")
	l.must(t, 0, "STUB SocketIO.run 0.0.0.0 9123", "('allow_unsafe_werkzeug', True)")
	l.mustNot(t, "multiple values")
}

// def main(): app = Flask(__name__); app.run(port=5000, debug=True)
func TestLauncherFunctionLocalAppRun(t *testing.T) {
	l := launch2(t, map[string]string{"app.py": `
from flask import Flask

def main():
    app = Flask(__name__)
    app.run(port=5000, debug=True)

if __name__ == "__main__":
    main()
`}, "app.py", "", "wsgi")
	l.must(t, 0, "STUB waitress.serve 0.0.0.0 9123 8", "serving WSGI with waitress on 0.0.0.0:9123")
	l.mustNot(t, "ORIGINAL")
}

func TestLauncherFlaskRunHonoursLoadDotenv(t *testing.T) {
	script := `
from flask import Flask
app = Flask(__name__)
app.run(%s)
`
	l := launch2(t, map[string]string{"app.py": strings.Replace(script, "%s", "", 1)}, "app.py", "app", "wsgi")
	l.must(t, 0, "STUB load_dotenv")
	l = launch2(t, map[string]string{"app.py": strings.Replace(script, "%s", "load_dotenv=False", 1)}, "app.py", "app", "wsgi")
	l.must(t, 0, "STUB waitress.serve")
	l.mustNot(t, "STUB load_dotenv")
}

// A click/argparse command line in __main__ that prints its usage and exits must not end the app.
func TestLauncherServesTheAppWhenACommandLineExits(t *testing.T) {
	files := map[string]string{"app.py": `
import sys
from flask import Flask

app = Flask(__name__)
SEEDED = []

def cli():
    print("Usage: app.py [OPTIONS] COMMAND [ARGS]...")
    sys.exit(2)

if __name__ == "__main__":
    SEEDED.append(1)
    cli()
`}
	l := launch2(t, files, "app.py", "app", "wsgi")
	l.must(t, 0, "Usage: app.py", "the script exited (2) without starting a server", "STUB waitress.serve 0.0.0.0 9123")
	// Without an app object to fall back to, the exit code is the script's.
	l = launch2(t, files, "app.py", "", "wsgi")
	l.must(t, 2, "Usage: app.py")
	l.mustNot(t, "STUB waitress.serve")
}

// The globals of the script survive the exit: a factory served after it sees what __main__ set up.
func TestLauncherKeepsTheScriptsGlobalsWhenItExits(t *testing.T) {
	l := launch2(t, map[string]string{"app.py": `
import sys
from flask import Flask

def create_app():
    print("factory sees", STATE)
    return Flask(__name__)

STATE = "set at import"
if __name__ == "__main__":
    STATE = "set in __main__"
    sys.exit(0)
`}, "app.py", "create_app", "wsgi-factory")
	l.must(t, 0, "factory sees set in __main__", "STUB waitress.serve")
}

func TestLauncherUvicornRunIsMovedToPort(t *testing.T) {
	l := launch2(t, map[string]string{"main.py": `
import uvicorn
app = object()

if __name__ == "__main__":
    uvicorn.run("main:app", host="127.0.0.1", port=8000, reload=True, workers=4, log_level="info")
`}, "main.py", "app", "asgi")
	l.must(t, 0, "STUB uvicorn.run main:app", "('host', '0.0.0.0')", "('port', 9123)", "('reload', False)", "('workers', None)", "('log_level', 'info')")
}

func TestLauncherServesTheAsgiAppWhenTheScriptDoesNotStartOne(t *testing.T) {
	l := launch2(t, map[string]string{"app.py": "app = object()\n"}, "app.py", "app", "asgi")
	l.must(t, 0, "STUB uvicorn.run <object object")
}

// Nothing a server needs is imported before the script runs: a script that starts with eventlet.monkey_patch() or
// gevent.monkey.patch_all() has to be first to import them.
func TestLauncherImportsNothingHeavyBeforeTheScript(t *testing.T) {
	l := launch2(t, map[string]string{"app.py": `
import sys
heavy = [m for m in ("flask", "werkzeug", "waitress", "uvicorn", "flask_socketio", "quart", "bottle", "eventlet", "gevent", "ssl", "socket", "asyncio", "threading") if m in sys.modules]
print("IMPORTED BEFORE THE SCRIPT:", heavy)
`}, "app.py", "", "wsgi")
	// socket/ssl/asyncio/threading are not imported by python itself, but a sitecustomize may; the point is the web libraries.
	l.must(t, 0, "IMPORTED BEFORE THE SCRIPT:")
	for _, m := range []string{"flask", "werkzeug", "waitress", "uvicorn", "flask_socketio", "quart", "bottle", "eventlet", "gevent"} {
		if strings.Contains(l.stdout, "'"+m+"'") {
			t.Fatalf("the launcher imported %s before the script ran: %s", m, l.stdout)
		}
	}
}

// A library is patched when the script imports it, not before: the script can still configure it first.
func TestLauncherPatchesWhenTheScriptImports(t *testing.T) {
	l := launch2(t, map[string]string{"app.py": `
import sys
assert "waitress" not in sys.modules
import waitress
print("serve is patched:", waitress.serve.__name__)
from werkzeug.serving import run_simple
print("run_simple is patched:", run_simple.__name__)
`}, "app.py", "", "wsgi")
	l.must(t, 0, "serve is patched: waitress_serve", "run_simple is patched: run_simple")
	l.mustNot(t, "AssertionError")
}

// The project root comes first on sys.path, as with `uvicorn app.main:app`.
func TestLauncherPutsTheProjectRootFirstOnPath(t *testing.T) {
	cmd, project := launcherCmd(t, map[string]string{
		"app/__init__.py": "",
		"app/main.py":     "import sys\nprint('PATH0', sys.path[0])\nprint('PATH1', sys.path[1])\nimport app\nprint('PKG', app.__file__)\n",
	}, "app/main.py", "", "asgi")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	real, _ := filepath.EvalSymlinks(project)
	s := string(out)
	if !strings.Contains(s, "PATH0 "+project) && !strings.Contains(s, "PATH0 "+real) {
		t.Fatalf("sys.path[0] is not the project root:\n%s", s)
	}
	if !strings.Contains(s, filepath.Join("app", "__init__.py")) {
		t.Fatalf("`import app` did not find the package:\n%s", s)
	}
}

// On SIGTERM waitress is stopped the way Ctrl-C does it (SystemExit in the main thread), which drains it.
func TestLauncherDrainsWaitressOnSigterm(t *testing.T) {
	cmd, _ := launcherCmd(t, map[string]string{"app.py": `
from flask import Flask
app = Flask(__name__)
app.run()
`}, "app.py", "app", "wsgi", "STUB_WAIT=30")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var errOut bytes.Buffer
	cmd.Stderr = &errOut
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	lines := make(chan string, 16)
	go func() {
		sc := bufio.NewScanner(stdout)
		for sc.Scan() {
			lines <- sc.Text()
		}
		close(lines)
	}()
	waitLine := func(want string) {
		deadline := time.After(10 * time.Second)
		for {
			select {
			case l, ok := <-lines:
				if !ok {
					t.Fatalf("output ended before %q; stderr %s", want, errOut.String())
				}
				if strings.Contains(l, want) {
					return
				}
			case <-deadline:
				_ = cmd.Process.Kill()
				t.Fatalf("no %q", want)
			}
		}
	}
	waitLine("STUB waitress.serve")
	time.Sleep(100 * time.Millisecond) // the SIGTERM handler is installed before serve is called
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	waitLine("STUB drained")
	if err := cmd.Wait(); err != nil {
		t.Fatalf("exit: %v\n%s", err, errOut.String())
	}
}

// A script that fails on purpose is not turned into a healthy server: only exit codes 0, 2 and none (a command line that
// printed its usage) fall back to serving the app.
func TestLauncherReraisesAFailingSystemExit(t *testing.T) {
	script := func(exit string) map[string]string {
		return map[string]string{"app.py": `
import sys
from flask import Flask

app = Flask(__name__)

if __name__ == "__main__":
    ` + exit + `
`}
	}
	for _, tc := range []struct {
		exit    string
		code    int
		served  bool
		message string
	}{
		{`sys.exit(1)`, 1, false, ""},
		{`sys.exit(3)`, 3, false, ""},
		{`sys.exit("FATAL: DATABASE_URL is not set")`, 1, false, "FATAL: DATABASE_URL is not set"},
		{`sys.exit()`, 0, true, "serving 'app' instead"},
		{`sys.exit(0)`, 0, true, "serving 'app' instead"},
		{`sys.exit(2)`, 0, true, "serving 'app' instead"},
	} {
		t.Run(tc.exit, func(t *testing.T) {
			l := launch2(t, script(tc.exit), "app.py", "app", "wsgi")
			l.must(t, tc.code, tc.message)
			if served := strings.Contains(l.stdout, "STUB waitress.serve"); served != tc.served {
				t.Fatalf("served = %v, want %v\nstdout: %s\nstderr: %s", served, tc.served, l.stdout, l.stderr)
			}
		})
	}
}

// uvicorn imported before the launcher runs (a .pth file, a sitecustomize): `uvicorn.run` is already bound to the original
// function, and the script's `uvicorn.run(...)` and `from uvicorn import run` must still be moved to $PORT.
func TestLauncherPatchesUvicornThatWasImportedBeforeIt(t *testing.T) {
	l := launch2(t, map[string]string{
		"stub:sitecustomize.py": "import uvicorn\n",
		"main.py": `
import sys
assert "uvicorn" in sys.modules
import uvicorn
from uvicorn import run
print("alias:", uvicorn.run is uvicorn.main.run)
uvicorn.run("main:app", host="127.0.0.1", port=8000, reload=True)
run("main:other", port=8001)
`}, "main.py", "app", "asgi")
	l.must(t, 0, "alias: True", "STUB uvicorn.run main:app", "('host', '0.0.0.0')", "('port', 9123)", "('reload', False)", "STUB uvicorn.run main:other")
	l.mustNot(t, "('port', 8000)", "('port', 8001)", "AssertionError")
}

// importlib.reload runs a library again and gives it fresh, unpatched functions; the patches come back.
func TestLauncherPatchesAgainWhenALibraryIsReloaded(t *testing.T) {
	l := launch2(t, map[string]string{"main.py": `
import importlib
import uvicorn, uvicorn.main
importlib.reload(uvicorn.main)
print("main.run patched:", uvicorn.main.run.__name__)
uvicorn.main.run("main:app", port=8000)
uvicorn.run("main:app2", port=8002)

import flask.app, werkzeug.serving, waitress
importlib.reload(flask.app)
importlib.reload(werkzeug.serving)
importlib.reload(waitress)
print("flask:", flask.app.Flask.run.__name__, "run_simple:", werkzeug.serving.run_simple.__name__, "serve:", waitress.serve.__name__)
flask.app.Flask("x").run(port=5000)
`}, "main.py", "", "asgi")
	l.must(t, 0, "main.run patched: serve_asgi", "STUB uvicorn.run main:app", "STUB uvicorn.run main:app2", "('port', 9123)",
		"flask: flask_run run_simple: run_simple serve: waitress_serve", "STUB waitress.serve 0.0.0.0 9123")
	l.mustNot(t, "('port', 8000)", "('port', 8002)", "ORIGINAL")
}
