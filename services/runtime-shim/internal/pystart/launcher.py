# runtime-shim start-python launcher. Embedded in the Go binary and run as
#   python -c <this file> <entry file> <variable> <kind>
# so nothing is added to the image. kind is wsgi, asgi, wsgi-factory or asgi-factory.
#
# It runs the entry script as __main__ (so `init_db()`, `db.create_all()`, seeding or a scheduler start under
# `if __name__ == "__main__":` all happen) with the usual "start the dev server" calls redirected to a production-style
# server on 0.0.0.0:$PORT: no debugger, no reloader, one process. If the script returns without having started a
# server, the app object it defined is served instead.
import os
import runpy
import sys
import threading

try:
    PORT = int(os.environ.get("PORT") or "8080")
except ValueError:
    PORT = 8080
HOST = "0.0.0.0"
THREADS = 8

entry, variable, kind = sys.argv[1], sys.argv[2], sys.argv[3]
entry = os.path.abspath(entry)
sys.path.insert(0, os.path.dirname(entry))
sys.argv = [entry]

_state = threading.local()
_started = threading.Event()


def log(msg):
    sys.stderr.write("runtime-shim start-python: %s\n" % msg)
    sys.stderr.flush()


def _import(name):
    try:
        return __import__(name, fromlist=["_"])
    except Exception:  # not installed, or broken: the app would not have worked either
        return None


def serve_wsgi(app, prefer_werkzeug=False):
    """Serve a WSGI app: waitress when installed (threaded, no fork, no /dev/shm), else werkzeug, else wsgiref."""
    _started.set()
    waitress = None if prefer_werkzeug else _import("waitress")
    if waitress is not None:
        log("serving WSGI with waitress on %s:%d" % (HOST, PORT))
        _orig["waitress.serve"](app, host=HOST, port=PORT, threads=THREADS, ident="easier")
        return
    serving = _import("werkzeug.serving")
    if serving is not None:
        log("serving WSGI with werkzeug on %s:%d" % (HOST, PORT))
        _orig["run_simple"](HOST, PORT, app, threaded=True, use_reloader=False, use_debugger=False)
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
    _started.set()
    for key in ("host", "port", "uds", "fd", "reload", "reload_dirs", "reload_includes", "reload_excludes",
                "reload_delay", "workers", "debug"):
        kwargs.pop(key, None)
    log("serving ASGI with uvicorn on %s:%d" % (HOST, PORT))
    _orig["uvicorn.run"](app, host=HOST, port=PORT, reload=False, workers=None, **kwargs)


_orig = {}


def patch():
    werkzeug = _import("werkzeug.serving")
    if werkzeug is not None:
        _orig["run_simple"] = werkzeug.run_simple

        def run_simple(hostname, port, application, *args, **kwargs):
            serve_wsgi(application, prefer_werkzeug=getattr(_state, "werkzeug", False))

        werkzeug.run_simple = run_simple

    flask = _import("flask")
    if flask is not None:
        def flask_run(self, host=None, port=None, debug=None, load_dotenv=True, **options):
            serve_wsgi(self, prefer_werkzeug=getattr(_state, "werkzeug", False))

        flask.Flask.run = flask_run

    waitress = _import("waitress")
    if waitress is not None:
        _orig["waitress.serve"] = waitress.serve

        def waitress_serve(app, **kwargs):
            for key in ("host", "port", "listen", "unix_socket", "unix_socket_perms", "sockets"):
                kwargs.pop(key, None)
            kwargs.setdefault("threads", THREADS)
            _started.set()
            log("serving WSGI with waitress on %s:%d" % (HOST, PORT))
            _orig["waitress.serve"](app, host=HOST, port=PORT, **kwargs)

        waitress.serve = waitress_serve

    uvicorn = _import("uvicorn")
    if uvicorn is not None:
        _orig["uvicorn.run"] = uvicorn.run
        uvicorn.run = serve_asgi

    source = ""
    try:
        with open(entry, encoding="utf-8", errors="replace") as f:
            source = f.read()
    except OSError:
        pass

    if "quart" in source:
        quart = _import("quart")
        if quart is not None:
            quart.Quart.run = lambda self, *a, **k: serve_asgi(self)

    if "flask_socketio" in source:
        fsio = _import("flask_socketio")
        if fsio is not None:
            original = fsio.SocketIO.run

            def socketio_run(self, app, host=None, port=None, **kwargs):
                for key in ("host", "port", "debug", "use_reloader", "reloader_options", "log_output"):
                    kwargs.pop(key, None)
                _started.set()
                _state.werkzeug = True  # websockets need werkzeug's server in threading mode, not waitress
                try:
                    original(self, app, host=HOST, port=PORT, debug=False, use_reloader=False,
                             allow_unsafe_werkzeug=True, **kwargs)
                finally:
                    _state.werkzeug = False

            fsio.SocketIO.run = socketio_run

    if "bottle" in source:
        bottle = _import("bottle")
        if bottle is not None:
            def bottle_run(app=None, *args, **kwargs):
                if app is None or isinstance(app, str):
                    app = bottle.default_app()
                serve_wsgi(app)

            bottle.run = bottle_run


def resolve(namespace, dotted):
    obj = namespace
    for i, part in enumerate(dotted.split(".")):
        obj = obj[part] if i == 0 else getattr(obj, part)
    return obj


def main():
    patch()
    namespace = runpy.run_path(entry, run_name="__main__")
    if _started.is_set():
        return  # a server ran and returned (it was stopped): nothing left to do
    factory = kind.endswith("-factory")
    if not variable:
        log("the script returned without starting a server and defines no app object; nothing to serve")
        return
    try:
        obj = resolve(namespace, variable)
    except (KeyError, AttributeError):
        log("the script returned without starting a server and defines no %r" % variable)
        raise SystemExit(1)
    if factory:
        obj = obj()
    if kind.startswith("asgi"):
        serve_asgi(obj)
    else:
        serve_wsgi(obj)


main()
