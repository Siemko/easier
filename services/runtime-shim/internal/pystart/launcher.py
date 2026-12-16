# runtime-shim start-python launcher. Embedded in the Go binary and run as
#   python -c <this file> <entry file> <variable> <kind>
# so nothing is added to the image. kind is wsgi, asgi, wsgi-factory or asgi-factory; variable is empty when the script
# has no top-level app object (it starts its server from a function).
#
# It runs the entry script as __main__ (so `init_db()`, `db.create_all()`, seeding or a scheduler start under
# `if __name__ == "__main__":` all happen) with the usual "start the dev server" calls redirected to a production-style
# server on 0.0.0.0:$PORT: no debugger, no reloader, one process. If the script returns (or exits, like a click or
# argparse command line does when it was given no arguments) without having started a server, the app object it defined
# is served instead.
#
# Nothing but the standard library's always-loaded modules is imported before the script runs: the server libraries are
# patched when the script (or anything it imports) first imports them, through an import hook. Importing flask or
# werkzeug here first would break a script that begins with `eventlet.monkey_patch()` or `gevent.monkey.patch_all()`.
import os
import sys

try:
    PORT = int(os.environ.get("PORT") or "8080")
except ValueError:
    PORT = 8080
HOST = "0.0.0.0"
THREADS = 8

entry, variable, kind = sys.argv[1], sys.argv[2], sys.argv[3]
entry = os.path.abspath(entry)
root = os.getcwd()
# The same sys.path as `uvicorn app.main:app` (the project root first), then the script's own directory as for
# `python app/main.py`.
for _path in reversed([root] + ([os.path.dirname(entry)] if os.path.dirname(entry) != root else [])):
    sys.path.insert(0, _path)
sys.argv = [entry]

_started = []  # non-empty once a server was started (a list: no threading import before the app's monkey-patching)
_flags = {"werkzeug": False}
_orig = {}


def log(msg):
    sys.stderr.write("runtime-shim start-python: %s\n" % msg)
    sys.stderr.flush()


def _import(name):
    try:
        return __import__(name, fromlist=["_"])
    except Exception:  # not installed, or broken: the app would not have worked either
        return None


def _drain_on_sigterm():
    """On SIGTERM stop waitress the way Ctrl-C does: it stops accepting and gives requests in flight a few seconds."""
    try:
        import signal

        def handler(signum, frame):
            raise SystemExit(0)

        signal.signal(signal.SIGTERM, handler)
    except Exception:  # not the main thread
        pass


def serve_wsgi(app, prefer_werkzeug=False):
    """Serve a WSGI app: waitress when installed (threaded, no fork, no /dev/shm), else werkzeug, else wsgiref."""
    _started.append(1)
    waitress = None if prefer_werkzeug else _import("waitress")
    if waitress is not None:
        log("serving WSGI with waitress on %s:%d" % (HOST, PORT))
        _drain_on_sigterm()
        _orig.get("waitress.serve", waitress.serve)(app, host=HOST, port=PORT, threads=THREADS, ident="easier")
        return
    serving = _import("werkzeug.serving")
    if serving is not None:
        log("serving WSGI with werkzeug on %s:%d" % (HOST, PORT))
        _orig.get("run_simple", serving.run_simple)(HOST, PORT, app, threaded=True, use_reloader=False, use_debugger=False)
        return
    from socketserver import ThreadingMixIn
    from wsgiref.simple_server import WSGIRequestHandler, WSGIServer, make_server

    class Threaded(ThreadingMixIn, WSGIServer):
        daemon_threads = True

    log("serving WSGI with wsgiref on %s:%d" % (HOST, PORT))
    make_server(HOST, PORT, app, server_class=Threaded, handler_class=WSGIRequestHandler).serve_forever()


def serve_asgi(app, **kwargs):
    uvicorn = _import("uvicorn")
    if uvicorn is None:
        raise SystemExit("runtime-shim start-python: uvicorn is not installed, cannot serve an ASGI app")
    _started.append(1)
    for key in ("host", "port", "uds", "fd", "reload", "reload_dirs", "reload_includes", "reload_excludes",
                "reload_delay", "workers", "debug"):
        kwargs.pop(key, None)
    log("serving ASGI with uvicorn on %s:%d" % (HOST, PORT))
    _orig.get("uvicorn.run", uvicorn.run)(app, host=HOST, port=PORT, reload=False, workers=None, **kwargs)


# --- the patches, applied when a module has finished importing -------------------------------------------------------
#
# A patch replaces a function or method with ours and keeps the original in _orig. It is applied every time the module
# finishes executing, not once: `importlib.reload(uvicorn.main)` runs the module again and gives it a new, unpatched
# `run`, and the patch has to be put back. A function that already is ours is left alone (a loader wrapped twice, or a
# module patched at start-up and then imported through the hook).

_patchers = {}


def _patches(name):
    def register(fn):
        _patchers[name] = fn
        return fn

    return register


def _rebind(original, new, skip):
    """Point every module-level alias of `original` at `new`: `from uvicorn import run` bound it before we patched."""
    for mod in list(sys.modules.values()):
        if mod is None or mod is skip:
            continue
        try:
            for key, value in list(vars(mod).items()):
                if value is original:
                    setattr(mod, key, new)
        except Exception:  # a lazy or exotic module: leave it alone
            pass


def _replace(owner, attr, key, make):
    """owner.attr = make(original), remembering the original as _orig[key]; aliases of it are rebound too."""
    original = getattr(owner, attr)
    if getattr(original, "_easier_patched", False):
        return
    new = make(original)
    try:
        new._easier_patched = True
    except AttributeError:
        pass
    _orig[key] = original
    setattr(owner, attr, new)
    if not isinstance(owner, type):
        _rebind(original, new, skip=owner)
    return new


@_patches("werkzeug.serving")
def _patch_werkzeug(module):
    def make(original):
        def run_simple(hostname, port, application, *args, **kwargs):
            serve_wsgi(application, prefer_werkzeug=_flags["werkzeug"])

        return run_simple

    _replace(module, "run_simple", "run_simple", make)


def _load_dotenv(load_dotenv):
    """What Flask.run does first: read .env / .flaskenv (when python-dotenv is installed)."""
    if not load_dotenv:
        return
    try:
        from flask import cli

        try:
            from flask.helpers import get_load_dotenv

            wanted = get_load_dotenv(load_dotenv)
        except ImportError:  # Flask < 2.2
            wanted = load_dotenv
        if wanted:
            cli.load_dotenv()
    except Exception as exc:
        log("could not load .env files: %s" % exc)


@_patches("flask.app")
def _patch_flask(module):
    def make(original):
        def flask_run(self, host=None, port=None, debug=None, load_dotenv=True, **options):
            _load_dotenv(load_dotenv)
            serve_wsgi(self, prefer_werkzeug=_flags["werkzeug"])

        return flask_run

    _replace(module.Flask, "run", "flask.run", make)


@_patches("waitress")
def _patch_waitress(module):
    def make(original):
        def waitress_serve(app, **kwargs):
            for key in ("host", "port", "listen", "unix_socket", "unix_socket_perms", "sockets"):
                kwargs.pop(key, None)
            kwargs.setdefault("threads", THREADS)
            _started.append(1)
            log("serving WSGI with waitress on %s:%d" % (HOST, PORT))
            _drain_on_sigterm()
            _orig["waitress.serve"](app, host=HOST, port=PORT, **kwargs)

        return waitress_serve

    _replace(module, "serve", "waitress.serve", make)


@_patches("uvicorn.main")
def _patch_uvicorn(module):
    # uvicorn/__init__.py does `from uvicorn.main import run`: when uvicorn is imported through the hook, this runs before
    # that line and `uvicorn.run` is ours; when it was imported before the launcher (a .pth file, sitecustomize), the
    # public `uvicorn.run` is an alias of the original and _replace rebinds it.
    _replace(module, "run", "uvicorn.run", lambda original: serve_asgi)


@_patches("quart.app")
def _patch_quart(module):
    def make(original):
        def quart_run(self, *args, **kwargs):
            serve_asgi(self)

        return quart_run

    _replace(module.Quart, "run", "quart.run", make)


@_patches("flask_socketio")
def _patch_socketio(module):
    def make(original):
        def socketio_run(self, app, host=None, port=None, **kwargs):
            # allow_unsafe_werkzeug is passed explicitly below: a caller's own would be "multiple values for keyword argument".
            for key in ("host", "port", "debug", "use_reloader", "reloader_options", "log_output", "allow_unsafe_werkzeug"):
                kwargs.pop(key, None)
            _started.append(1)
            _flags["werkzeug"] = True  # websockets need werkzeug's server in threading mode, not waitress
            try:
                original(self, app, host=HOST, port=PORT, debug=False, use_reloader=False, allow_unsafe_werkzeug=True,
                         **kwargs)
            finally:
                _flags["werkzeug"] = False

        return socketio_run

    _replace(module.SocketIO, "run", "socketio.run", make)


@_patches("bottle")
def _patch_bottle(module):
    def make(original):
        def bottle_run(app=None, *args, **kwargs):
            if app is None or isinstance(app, str):
                app = module.default_app()
            serve_wsgi(app)

        return bottle_run

    _replace(module, "run", "bottle.run", make)


def _apply(name, module):
    patcher = _patchers.get(name)
    if patcher is None:
        return
    try:
        patcher(module)
    except Exception as exc:  # the app is better off with its own server call than with a broken launcher
        log("could not patch %s: %s: %s" % (name, type(exc).__name__, exc))


class _PostImportFinder:
    """Applies a patch to a module right after its code ran, and before whoever imported it gets it. It stays installed:
    a module that is imported again (importlib.reload) gets its patch again."""

    def __init__(self):
        self._busy = set()

    def find_spec(self, fullname, path=None, target=None):
        if fullname not in _patchers or fullname in self._busy:
            return None
        self._busy.add(fullname)
        try:
            spec = None
            for finder in sys.meta_path:
                if finder is self or not hasattr(finder, "find_spec"):
                    continue
                spec = finder.find_spec(fullname, path, target)
                if spec is not None:
                    break
        finally:
            self._busy.discard(fullname)
        loader = getattr(spec, "loader", None)
        if spec is None or loader is None or not hasattr(loader, "exec_module"):
            return spec
        if getattr(loader.exec_module, "_easier_hook", False):
            return spec  # this loader was wrapped by an earlier lookup
        original = loader.exec_module

        def exec_module(module, _original=original, _name=fullname):
            _original(module)
            _apply(_name, module)

        exec_module._easier_hook = True
        try:
            loader.exec_module = exec_module
        except (AttributeError, TypeError):
            log("cannot patch %s: its loader can't be wrapped" % fullname)
        return spec


def install_patches():
    sys.meta_path.insert(0, _PostImportFinder())
    for name in list(_patchers):  # imported before the hook (a sitecustomize): patch what is there
        if name in sys.modules:
            _apply(name, sys.modules[name])


# --- running the script -------------------------------------------------------------------------------------------------


def resolve(namespace, dotted):
    obj = namespace
    for i, part in enumerate(dotted.split(".")):
        obj = obj[part] if i == 0 else getattr(obj, part)
    return obj


def run_entry():
    """Run the entry script as __main__ in a module of its own (so its globals survive an exit) and return them."""
    module = type(sys)("__main__")
    module.__file__ = entry
    module.__package__ = ""
    module.__cached__ = None
    module.__spec__ = None
    sys.modules["__main__"] = module
    with open(entry, "rb") as f:
        code = compile(f.read(), entry, "exec")
    try:
        exec(code, module.__dict__)
    except SystemExit as exc:
        if _started:
            raise  # a server ran and the script ended the process: honour it
        # A command line (click, argparse, typer) that ran with no arguments printed its usage and exited with 0 or 2 (or
        # with no code): the app is still served. Any other exit is the script failing on purpose (`sys.exit(1)`,
        # `sys.exit("FATAL: DATABASE_URL is not set")`): it ends the process as `python app.py` would, not hidden behind
        # a server that then looks healthy.
        if exc.code not in (None, 0, 2):
            raise
        return module.__dict__, exc
    return module.__dict__, None


def main():
    install_patches()
    namespace, exited = run_entry()
    if _started:
        return  # a server ran and returned (it was stopped): nothing left to do
    if not variable:
        if exited is not None:
            raise exited
        log("the script returned without starting a server and defines no app object; nothing to serve")
        return
    try:
        obj = resolve(namespace, variable)
    except (KeyError, AttributeError):
        if exited is not None:
            raise exited
        log("the script returned without starting a server and defines no %r" % variable)
        raise SystemExit(1)
    if exited is not None:
        log("the script exited (%s) without starting a server: serving %r instead" % (exited.code, variable))
    if kind.endswith("-factory"):
        obj = obj()
    if kind.startswith("asgi"):
        serve_asgi(obj)
    else:
        serve_wsgi(obj)


main()
