package pystart

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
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

func launcherArgv(file, variable, kind string) []string {
	return []string{"python", "-c", Launcher, file, variable, kind}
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
			name: "flask with app.run in a main block runs as __main__",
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
			want: launcherArgv("app.py", "app", "wsgi"), kind: Runpy, reason: "start-up code runs",
		},
		{
			name: "flask with init_db in the main block and a run call",
			files: map[string]string{
				"app.py": `import os
from flask import Flask
app = Flask(__name__)

def init_db():
    pass

if __name__ == "__main__":
    init_db()
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5000)))
`,
			},
			want: launcherArgv("app.py", "app", "wsgi"), kind: Runpy,
		},
		{
			// No main guard: gunicorn would import main.py, whose server.run() would then start a dev server on 5000
			// inside the worker and never boot it.
			name: "unguarded factory object with a run call",
			files: map[string]string{
				"main.py": `from flask import Flask
from myapp import create_app

server = create_app()
server.run(port=5000)
`,
			},
			want: launcherArgv("main.py", "server", "wsgi"), kind: Runpy,
		},
		{
			// The factory's result is assigned inside the main block: no module-level app object, but the script starts
			// a server, so the launcher runs it (not `python main.py` with a dev server on 5000).
			name: "indented factory object with a run call in the main block",
			files: map[string]string{
				"main.py": `from myapp import create_app

if __name__ == "__main__":
    server = create_app()
    server.run(port=5000)
`,
			},
			want: launcherArgv("main.py", "", "wsgi"), kind: Runpy,
		},
		{
			name: "flask whose main block only sets up (no run call) still runs as __main__",
			files: map[string]string{
				"app.py": "from flask import Flask\napp = Flask(__name__)\nif __name__ == '__main__':\n    init_db()\n",
			},
			want: launcherArgv("app.py", "app", "wsgi"), kind: Runpy,
		},
		{
			name: "fastapi with uvicorn.run in the main block",
			files: map[string]string{
				"app.py": "import uvicorn\nfrom fastapi import FastAPI\napp = FastAPI()\n\nif __name__ == '__main__':\n    uvicorn.run(app, port=8000)\n",
			},
			want: launcherArgv("app.py", "app", "asgi"), kind: Runpy,
		},
		{
			name: "werkzeug run_simple",
			files: map[string]string{
				"server.py": "from flask import Flask\nfrom werkzeug.serving import run_simple\nserver = Flask(__name__)\nrun_simple('0.0.0.0', 5000, server)\n",
			},
			want: launcherArgv("server.py", "server", "wsgi"), kind: Runpy,
		},
		{
			name: "flask-socketio run",
			files: map[string]string{
				"app.py": "from flask import Flask\nfrom flask_socketio import SocketIO\napp = Flask(__name__)\nsocketio = SocketIO(app)\nsocketio.run(app, port=5000)\n",
			},
			want: launcherArgv("app.py", "app", "wsgi"), kind: Runpy,
		},
		{
			name: "waitress serve",
			files: map[string]string{
				"app.py": "from flask import Flask\nfrom waitress import serve\napp = Flask(__name__)\nserve(app, port=5000)\n",
			},
			want: launcherArgv("app.py", "app", "wsgi"), kind: Runpy,
		},
		{
			name: "bottle run",
			files: map[string]string{
				"app.py": "from bottle import Bottle, run\napp = Bottle()\nrun(app, host='localhost', port=8080)\n",
			},
			want: launcherArgv("app.py", "app", "wsgi"), kind: Runpy,
		},
		{
			name: "dash app.run serves its flask server",
			files: map[string]string{
				"app.py": "import dash\napp = dash.Dash(__name__)\nif __name__ == '__main__':\n    app.run(debug=True)\n",
			},
			want: launcherArgv("app.py", "app.server", "wsgi"), kind: Runpy,
		},
		{
			name: "a function called run or serve and a commented call are not start-up code",
			files: map[string]string{
				"app.py": "from flask import Flask\napp = Flask(__name__)\n\ndef run(x):\n    return x\n\ndef serve(y):\n    return y\n\n# app.run(debug=True)\n",
			},
			want: gunicorn("app:app"), kind: WSGI,
		},
		{
			name: "factory with a run call runs as __main__ and calls the factory",
			files: map[string]string{
				"app.py": "from flask import Flask\n\ndef create_app():\n    return Flask(__name__)\n\nif __name__ == '__main__':\n    create_app().run()\n",
			},
			want: launcherArgv("app.py", "create_app", "wsgi-factory"), kind: Runpy,
		},
		{
			name: "an explicit app object built by a factory with arguments is served, not the factory",
			files: map[string]string{
				"app.py": "from flask import Flask\n\ndef create_app(name):\n    return Flask(name)\n\napp = create_app('production')\n",
			},
			want: gunicorn("app:app"), kind: WSGI,
		},
		{
			name: "an explicit app object built by a factory without arguments is served, not the factory",
			files: map[string]string{
				"main.py": "from fastapi import FastAPI\n\ndef create_app():\n    return FastAPI()\n\napp = create_app()\n",
			},
			want: uvicorn("main:app"), kind: ASGI,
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
			name: "streamlit imported after another import on the same line",
			files: map[string]string{
				"streamlit_app.py": "import os; import streamlit as st\nst.write(os.getcwd())\n",
			},
			want: streamlitArgv("streamlit_app.py"), kind: Streamlit,
		},
		{
			name: "streamlit in a multi-name import",
			files: map[string]string{
				"streamlit_app.py": "import os, streamlit as st\nst.write(os.getcwd())\n",
			},
			want: streamlitArgv("streamlit_app.py"), kind: Streamlit,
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
			name: "streamlit app.py wins over a fastapi api.py",
			files: map[string]string{
				"app.py": "import streamlit as st\nst.title('x')\n",
				"api.py": "from fastapi import FastAPI\napi = FastAPI()\n",
			},
			want: streamlitArgv("app.py"), kind: Streamlit,
		},
		{
			name: "fastapi app.py wins over a streamlit file later in the order",
			files: map[string]string{
				"app.py":       "from fastapi import FastAPI\napp = FastAPI()\n",
				"dashboard.py": "import streamlit as st\nst.title('x')\n",
			},
			want: uvicorn("app:app"), kind: ASGI,
		},
		{
			name: "streamlit page beats a helper module that sorts first",
			files: map[string]string{
				"charts.py":    "import streamlit as st\n\ndef draw(df):\n    st.line_chart(df)\n",
				"dashboard.py": "import streamlit as st\nfrom charts import draw\n\nst.set_page_config(page_title='x')\nst.title('x')\ndraw(None)\n",
			},
			want: streamlitArgv("dashboard.py"), kind: Streamlit,
		},
		{
			name: "streamlit page without top-level calls is found by its main guard, not the helper",
			files: map[string]string{
				"helpers.py": "import streamlit as st\n\ndef show():\n    st.write('x')\n",
				"ui.py":      "import streamlit as st\nimport helpers\n\ndef main():\n    helpers.show()\n\nif __name__ == '__main__':\n    main()\n",
			},
			want: streamlitArgv("ui.py"), kind: Streamlit,
		},
		{
			name: "streamlit_app.py convention",
			files: map[string]string{
				"requirements.txt": "streamlit\n",
				"streamlit_app.py": "import streamlit as st\ndef main():\n    st.write('x')\n",
				"utils.py":         "import streamlit as st\ndef f():\n    pass\n",
			},
			want: streamlitArgv("streamlit_app.py"), kind: Streamlit,
		},
		{
			name: "a vendored bottle.py is not the entry file",
			files: map[string]string{
				"bottle.py": "class Bottle: pass\napp = Bottle()\n",
				"app.py":    "from bottle import Bottle\napp = Bottle()\n",
			},
			want: gunicorn("app:app"), kind: WSGI,
		},
		{
			name: "requirements that include another file",
			files: map[string]string{
				"requirements.txt":     "-r requirements/web.txt\n",
				"requirements/web.txt": "fastapi\n",
				"main.py":              "from x import build\napp = build()\n",
			},
			want: uvicorn("main:app"), kind: ASGI,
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
			name: "function-local Flask app with a run call goes through the launcher",
			files: map[string]string{
				"requirements.txt": "flask\n",
				"app.py":           "from flask import Flask\n\ndef main():\n    app = Flask(__name__)\n    app.run(port=5000, debug=True)\n\nif __name__ == '__main__':\n    main()\n",
			},
			want: launcherArgv("app.py", "", "wsgi"), kind: Runpy, reason: "starts a server",
		},
		{
			name: "function-local app with a run call and no main guard",
			files: map[string]string{
				"run.py": "from flask import Flask\n\ndef start():\n    application = Flask(__name__)\n    application.run(host='0.0.0.0')\n\nstart()\n",
			},
			want: launcherArgv("run.py", "", "wsgi"), kind: Runpy,
		},
		{
			name: "SocketIO object from another module, run call in a function",
			files: map[string]string{
				"extensions.py": "from flask_socketio import SocketIO\nsocketio = SocketIO()\n",
				"server.py":     "from extensions import socketio\nfrom flask_socketio import SocketIO\n\ndef main(app):\n    socketio.run(app, allow_unsafe_werkzeug=True)\n",
			},
			want: launcherArgv("server.py", "", "wsgi"), kind: Runpy,
		},
		{
			name: "uvicorn.run in a function of a script without an app object",
			files: map[string]string{
				"serve.py": "import uvicorn\n\ndef main():\n    uvicorn.run('pkg.app:app', port=8000)\n",
			},
			want: launcherArgv("serve.py", "", "wsgi"), kind: Runpy,
		},
		{
			name: "werkzeug run_simple in a function",
			files: map[string]string{
				"wsgi_app.py": "from werkzeug.serving import run_simple\n\ndef go(app):\n    run_simple('localhost', 5000, app)\n",
			},
			want: launcherArgv("wsgi_app.py", "", "wsgi"), kind: Runpy,
		},
		{
			name: "waitress serve in a function",
			files: map[string]string{
				"prod.py": "from waitress import serve\n\ndef go(app):\n    serve(app, port=8000)\n",
			},
			want: launcherArgv("prod.py", "", "wsgi"), kind: Runpy,
		},
		{
			name: "bottle run",
			files: map[string]string{
				"site.py": "from bottle import route, run\n\n@route('/')\ndef index():\n    return 'x'\n\ndef go():\n    run(host='localhost', port=8080)\n",
			},
			want: launcherArgv("site.py", "", "wsgi"), kind: Runpy,
		},
		{
			name: "gradio demo.launch()",
			files: map[string]string{
				"requirements.txt": "gradio\n",
				"app.py":           "import gradio as gr\n\ndef greet(n):\n    return 'hi ' + n\n\ndemo = gr.Interface(fn=greet, inputs='text', outputs='text')\ndemo.launch()\n",
			},
			want: launcherArgv("app.py", "", "wsgi"), kind: Runpy,
		},
		{
			name: "a FastAPI handler calling subprocess.run is not a server start",
			files: map[string]string{
				"requirements.txt": "fastapi\n",
				"app.py":           "import subprocess\nfrom fastapi import FastAPI\n\napp = FastAPI()\n\n@app.get('/ls')\ndef ls():\n    return subprocess.run(['ls'], capture_output=True).stdout.decode()\n",
			},
			want: uvicorn("app:app"), kind: ASGI,
		},
		{
			name: "asyncio.run, trio.run and anyio.run are not server starts, not even in a Flask file",
			files: map[string]string{
				"requirements.txt": "flask\n",
				"app.py":           "import asyncio, anyio, trio, subprocess\nfrom flask import Flask\n\napp = Flask(__name__)\n\n@app.route('/')\ndef index():\n    asyncio.run(work())\n    trio.run(w)\n    anyio.run(w)\n    subprocess.run(['true'])\n    return 'x'\n",
			},
			want: gunicorn("app:app"), kind: WSGI,
		},
		{
			name: "chain.run and agent.run in a Flask handler are not server starts",
			files: map[string]string{
				"requirements.txt": "flask\nlangchain\n",
				"app.py":           "from flask import Flask\n\napp = Flask(__name__)\n\n@app.route('/ask')\ndef ask():\n    answer = chain.run('q')\n    return agent.run(answer)\n",
			},
			want: gunicorn("app:app"), kind: WSGI,
		},
		{
			name: "a renamed Flask object is a receiver too",
			files: map[string]string{
				"requirements.txt": "flask\n",
				"web.py":           "from flask import Flask\n\nweb = Flask(__name__)\n\nif __name__ == '__main__':\n    web.run(port=5000)\n",
			},
			want: launcherArgv("web.py", "web", "wsgi"), kind: Runpy,
		},
		{
			name: "a script that only calls subprocess.run is a plain script",
			files: map[string]string{
				"tool.py": "import subprocess\nsubprocess.run(['true'])\n",
			},
			want: []string{"python", "tool.py"}, kind: Script,
		},
		{
			name: "click group with an app object: still the launcher, which serves the app when the CLI returns",
			files: map[string]string{
				"requirements.txt": "flask\nclick\n",
				"app.py":           "import click\nfrom flask import Flask\n\napp = Flask(__name__)\n\n@click.group()\ndef cli():\n    pass\n\nif __name__ == '__main__':\n    cli()\n",
			},
			want: launcherArgv("app.py", "app", "wsgi"), kind: Runpy,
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
			if strings.Contains(got.Display(), "<launcher>") != (tc.kind == Runpy) || strings.Contains(got.Display(), "_PostImportFinder") {
				t.Errorf("display = %q: the launcher source must not be logged", got.Display())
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

func TestPlansNameTheServerTheyNeedAndWhatToDoWithout(t *testing.T) {
	dir := t.TempDir()
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("app.py", "from flask import Flask\napp = Flask(__name__)\n")
	g := Detect(dir, "8080")
	if g.Needs != "gunicorn" || !reflect.DeepEqual(g.Flags, []string{NoControlSocket}) || g.Fallback == nil {
		t.Fatalf("gunicorn plan = %+v", g)
	}
	if want := launcherArgv("app.py", "app", "wsgi"); !reflect.DeepEqual(g.Fallback.Argv, want) {
		t.Errorf("fallback = %q, want %q", g.Fallback.Argv, want)
	}

	write("app.py", "from fastapi import FastAPI\napp = FastAPI()\n")
	u := Detect(dir, "8080")
	if u.Needs != "uvicorn" || u.Fallback == nil || !reflect.DeepEqual(u.Fallback.Argv, []string{"python", "app.py"}) {
		t.Fatalf("uvicorn plan = %+v", u)
	}

	write("app.py", "from flask import Flask\napp = Flask(__name__)\nif __name__ == '__main__':\n    app.run()\n")
	if r := Detect(dir, "8080"); r.Needs != "" || r.Fallback != nil || len(r.Flags) != 0 {
		t.Fatalf("the launcher needs no server module: %+v", r)
	}
}

func TestLauncherIsValidPython(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("no python3")
	}
	cmd := exec.Command(py, "-I", "-c", "import sys; compile(sys.stdin.read(), 'launcher', 'exec')")
	cmd.Stdin = strings.NewReader(Launcher)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("launcher does not compile: %v\n%s", err, out)
	}
}

func TestReadDepsFollowsIncludesOneLevel(t *testing.T) {
	dir := t.TempDir()
	files := map[string]string{
		"requirements.txt":        "-r requirements/web.txt\n--requirement=base.txt\n-r ../outside.txt\nflask\n",
		"requirements/web.txt":    "FastAPI\n-r deeper.txt\n",
		"requirements/deeper.txt": "streamlit\n",
		"base.txt":                "bottle\n",
	}
	for name, content := range files {
		p := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	deps := readDeps(dir)
	for _, want := range []string{"flask", "fastapi", "bottle"} {
		if !deps[want] {
			t.Errorf("missing %q in %v", want, deps)
		}
	}
	if deps["streamlit"] {
		t.Errorf("followed an include two levels deep: %v", deps)
	}
}

// Detection must stay linear in a file's size: whole-file checks once per file, not once per line.
func TestServerStartsIsFastOnLargeFiles(t *testing.T) {
	if raceEnabled {
		t.Skip("timing is meaningless under the race detector")
	}
	var b strings.Builder
	b.WriteString("from flask import Flask\nimport json\n")
	for b.Len() < 256<<10 { // the old per-line whole-file checks took over a minute on half this
		b.WriteString("x = json.dumps({'a': 1})\n")
	}
	src := b.String()
	start := time.Now()
	if serverStarts(src) {
		t.Fatal("no line starts a server")
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("serverStarts on %d bytes took %s", len(src), took)
	}
}

func TestSelfFactoryReceiverStartsAServer(t *testing.T) {
	src := "from myapp import create_app\n\nclass Runner:\n    def go(self):\n        self.server = create_app()\n        self.server.run(port=5000)\n"
	if !serverStarts(src) {
		t.Fatal("self.server.run() on a factory's result starts a server")
	}
}

// Many large helper modules importing streamlit: the import lookup must not be quadratic in the number of files.
func TestDetectIsFastWithManyLargeFiles(t *testing.T) {
	if raceEnabled {
		t.Skip("timing is meaningless under the race detector")
	}
	dir := t.TempDir()
	body := strings.Repeat("x = 1\n", 100<<10/6)
	for i := 0; i < 100; i++ {
		name := filepath.Join(dir, "helper"+strconv.Itoa(i)+".py")
		next := "helper" + strconv.Itoa((i+1)%100)
		if err := os.WriteFile(name, []byte("import streamlit as st\nimport "+next+"\n"+body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	start := time.Now()
	_ = Detect(dir, "8080")
	if took := time.Since(start); took > 5*time.Second {
		t.Fatalf("Detect over 100 files of 100 KiB took %s", took)
	}
}
