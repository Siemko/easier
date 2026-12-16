// Package pystart decides how to start a Python app from what is in its directory.
//
// The builder's generated Python image doesn't know the app: its entry file can be app.py, main.py or anything else,
// the app object isn't always called `app`, and an existing Flask app usually ends in `app.run(port=5000, debug=True)`,
// which is wrong on Lambda (werkzeug's debug mode needs /dev/shm; it also listens on its own port, not $PORT). Detect
// reads the dependency files and the top-level .py files and returns the command that runs the app on $PORT. It only
// reads files; nothing here starts a process.
//
// Two ways to serve a Python web app:
//
//   - The entry script runs something at start-up (a server start such as `app.run(...)` or `uvicorn.run(...)`, even
//     inside a function, or an `if __name__ == "__main__":` block, where agent-written apps put `init_db()`,
//     `db.create_all()`, seeding, a scheduler): it is executed as
//     __main__ by an embedded launcher (Launcher) that moves the server call to 0.0.0.0:$PORT, without debug mode, a
//     reloader or extra processes. If the script returns without starting a server, the app object it defined is served.
//   - No such code (a plain FastAPI module, a factory, Django's wsgi.py): uvicorn or gunicorn serves `module:variable`.
package pystart

import (
	_ "embed"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Launcher is the Python source of the embedded launcher, run as `python -c <Launcher> <file> <variable> <kind>`.
//
//go:embed launcher.py
var Launcher string

// Kind is how an app is served.
type Kind string

const (
	ASGI      Kind = "asgi"      // uvicorn module:variable
	WSGI      Kind = "wsgi"      // gunicorn module:variable
	Runpy     Kind = "runpy"     // the embedded launcher runs the entry script as __main__
	Streamlit Kind = "streamlit" // streamlit run
	Script    Kind = "script"    // python <file>: the app starts its own server
)

// Plan is the command to run and why it was chosen (one line, logged to stderr by the caller).
type Plan struct {
	Kind   Kind
	Argv   []string
	Reason string
	// Needs is a module the command runs with `python -m` (uvicorn, gunicorn). When it can't be imported the caller
	// runs Fallback instead: the Dockerfile's install step and this detection are separate readings of the same files
	// and can disagree.
	Needs    string
	Fallback *Plan
	// Flags are options the command takes when the installed Needs lists them in its --help (they are newer than
	// some versions a user may have pinned).
	Flags []string
}

// Display is the command for the log: the launcher's source is not printed.
func (p Plan) Display() string {
	parts := make([]string, len(p.Argv))
	for i, a := range p.Argv {
		if a == Launcher {
			a = "<launcher>"
		}
		parts[i] = a
	}
	return strings.Join(parts, " ")
}

// Tunables of the gunicorn command. The Lambda function timeout is 60 s (FUNCTION_TIMEOUT_SECONDS in
// apps/control-plane/src/lambda-runtime.ts): a worker is only killed after that and then some.
const (
	gunicornTimeout = "120"
	gunicornThreads = "8"
	// maxSource bounds how much of a file is read; an entry file bigger than this is not an app file.
	maxSource = 1 << 20
	// maxTotalSource bounds how much source Detect reads over all candidate files (in priority order): a repo with
	// hundreds of large top-level files can't make detection outlast Lambda's init time.
	maxTotalSource = 4 << 20
	// NoControlSocket is the gunicorn option that keeps it from creating a control socket under $HOME (gunicorn >= 25),
	// which fails with "Read-only file system" on Lambda. Older versions don't have it.
	NoControlSocket = "--no-control-socket"
)

// priority is the order of the files that usually hold the app. Each is a path relative to the app directory.
var priority = []string{
	"app.py", "main.py", "server.py", "api.py", "application.py", "wsgi.py", "asgi.py", "streamlit_app.py",
	"Home.py", "app/main.py",
}

// Detect inspects dir and returns what to run. port is the value of $PORT. It never fails: when nothing is
// recognised it returns `python app.py` (the previous behaviour).
func Detect(dir, port string) Plan {
	if _, err := strconv.Atoi(port); err != nil {
		port = "8080"
	}
	deps := readDeps(dir)
	files := candidates(dir)
	srcs := make(map[string]string, len(files))
	total := 0
	for _, f := range files {
		if total >= maxTotalSource {
			break // the rest stay unread ("")
		}
		src := readSource(filepath.Join(dir, filepath.FromSlash(f)))
		srcs[f] = src
		total += len(src)
	}
	imports := indexImports(srcs)

	// First pass, file by file in priority order: the first one that defines the app object, or is a Streamlit page.
	for _, f := range files {
		src := srcs[f]
		if src == "" {
			continue
		}
		if t, ok := findTarget(f, src); ok {
			return serve(t, port)
		}
		if streamlitPage(f, src, imports) {
			return streamlit(f, port, "imports streamlit")
		}
	}
	// Django: <project>/wsgi.py next to manage.py.
	if t, ok := findDjango(dir, deps); ok {
		return serve(t, port)
	}
	// Streamlit: a file that imports it (one that no other file imports first), or, failing that, the first
	// candidate when it is a dependency.
	var helper string
	for _, f := range files {
		if reStreamlitImport.MatchString(srcs[f]) {
			if !imports.importedByOthers(f) {
				return streamlit(f, port, "imports streamlit")
			}
			if helper == "" {
				helper = f
			}
		}
	}
	if helper != "" {
		return streamlit(helper, port, "imports streamlit")
	}
	if deps["streamlit"] && len(files) > 0 {
		pick := files[0]
		for _, f := range files {
			if !imports.importedByOthers(f) {
				pick = f
				break
			}
		}
		return streamlit(pick, port, "streamlit is a dependency")
	}
	// An app object built by a call we don't know (`app = create_application()`): trust the declared framework.
	for _, f := range files {
		if t, ok := namedObject(f, srcs[f], deps); ok {
			return serve(t, port)
		}
	}
	// A script that starts a server from a function (`def main(): app = Flask(__name__); app.run(...)`) or a library that
	// has no app object to name (Gradio's `demo.launch()`): run it as __main__ with the server call moved to $PORT.
	for _, f := range files {
		if serverStarts(srcs[f]) {
			return launchScript(f, port)
		}
	}
	entry := "app.py"
	reason := "no web framework recognised"
	if len(files) > 0 {
		entry = files[0]
		reason = fmt.Sprintf("no web framework recognised in %s", entry)
	}
	return Plan{Kind: Script, Argv: []string{"python", entry}, Reason: reason + ", running it as a script"}
}

// target is an app object found in a file.
type target struct {
	kind      Kind
	module    string // importable: "main" or "app.main"
	variable  string // the object, or the factory; "app.server" (dotted) only when runs
	factory   bool
	framework string
	file      string
	// runs: the file starts a server or has an `if __name__ == "__main__":` block.
	runs bool
}

func (t target) where() string {
	if t.factory {
		return fmt.Sprintf("%s factory %s() in %s", t.framework, t.variable, t.file)
	}
	return fmt.Sprintf("%s in %s", t.framework, t.file)
}

func serve(t target, port string) Plan {
	launcher := launch(t, port)
	if t.runs {
		return launcher
	}
	spec := t.module + ":" + t.variable
	switch t.kind {
	case ASGI:
		argv := []string{"python", "-m", "uvicorn", spec, "--host", "0.0.0.0", "--port", port}
		if t.factory {
			argv = []string{"python", "-m", "uvicorn", "--factory", spec, "--host", "0.0.0.0", "--port", port}
		}
		return Plan{
			Kind: ASGI, Argv: argv, Needs: "uvicorn",
			Reason: fmt.Sprintf("%s: uvicorn on $PORT (%s)", t.where(), port),
			Fallback: &Plan{
				Kind: Script, Argv: []string{"python", t.file},
				Reason: fmt.Sprintf("uvicorn is not installed, running %s as a script", t.file),
			},
		}
	default:
		if t.factory {
			spec += "()"
		}
		argv := []string{
			"python", "-m", "gunicorn", spec,
			"--bind", "0.0.0.0:" + port,
			// Lambda has no /dev/shm, where gunicorn keeps its worker heartbeat files by default.
			"--worker-tmp-dir", "/tmp",
			"--threads", gunicornThreads,
			"--timeout", gunicornTimeout,
			"--access-logfile", "-",
		}
		launcher.Reason = fmt.Sprintf("gunicorn is not installed: %s served by the embedded launcher on $PORT (%s)", t.where(), port)
		return Plan{
			Kind: WSGI, Argv: argv, Needs: "gunicorn", Flags: []string{NoControlSocket},
			Reason:   fmt.Sprintf("%s: gunicorn on $PORT (%s)", t.where(), port),
			Fallback: &launcher,
		}
	}
}

// launch is the plan that runs the entry script through the embedded launcher.
func launch(t target, port string) Plan {
	kind := "wsgi"
	if t.kind == ASGI {
		kind = "asgi"
	}
	if t.factory {
		kind += "-factory"
	}
	server := "waitress, werkzeug or wsgiref"
	if t.kind == ASGI {
		server = "uvicorn"
	}
	return Plan{
		Kind: Runpy,
		Argv: []string{"python", "-c", Launcher, t.file, t.variable, kind},
		Reason: fmt.Sprintf("%s: running it as __main__ (its start-up code runs), its server call moved to $PORT (%s) on %s",
			t.where(), port, server),
	}
}

// launchScript runs a file that starts its own server, without an app object the launcher could fall back to.
func launchScript(file, port string) Plan {
	return Plan{
		Kind: Runpy,
		Argv: []string{"python", "-c", Launcher, file, "", "wsgi"},
		Reason: fmt.Sprintf("%s starts a server: running it as __main__, its server call moved to $PORT (%s) on waitress, werkzeug, wsgiref or uvicorn",
			file, port),
	}
}

func streamlit(file, port, why string) Plan {
	return Plan{
		Kind: Streamlit,
		Argv: []string{
			"python", "-m", "streamlit", "run", file,
			"--server.port", port, "--server.address", "0.0.0.0", "--server.headless", "true",
			"--browser.gatherUsageStats", "false",
		},
		Reason: fmt.Sprintf("%s in %s: streamlit run on $PORT (%s)", why, file, port),
	}
}

// candidates lists the files that may hold the app, in the order to try them: the usual names, then every other
// top-level .py file (sorted). Tests, setup scripts and files that can't be imported by name are left out.
func candidates(dir string) []string {
	var out []string
	seen := map[string]bool{}
	add := func(rel string) {
		if seen[rel] {
			return
		}
		seen[rel] = true
		out = append(out, rel)
	}
	for _, f := range priority {
		if fi, err := os.Stat(filepath.Join(dir, filepath.FromSlash(f))); err == nil && fi.Mode().IsRegular() {
			add(f)
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return out
	}
	var rest []string
	for _, e := range entries {
		n := e.Name()
		if e.IsDir() || !strings.HasSuffix(n, ".py") || skipFile(n) {
			continue
		}
		if info, err := e.Info(); err != nil || !info.Mode().IsRegular() {
			continue
		}
		rest = append(rest, n)
	}
	sort.Strings(rest)
	for _, n := range rest {
		add(n)
	}
	return out
}

func skipFile(name string) bool {
	switch name {
	case "setup.py", "conftest.py", "manage.py", "__init__.py", "__main__.py", "noxfile.py", "fabfile.py", "bottle.py":
		return true
	}
	return strings.HasPrefix(name, "test_") || strings.HasSuffix(name, "_test.py")
}

func readSource(path string) string {
	fi, err := os.Stat(path)
	if err != nil || !fi.Mode().IsRegular() || fi.Size() > maxSource {
		return ""
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return string(b)
}

// moduleOf returns the dotted module name of a relative file path, or "" when it can't be imported by name.
func moduleOf(rel string) string {
	mod := strings.ReplaceAll(strings.TrimSuffix(rel, ".py"), "/", ".")
	for _, part := range strings.Split(mod, ".") {
		if !reIdent.MatchString(part) {
			return ""
		}
	}
	return mod
}

var (
	reIdent           = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
	reStreamlitImport = regexp.MustCompile(`(?m)(?:^|;)[ \t]*(?:import\s+(?:[A-Za-z_][A-Za-z0-9_.]*(?:\s+as\s+\w+)?\s*,\s*)*streamlit\b|from\s+streamlit\b)`)
	// `st.title(...)`, `with st.sidebar:` at the top level of a file: it draws a page when run.
	reStreamlitCall = regexp.MustCompile(`(?m)^(?:with\s+|async\s+with\s+)?(?:st|streamlit)\.[A-Za-z_]`)
	reMainGuard     = regexp.MustCompile(`(?m)^if\s+__name__\s*==\s*["']__main__["']\s*:`)
	// `app = FastAPI(`, `app: Flask = flask.Flask(`; the framework is group 2. The call must start the right-hand side.
	reObject = regexp.MustCompile(`(?m)^([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=\n]+)?=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)*(FastAPI|Starlette|Quart|Litestar|Flask|Bottle)\s*\(`)
	// `server = app.server` after `app = dash.Dash(`: Dash's Flask app is its `.server`.
	reDash       = regexp.MustCompile(`(?m)^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)*Dash\s*\(`)
	reFactoryDef = regexp.MustCompile(`(?m)^(?:async\s+)?def\s+(create_app|make_app|build_app|get_app|app_factory)\s*\(([^)]*)\)`)
	// `app = create_app("production")`: an explicit app object built by a factory.
	reFactoryCall = regexp.MustCompile(`(?m)^([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=\n]+)?=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)*(?:create_app|make_app|build_app|get_app|app_factory)\s*\(`)
	reWSGIDjango  = regexp.MustCompile(`(?m)^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)*get_wsgi_application\s*\(`)
	reNamedApp    = regexp.MustCompile(`(?m)^(app|application|api|server)\s*(?::[^=\n]+)?=[^=]`)

	reDefOrComm = regexp.MustCompile(`^(?:#|def\s|async\s+def\s|class\s)`)

	// What imports tell about a line that looks like a server being started.
	reWebImport     = regexp.MustCompile(`(?m)^\s*(?:import|from)\s+(?:flask|flask_socketio|dash|quart|bottle)\b`)
	reWaitressMod   = regexp.MustCompile(`(?m)^\s*(?:import|from)\s+waitress\b`)
	reBottleMod     = regexp.MustCompile(`(?m)^\s*(?:import|from)\s+bottle\b`)
	reGradioMod     = regexp.MustCompile(`(?m)^\s*(?:import|from)\s+gradio\b`)
	reUvicornRun    = regexp.MustCompile(`\buvicorn\.run\s*\(`)
	reRunSimple     = regexp.MustCompile(`\brun_simple\s*\(`)
	reWaitressServe = regexp.MustCompile(`(?:^|[^\w.])serve\s*\(|\bwaitress\.serve\s*\(`)
	reBottleRun     = regexp.MustCompile(`^run\s*\(|\bbottle\.run\s*\(`)
	reLaunch        = regexp.MustCompile(`\b[A-Za-z_][A-Za-z0-9_]*\.launch\s*\(`)
	reDotRun        = regexp.MustCompile(`\b([A-Za-z_][A-Za-z0-9_.]*)\.run(?:_server)?\s*\(`)
)

// reWebObject is an assignment of a web framework's application object: `api = Flask(__name__)`,
// `sio = socketio.SocketIO(app)`, `dash_app: Dash = Dash(...)`.
var reWebObject = regexp.MustCompile(`(?m)^\s*(?:self\.)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=\n]+)?=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)*(Flask|Quart|Bottle|Dash|SocketIO)\s*\(`)

// reFactoryReceiver is an assignment of an app factory's result anywhere in a file, indented or not:
// `server = create_app()`, `    app = make_app(config)` inside `if __name__ == "__main__":`.
var reFactoryReceiver = regexp.MustCompile(`(?m)^\s*(?:self\.)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=\n]+)?=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)*(?:create_app|make_app|build_app|get_app|app_factory)\s*\(`)

// serverFacts are what a file's imports and assignments tell about the lines that look like a server being started.
// They are worked out once per file: each is a regexp over the whole source, and checking them for every line made
// detection take lines × bytes (minutes for a large file).
type serverFacts struct {
	web, waitress, bottle, gradio bool
	// receivers are the names a `.run(` / `.run_server(` can be called on to start a server, in a file that imports a
	// web framework: `app`, `application`, `socketio` and `sio` (the SocketIO object is often created in another
	// module), and every name the file assigns a Flask / Quart / Bottle / Dash / SocketIO object to. Anything else
	// (`chain.run(`, `agent.run(`, `subprocess.run(`, `crew.run(`) is some other library's run.
	receivers map[string]bool
	// factories are the names a file assigns an app factory's result to (`server = create_app()`): an app object
	// whatever the file imports, since the factory may live in another module.
	factories map[string]bool
}

func factsOf(src string) serverFacts {
	f := serverFacts{
		web:       reWebImport.MatchString(src),
		waitress:  reWaitressMod.MatchString(src),
		bottle:    reBottleMod.MatchString(src),
		gradio:    reGradioMod.MatchString(src),
		receivers: map[string]bool{"app": true, "application": true, "socketio": true, "sio": true},
		factories: map[string]bool{},
	}
	for _, m := range reWebObject.FindAllStringSubmatch(src, -1) {
		f.receivers[m[1]] = true
	}
	for _, m := range reFactoryReceiver.FindAllStringSubmatch(src, -1) {
		f.factories[m[1]] = true
		f.receivers[m[1]] = true
	}
	return f
}

// startsServer reports whether a line of code starts a web server: Flask / Flask-SocketIO / Dash / Quart / Bottle's
// `x.run(`, `uvicorn.run(`, werkzeug's `run_simple(`, waitress's `serve(`, Bottle's `run(`, Gradio's `demo.launch(`. A
// bare `.run(` only counts on an app factory's result, or in a file that imports one of those frameworks on a receiver
// that is `app` or assigned such an object in the file: `subprocess.run(`, `asyncio.run(`, `chain.run(` are not.
func startsServer(line string, f serverFacts) bool {
	if reUvicornRun.MatchString(line) || reRunSimple.MatchString(line) {
		return true
	}
	if f.waitress && reWaitressServe.MatchString(line) {
		return true
	}
	if f.bottle && reBottleRun.MatchString(line) {
		return true
	}
	if f.gradio && reLaunch.MatchString(line) {
		return true
	}
	for _, m := range reDotRun.FindAllStringSubmatch(line, -1) {
		recv := m[1]
		if i := strings.LastIndexByte(recv, '.'); i >= 0 {
			recv = recv[i+1:] // self.server.run( → server
		}
		if f.factories[recv] || (f.web && f.receivers[recv]) {
			return true
		}
	}
	return false
}

// serverStarts reports whether any line of the file starts a web server (see startsServer), wherever it is: at the top
// level, in a __main__ block, or in a function. Linear in the file's size.
func serverStarts(src string) bool {
	facts := factsOf(src)
	for _, line := range strings.Split(src, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || reDefOrComm.MatchString(line) {
			continue
		}
		if startsServer(line, facts) {
			return true
		}
	}
	return false
}

// runsStartup reports whether running the file does more than define things: it starts a server, or has a
// `if __name__ == "__main__":` block (where apps keep init_db(), seeding, create_all()).
func runsStartup(src string) bool {
	return reMainGuard.MatchString(src) || serverStarts(src)
}

var frameworkKind = map[string]Kind{
	"FastAPI": ASGI, "Starlette": ASGI, "Quart": ASGI, "Litestar": ASGI,
	"Flask": WSGI, "Bottle": WSGI,
}

// findTarget looks for the app object (or a factory) a file defines.
func findTarget(rel, src string) (target, bool) {
	mod := moduleOf(rel)
	if mod == "" {
		return target{}, false
	}
	runs := runsStartup(src)
	if m := reObject.FindStringSubmatch(src); m != nil {
		return target{kind: frameworkKind[m[2]], module: mod, variable: m[1], framework: m[2], file: rel, runs: runs}, true
	}
	if m := reDash.FindStringSubmatch(src); m != nil {
		// server = app.server
		re := regexp.MustCompile(`(?m)^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*` + regexp.QuoteMeta(m[1]) + `\.server\b`)
		if s := re.FindStringSubmatch(src); s != nil {
			return target{kind: WSGI, module: mod, variable: s[1], framework: "Dash", file: rel, runs: runs}, true
		}
		if runs { // app.run(): the launcher serves Dash's Flask app, app.server
			return target{kind: WSGI, module: mod, variable: m[1] + ".server", framework: "Dash", file: rel, runs: true}, true
		}
	}
	if m := reWSGIDjango.FindStringSubmatch(src); m != nil {
		return target{kind: WSGI, module: mod, variable: m[1], framework: "Django", file: rel, runs: runs}, true
	}
	// An explicit object beats the factory that builds it: `app = create_app("production")` is served as app:app.
	if m := reFactoryCall.FindStringSubmatch(src); m != nil {
		if fw, kind, ok := frameworkFromImports(src); ok {
			return target{kind: kind, module: mod, variable: m[1], framework: fw, file: rel, runs: runs}, true
		}
	}
	if m := reFactoryDef.FindStringSubmatch(src); m != nil && factoryNeedsNoArgs(m[2]) && !reFactoryCall.MatchString(src) {
		if fw, kind, ok := frameworkFromImports(src); ok {
			return target{kind: kind, module: mod, variable: m[1], factory: true, framework: fw, file: rel, runs: runs}, true
		}
	}
	return target{}, false
}

// factoryNeedsNoArgs: every parameter has a default (or is *args/**kwargs), so the server can call it bare.
func factoryNeedsNoArgs(params string) bool {
	for _, p := range strings.Split(params, ",") {
		p = strings.TrimSpace(p)
		if p == "" || strings.HasPrefix(p, "*") || strings.Contains(p, "=") {
			continue
		}
		return false
	}
	return true
}

var reFrameworkImport = regexp.MustCompile(`(?m)^\s*(?:import|from)\s+(fastapi|starlette|quart|litestar|flask|bottle)\b`)

func frameworkFromImports(src string) (string, Kind, bool) {
	m := reFrameworkImport.FindStringSubmatch(src)
	if m == nil {
		return "", "", false
	}
	switch m[1] {
	case "fastapi":
		return "FastAPI", ASGI, true
	case "starlette":
		return "Starlette", ASGI, true
	case "quart":
		return "Quart", ASGI, true
	case "litestar":
		return "Litestar", ASGI, true
	case "flask":
		return "Flask", WSGI, true
	default:
		return "Bottle", WSGI, true
	}
}

// namedObject is the last resort for a file with a top-level `app = ...` whose constructor isn't recognised: the
// declared framework says how to serve it. (The old launcher assumed `main:app` for FastAPI.)
func namedObject(rel, src string, deps map[string]bool) (target, bool) {
	mod := moduleOf(rel)
	if mod == "" || src == "" {
		return target{}, false
	}
	m := reNamedApp.FindStringSubmatch(src)
	if m == nil {
		return target{}, false
	}
	for _, fw := range []struct {
		dep, name string
		kind      Kind
	}{
		{"fastapi", "FastAPI", ASGI}, {"starlette", "Starlette", ASGI}, {"quart", "Quart", ASGI}, {"litestar", "Litestar", ASGI},
		{"flask", "Flask", WSGI}, {"bottle", "Bottle", WSGI},
	} {
		if deps[fw.dep] {
			return target{kind: fw.kind, module: mod, variable: m[1], framework: fw.name, file: rel, runs: runsStartup(src)}, true
		}
	}
	return target{}, false
}

// findDjango finds <project>/wsgi.py (calling get_wsgi_application) in a directory with manage.py.
func findDjango(dir string, deps map[string]bool) (target, bool) {
	if _, err := os.Stat(filepath.Join(dir, "manage.py")); err != nil && !deps["django"] {
		return target{}, false
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return target{}, false
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() && reIdent.MatchString(e.Name()) {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	for _, n := range names {
		rel := n + "/wsgi.py"
		src := readSource(filepath.Join(dir, n, "wsgi.py"))
		if m := reWSGIDjango.FindStringSubmatch(src); m != nil {
			return target{kind: WSGI, module: n + ".wsgi", variable: m[1], framework: "Django", file: rel}, true
		}
	}
	return target{}, false
}

// streamlitPage reports whether a file is the page to `streamlit run`: it imports streamlit and draws something when
// run (top-level st. calls or a __main__ block), or has a conventional name and isn't a module another file imports.
// A helper module that only defines functions for the page to call is not.
func streamlitPage(rel, src string, imports importIndex) bool {
	if !reStreamlitImport.MatchString(src) {
		return false
	}
	if reStreamlitCall.MatchString(src) {
		return true
	}
	if imports.importedByOthers(rel) {
		return false
	}
	switch filepath.Base(rel) {
	case "streamlit_app.py", "Home.py", "app.py", "main.py":
		return true
	}
	return reMainGuard.MatchString(src)
}

// importIndex maps a module name to the candidate files that import it: built in one pass over the sources, so asking
// it for every file stays linear.
type importIndex map[string]map[string]bool

// reImportStmt is `import a.b.c` (group 1, the first name) or `from a.b import x` (group 2).
var reImportStmt = regexp.MustCompile(`(?m)^\s*(?:import\s+([A-Za-z_][A-Za-z0-9_.]*)|from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\b)`)

func indexImports(srcs map[string]string) importIndex {
	idx := importIndex{}
	add := func(mod, file string) {
		if idx[mod] == nil {
			idx[mod] = map[string]bool{}
		}
		idx[mod][file] = true
	}
	for file, src := range srcs {
		for _, m := range reImportStmt.FindAllStringSubmatch(src, -1) {
			if m[2] != "" {
				add(m[2], file)
				continue
			}
			// `import pkg.mod` imports pkg too.
			parts := strings.Split(m[1], ".")
			for i := range parts {
				add(strings.Join(parts[:i+1], "."), file)
			}
		}
	}
	return idx
}

// importedByOthers: another candidate file imports the module that rel is.
func (idx importIndex) importedByOthers(rel string) bool {
	mod := moduleOf(rel)
	if mod == "" {
		return false
	}
	for file := range idx[mod] {
		if file != rel {
			return true
		}
	}
	return false
}

// readDeps returns the normalised names of the packages listed in requirements.txt (and the files it includes with
// `-r`, one level) and pyproject.toml.
func readDeps(dir string) map[string]bool {
	deps := map[string]bool{}
	addReqs := func(text string) (includes []string) {
		for _, line := range strings.Split(text, "\n") {
			line = strings.TrimSpace(line)
			if i := strings.Index(line, "#"); i >= 0 {
				line = strings.TrimSpace(line[:i])
			}
			if line == "" {
				continue
			}
			if strings.HasPrefix(line, "-") {
				for _, p := range []string{"-r", "--requirement"} {
					if rest, ok := strings.CutPrefix(line, p); ok {
						if f := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(rest), "=")); f != "" {
							includes = append(includes, f)
						}
					}
				}
				continue
			}
			if m := reReqName.FindString(line); m != "" {
				deps[normalize(m)] = true
			}
		}
		return includes
	}
	for _, inc := range addReqs(readSource(filepath.Join(dir, "requirements.txt"))) {
		p := filepath.Join(dir, filepath.FromSlash(inc))
		if rel, err := filepath.Rel(dir, p); err != nil || strings.HasPrefix(rel, "..") {
			continue
		}
		addReqs(readSource(p))
	}
	// pyproject.toml: every word that looks like a package name. A false hit needs a framework's name in a
	// description, and only changes the fallback guesses.
	for _, w := range reWord.FindAllString(readSource(filepath.Join(dir, "pyproject.toml")), -1) {
		deps[normalize(w)] = true
	}
	return deps
}

var (
	reReqName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*`)
	reWord    = regexp.MustCompile(`[A-Za-z0-9][A-Za-z0-9._-]*`)
)

func normalize(name string) string {
	return strings.ToLower(strings.NewReplacer("_", "-", ".", "-").Replace(name))
}
