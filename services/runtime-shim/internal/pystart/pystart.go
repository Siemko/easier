// Package pystart decides how to start a Python app from what is in its directory.
//
// The builder's generated Python image doesn't know the app: its entry file can be app.py, main.py or anything else,
// the app object isn't always called `app`, and an existing Flask app usually ends in `app.run(...)`, which is wrong
// on Lambda (werkzeug's debug mode needs /dev/shm; it also listens on its own port, not $PORT). Detect reads the
// dependency files and the top-level .py files and returns the command that runs the app on $PORT with a production
// server. It only reads files; nothing here starts a process.
package pystart

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Kind is how an app is served.
type Kind string

const (
	ASGI      Kind = "asgi"      // uvicorn
	WSGI      Kind = "wsgi"      // gunicorn
	Streamlit Kind = "streamlit" // streamlit run
	Script    Kind = "script"    // python <file>: the app starts its own server
)

// Plan is the command to run and why it was chosen (one line, logged to stderr by the caller).
type Plan struct {
	Kind   Kind
	Argv   []string
	Reason string
}

// Tunables of the gunicorn command. The Lambda function timeout is 60 s (FUNCTION_TIMEOUT_SECONDS in
// apps/control-plane/src/lambda-runtime.ts): a worker is only killed after that and then some.
const (
	gunicornTimeout = "120"
	gunicornThreads = "8"
	// maxSource bounds how much of a file is read; an entry file bigger than this is not an app file.
	maxSource = 1 << 20
)

// priority is the order of the files that usually hold the app. Each is a path relative to the app directory.
var priority = []string{
	"app.py", "main.py", "server.py", "api.py", "application.py", "wsgi.py", "asgi.py", "streamlit_app.py",
	"app/main.py",
}

// Detect inspects dir and returns what to run. port is the value of $PORT. It never fails: when nothing is
// recognised it returns `python app.py` (the previous behaviour).
func Detect(dir, port string) Plan {
	if _, err := strconv.Atoi(port); err != nil {
		port = "8080"
	}
	deps := readDeps(dir)
	files := candidates(dir)

	// First pass: a file that defines the app object, in priority order.
	for _, f := range files {
		src := readSource(filepath.Join(dir, filepath.FromSlash(f)))
		if src == "" {
			continue
		}
		if t, ok := findTarget(f, src); ok {
			return serve(t, port, deps)
		}
	}
	// Django: <project>/wsgi.py next to manage.py.
	if t, ok := findDjango(dir, deps); ok {
		return serve(t, port, deps)
	}
	// Streamlit: a file that imports it, or, failing that, the first candidate when it is a dependency.
	for _, f := range files {
		if reStreamlitImport.MatchString(readSource(filepath.Join(dir, filepath.FromSlash(f)))) {
			return streamlit(f, port, "imports streamlit")
		}
	}
	if deps["streamlit"] && len(files) > 0 {
		return streamlit(files[0], port, "streamlit is a dependency")
	}
	// An app object built by a call we don't know (`app = create_application()`): trust the declared framework.
	for _, f := range files {
		if t, ok := namedObject(f, readSource(filepath.Join(dir, filepath.FromSlash(f))), deps); ok {
			return serve(t, port, deps)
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
	variable  string // the object, or the factory
	factory   bool
	framework string
	file      string
}

func serve(t target, port string, deps map[string]bool) Plan {
	spec := t.module + ":" + t.variable
	what := t.framework
	where := fmt.Sprintf("%s in %s", what, t.file)
	if t.factory {
		where = fmt.Sprintf("%s factory %s() in %s", what, t.variable, t.file)
	}
	switch t.kind {
	case ASGI:
		argv := []string{"python", "-m", "uvicorn", spec, "--host", "0.0.0.0", "--port", port}
		if t.factory {
			argv = []string{"python", "-m", "uvicorn", "--factory", spec, "--host", "0.0.0.0", "--port", port}
		}
		return Plan{Kind: ASGI, Argv: argv, Reason: fmt.Sprintf("%s: uvicorn on $PORT (%s)", where, port)}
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
		return Plan{Kind: WSGI, Argv: argv, Reason: fmt.Sprintf("%s: gunicorn on $PORT (%s); its __main__ block is not run", where, port)}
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
	case "setup.py", "conftest.py", "manage.py", "__init__.py", "__main__.py", "noxfile.py", "fabfile.py":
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
	reStreamlitImport = regexp.MustCompile(`(?m)^\s*(?:import\s+streamlit\b|from\s+streamlit\b)`)
	// `app = FastAPI(`, `app: Flask = flask.Flask(`; the framework is group 2. The call must start the right-hand side.
	reObject = regexp.MustCompile(`(?m)^([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=\n]+)?=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)*(FastAPI|Starlette|Quart|Litestar|Flask|Bottle)\s*\(`)
	// `server = app.server` after `app = dash.Dash(`: Dash's Flask app is its `.server`.
	reDash       = regexp.MustCompile(`(?m)^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)*Dash\s*\(`)
	reFactory    = regexp.MustCompile(`(?m)^(?:async\s+)?def\s+(create_app|make_app|build_app|get_app|app_factory)\s*\(([^)]*)\)`)
	reWSGIDjango = regexp.MustCompile(`(?m)^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)*get_wsgi_application\s*\(`)
	reNamedApp   = regexp.MustCompile(`(?m)^(app|application|api|server)\s*(?::[^=\n]+)?=[^=]`)
)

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
	if m := reObject.FindStringSubmatch(src); m != nil {
		return target{kind: frameworkKind[m[2]], module: mod, variable: m[1], framework: m[2], file: rel}, true
	}
	if m := reDash.FindStringSubmatch(src); m != nil {
		// server = app.server
		re := regexp.MustCompile(`(?m)^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*` + regexp.QuoteMeta(m[1]) + `\.server\b`)
		if s := re.FindStringSubmatch(src); s != nil {
			return target{kind: WSGI, module: mod, variable: s[1], framework: "Dash", file: rel}, true
		}
	}
	if m := reWSGIDjango.FindStringSubmatch(src); m != nil {
		return target{kind: WSGI, module: mod, variable: m[1], framework: "Django", file: rel}, true
	}
	if m := reFactory.FindStringSubmatch(src); m != nil && factoryNeedsNoArgs(m[2]) {
		if fw, kind, ok := frameworkFromImports(src); ok {
			return target{kind: kind, module: mod, variable: m[1], factory: true, framework: fw, file: rel}, true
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
			return target{kind: fw.kind, module: mod, variable: m[1], framework: fw.name, file: rel}, true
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

// readDeps returns the normalised names of the packages listed in requirements.txt and pyproject.toml.
func readDeps(dir string) map[string]bool {
	deps := map[string]bool{}
	for _, line := range strings.Split(readSource(filepath.Join(dir, "requirements.txt")), "\n") {
		line = strings.TrimSpace(line)
		if i := strings.Index(line, "#"); i >= 0 {
			line = strings.TrimSpace(line[:i])
		}
		if line == "" || strings.HasPrefix(line, "-") {
			continue
		}
		if m := reReqName.FindString(line); m != "" {
			deps[normalize(m)] = true
		}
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
