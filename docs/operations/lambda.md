# Server apps on AWS Lambda

With `DynamicRuntime=lambda` on the control-plane stack, stateless server apps are built by the data plane's
CodeBuild project and run on Lambda (`apps/control-plane/src/lambda-runtime.ts`); apps using SQLite run on ECS with
`ContainerRuntime=ecs` ([SQLite apps on ECS Fargate + EFS](containers.md)) and are refused (422) otherwise. A deploy answers 202 while the release builds; the previous release keeps serving. Each
rollout publishes an immutable Lambda version and the IAP invokes exactly the version ARN in the app's route, so
nothing served changes until the activation transaction commits (which also writes the IAP sync events). Rollbacks to
a server release switch to its version instantly; config/secret changes publish a new version.

Who may deploy server apps is `DynamicRuntimeAllowlist` (comma-separated app-owner emails, or `*` for everyone; empty
means nobody and is rejected by the stack while `DynamicRuntime=lambda`). A failed build's status carries the last ~50
lines of its CodeBuild log (`build.log_tail`, the app's secrets redacted before any truncation, at most 8 KB; an empty
log is read once more on a later pass, for CloudWatch delivery lag). Only the app's editors see it; the dashboard
renders it as text and the CLI strips terminal escape sequences. A rollout that keeps hitting concurrent changes to
the function backs off (10 s, 20 s, 40 s, 80 s) and fails the build after 5 attempts; config syncs retry with backoff
capped at 10 minutes.

Images live in three ECR repositories of the data plane:

- `easier-<env>/apps` (output `EcrRepositoryUri`): app images only. The builder may push there but not read; Lambda
  and the control-plane role read them.
- `easier-<env>/runtime-shim` (output `RuntimeShimRepositoryUri`): the runtime shim only, the one image of the
  account a build may pull.
- `easier-<env>/platform` (output `PlatformRepositoryUri`): the control-plane and IAP images, pulled by the ECS task
  execution roles; builds can't read them. `ControlPlaneImageUri` / `IapImageUri` only accept images from a
  `.../platform` repository (or public.ecr.aws / ghcr.io), never from `apps`.

Every app image is wrapped by the runtime shim (`services/runtime-shim`), which starts the app and redacts the values
of the variables listed in `EASIER_REDACT_KEYS` (set by the control plane to the app's secret keys) from its logs.
The builder copies the shim from `<runtime-shim repo>:runtime-shim-<version>`, which must be published before builds
run, and again whenever the shim changes (bump the version; tags are immutable). The version is the control-plane
stack's `RuntimeShimVersion` (passed to every build and recorded on it) or, when that is empty, the data-plane stack's
`RuntimeShimVersion`:

```bash
REGISTRY=378529104742.dkr.ecr.eu-west-1.amazonaws.com
SHIM=$REGISTRY/easier-hosted-dev/runtime-shim
PLATFORM=$REGISTRY/easier-hosted-dev/platform
aws ecr get-login-password --profile private --region eu-west-1 | docker login --username AWS --password-stdin "$REGISTRY"
docker buildx build --platform linux/arm64 -t "$SHIM:runtime-shim-0.3.2" --push services/runtime-shim
docker buildx build --platform linux/arm64 -f apps/control-plane/Dockerfile -t "$PLATFORM:cp-<tag>" --push .
docker buildx build --platform linux/arm64 -f services/iap/Dockerfile -t "$PLATFORM:iap-<tag>" --push services/iap
```

Before building, the builder drops traffic from build containers to the CodeBuild credentials endpoint
(`169.254.170.2`) and the instance metadata service (`169.254.169.254`, and `fd00:ec2::254` via `ip6tables` when IPv6
is enabled) in iptables `FORWARD`/`DOCKER-USER`, verifies the rules exist, and runs a self-test container on the
bridge network: the build fails if either endpoint returns any HTTP response. The CodeBuild agent itself keeps access.
`docker build` never gets `--network host` / `--allow network.host`, so BuildKit refuses `RUN --network=host`. To
check it end to end in an environment, deploy a server app with this `Dockerfile`; the build must succeed (it fails if
either endpoint answers):

```dockerfile
FROM public.ecr.aws/docker/library/alpine:3.21
RUN apk add --no-cache curl
RUN if curl -s -m 5 -o /dev/null -w '%{http_code}' http://169.254.170.2/ | grep -qv '^000$'; then echo "credentials endpoint reachable" && exit 1; fi
RUN if curl -s -m 5 -o /dev/null -w '%{http_code}' http://169.254.169.254/latest/meta-data/ | grep -qv '^000$'; then echo "IMDS reachable" && exit 1; fi
COPY server.js /app/server.js
CMD ["sh", "-c", "echo up; sleep 3600"]
```

Enabling it: store the data-plane stack's ExternalId as a plain-string secret (e.g. `easier/hosted-dev/env-external-id`),
update the data-plane stack, publish the shim image, then update the control-plane stack with `DynamicRuntime=lambda`,
`EnvExternalIdSecretArn=<full secret ARN>` and `DynamicRuntimeAllowlist`. `DynamicRuntime=disabled` turns it off.

### Which releases are server apps

`isDynamicRelease` (`apps/control-plane/src/store/server-release.ts`) decides, from the deployed files, between static
hosting (or a static build) and the server runtime. The rule: **a release is a server release only when the builder
will actually build and start it**; anything else keeps today's behaviour. The control plane and the builder make the
same decision (below). A release is a **server app** when any of these holds:

- it has a root `server.ts`, `index.ts`, `server.js`, `index.js` or `app.py` (with a root `index.html`, `index.js` and
  `index.ts` are browser scripts and don't count);
- **Node**, with **no `build` script** (the server image runs `bun install`, never `build` — Next.js in server mode, below,
  is the one exception; a project with a `build` script is a static build: Vite, Create React App, `tsc` +
  `node dist/index.js`, Next's `output: "export"`):
  - its `package.json` lists a server framework in `dependencies` (`express`, `hono`, `@hono/node-server`, `fastify`,
    `koa`, `@nestjs/core`, `h3`, `polka`, `restify`, `socket.io`, `elysia`; not `ws`, which is mostly a client library)
    and has a `start` script, or a `main` that names a file in the release (`src/index.js`); or
  - its `start` script is `node|bun|tsx|ts-node [flags] <file>` and that file is a script (`.js`, `.mjs`, `.cjs`, `.ts`,
    `.mts`, `.cts`, `.jsx`, `.tsx`) in the release (a plain `node:http` server with no framework). `tsx watch <file>`
    and `ts-node dev <file>` run the file after the subcommand. `bun index.html` is Bun's static dev server, so it stays
    static, as does anything that isn't a script. Deno isn't in the Node image, so `deno run` is not enough;
  - a `start` script is read as the **last command of an `a && b; c` chain** (`prisma migrate deploy && node
    src/index.js` is a server, `npm run build:css && serve out` is a static server), and one that only runs another script
    (`npm run dev`, `bun run serve`, `pnpm run x`) as that script, one level deep: it is what the image's `bun run start`
    ends up running;
  - a `start` script that is a static file server (`serve`, `npx serve`, `npx serve@latest out`, `http-server`,
    `live-server`, `vite`, `vite preview`, `astro preview`, `next export`, …; a `@version` after the name is fine) is
    never a server signal;
  - **Next.js in server mode**: `next` in `dependencies`, a `start` script that isn't a static file server (`serve out` serves
    a static export) and no `output: "export"` in `next.config.*`.
    It has a `build` script, which the Next image runs itself (`npm ci` or `npm install`, then `npm run build`). If that
    build makes a static export (Next writes `export-detail.json`, with the export's folder, only then; an uploaded `out/`
    and a stale `export-detail.json` in any top-level folder, dot-folders included, are removed before the build; so a
    Next.js app can't keep source files of its own in a folder named `out/`), the image serves that folder with `serve`
    instead of running `next start` (which refuses an export config): a static export the config analysis below takes
    for a server still works, as a server. The analysis is therefore cautious towards "server": anything that could
    change what the exported config is built from (an alias, a call made for its effect, `Object.assign`, a method
    call, `delete`, a computed write, a conditional or in-function assignment, any use of `module.exports` other than setting it at the top level) makes it one; helpers the config isn't
    built from (`path.join(…)`, `dotenv.config()`) don't.
    `next.config.*` is **parsed, not scanned** (`store/next-config.ts`): TypeScript is stripped with `Bun.Transpiler` (the
    control plane runs on Bun) and the JavaScript is parsed with [acorn](https://github.com/acornjs/acorn) (pinned; tiny,
    maintained, no dependencies, the parser under ESLint's espree and webpack), so strings, template literals (nested
    ones too), comments and regular expressions can't be mistaken for the setting. It counts when the **exported** config
    (`export default`, `module.exports = …`, `exports.default = …`, `export { x as default }`) is an object with a property
    `output` (quoted or not) whose value is the string `"export"` (a template literal without substitutions too), the last
    one winning, directly or through a `const` it refers to, a `...spread`, a wrapper call (`withBundleAnalyzer(config)`,
    `withSentryConfig(config, {…})`: its arguments are read) or a function returning it (`() => ({…})`), or when
    `nextConfig.output = "export"` is a top-level statement. Anything **dynamic is a server**: a conditional or computed
    value (`output: process.env.X ? "export" : undefined`, `output: mode`), an assignment inside `if`, a loop or `try`
    (`if (process.env.X) config.output = "export"`), a function with several `return`s that disagree, a config built by a
    function call. The analysis is **bounded** (it runs on the request thread): each declaration is evaluated once, a
    config that takes more than 10,000 syntax-node visits or is larger than 256 KB counts as a server (logged). A config that can't be parsed is treated as a server too, and logged (`could not parse next.config.mjs`);
- **Python**: a top-level `.py` file (not a test or `setup.py`), or `app/main.py` (the FastAPI tutorial layout; the
  launcher looks there too, and nowhere else below the root), imports `flask`, `fastapi`, `starlette`, `quart`,
  `litestar`, `django`, `bottle`, `streamlit`, `gradio` or `dash`, and the release has a `requirements.txt` or
  `pyproject.toml`, **or** that file is named like an entry (`main.py`, `app.py`, `server.py`, `api.py`, `wsgi.py`,
  `asgi.py`, `application.py`, `streamlit_app.py`, `Home.py`, `app/main.py`). A release with a root `index.html` and no
  Python dependency file is a static site with a dev script: the Python rule is skipped. What the image installs:
  - `requirements.txt`: as it is;
  - no `requirements.txt` but a `pyproject.toml` (uv, Poetry): **the control plane** turns it into pip requirement lines
    (`store/python-requirements.ts`, unit-tested; the TOML is read with [smol-toml](https://github.com/squirrelchat/smol-toml),
    pinned: a spec-compliant TOML 1.0 parser with no dependencies, so an unusual but valid `pyproject.toml` always parses,
    which Bun's built-in TOML does not promise) and adds them to the build's source archive as **`.easier-requirements.txt`**.
    That file exists only in the staged build archive, never in the release's stored or served files; a file of that name in
    an upload is dropped, so the builder only reads the generated one, and an app's own `.dockerignore` gets a
    `!.easier-requirements.txt` line so a `.*` pattern can't remove it. The Dockerfile runs `pip install -r
    .easier-requirements.txt` when it is there and there is no `requirements.txt`; the build log gets the file's
    `# easier:` lines (what was skipped or chosen), not the file (pip names each package it installs), and a failed install
    **fails the build**. `git` is installed into the image (`apt-get`, python:3.12-slim has none) only when a line is a
    `git+` reference. **Every line written is validated**: a PEP 508 requirement (name, extras, version specifiers, an
    optional `@ URL`, an optional marker), a `./path`, one of the two index options built from a validated URL, or a
    one-line ASCII note; nothing else can reach the file, so an option smuggled into a dependency (`foo>=1 --extra-index-url
    …`) or a line break in a `python`/`platform`/marker value refuses the deploy (422, naming the dependency, never echoing the
    entry). Poetry `python` selectors are evaluated against Python 3.12.16 (the newest 3.12 patch when this was written: the
    tag floats; `>3.12` holds, `<3.12.5` doesn't), compared as Poetry does on the full version: `<=3.12` and `!=3.12` mean
    3.12.0, only `==3.12` is any 3.12.x. In a `[tool.uv.workspace]`, member lookup has a total work budget: patterns that
    take too long against the deploy's folders refuse it (422). What is
    read: `[project].dependencies` and Poetry's `[tool.poetry.dependencies]` (minus `python`). Poetry constraints become
    pip's: `^`, `~`, `~=`, wildcards, pre-release bounds kept (`^1.2.3rc1` → `>=1.2.3rc1,<2`); with `||` or `|` the **last**
    alternative is installed (pip can't OR specifiers, and projects list them ascending: `^2.3 || ^3.0` installs
    `>=3.0,<4`); in a list of constraints the first entry whose `python` selector matches 3.12 (and `platform` matches
    Linux) is used, and a `python` or `platform` key in a table is evaluated for the image (Python 3.12, Linux: pywin32 with
    `platform = "win32"` is dropped) instead of becoming a marker; `markers` are kept; `extras` may be a list or a string;
    `optional = true` dependencies are left out. **What a project pins elsewhere is never fetched from PyPI by name**:
    - a `path` source (uv `[tool.uv.sources]`, Poetry `path`/`develop`) or a uv `workspace = true` member that is in the
      release is installed from its folder (`./libs/helpers`); one that is **not** in the upload (or points outside it)
      **refuses the deploy** with a 422 (`unsupported_python_dependency`) before any build;
    - `git` and `url` sources, and `name @ URL` direct references in `[project].dependencies`, are installed from the
      declared URL (`name @ git+https://…@rev#egg=…`, `name @ https://…`); the URL must be https (`git+https` for a
      repository) with no credentials in the userinfo and **no query string** (a `?token=` is a credential), a fragment
      only as `#egg=`, `#subdirectory=` or `#sha256=`; `file:` only for a folder of the upload (it becomes `./path`). Else the
      deploy is refused (the message never repeats the entry);
    - an `index` pin (uv `[tool.uv.sources] x = { index = "name" }` with `[[tool.uv.index]]`, Poetry `source = "name"` with
      `[[tool.poetry.source]]`) **requires a public https index URL** in the declaration: the package is installed by name and
      the URL is added as `--extra-index-url` (a uv index with `default = true` replaces PyPI for everything:
      `--index-url`; PyPI itself needs no option). pip, unlike uv's `explicit = true`, looks for *every* package in
      *every* index, so pin a version for a package whose name also exists on PyPI (the PyTorch CPU index and `torch`). An
      index that isn't declared, has no https URL, holds credentials (a user, a password or `${VAR}` in the URL, or uv's
      `authenticate = "always"`) refuses the deploy. Indexes nothing points to are not used;
    - several sources for one package, or a source with a `marker`, are refused too.
    A refusal's message says what to do: add a `requirements.txt` (with its own `--extra-index-url` line) or bring a
    `Dockerfile`. A `pyproject.toml` that isn't valid TOML, or has no dependencies (only `[tool.ruff]`), gives no file, and
    then the frameworks list below applies, as if there were no `pyproject.toml`;
  - neither: the frameworks the control plane found imported (`EASIER_PY_FRAMEWORKS`, below; unpinned), so
    `import os; import streamlit as st` is installed too. A builder that gets no list greps the `.py` files instead.
  The launcher's uvicorn, waitress and gunicorn stay pinned in every case.

Everything else is static: a site with a `package.json` but no server dependency, a project with a `build` script, a
`.py` file that imports no web framework. A server app with a `build` script has to ship what it needs (or bring a
`Dockerfile`): the generated Node image never runs `build` (only the Next image does, for Next.js in server mode), for
uploads and for GitHub deploys alike (a server release from GitHub is published as it is, never built in the control
plane, so it isn't refused with `build_failed`).

When such a static release has a `package.json` with a `start` script (no `build` script, not a static file server)
that runs no file of the release, or an entry-named `.py` file (or a Python dependency file naming a framework) with no
framework import, the deploy response carries a `warning` ("if this is meant to run as a server, …"; shown by the CLI,
returned by MCP `deploy_app`). A project with a `build` script that lists a server framework in `dependencies`, or whose
`start` runs `node`/`bun` on a file (NestJS, `tsc` + `node dist/index.js`, SvelteKit's adapter-node and `node build`),
gets one too: it says the server image never runs `build` (only Next is built there) and what to do (ship the built
output **and remove the `build` script** (any build script keeps the release a static build), or remove the build script
and start the source with `bun src/index.ts`, or bring a `Dockerfile`). The detection stays strict about build scripts on
purpose: a Vite + Express app whose `start` is `node server.js` would otherwise be a server release without the `dist/`
it serves, because the built file isn't shipped. An entry-named `.py` file in a subfolder (`backend/main.py`,
`src/main.py`, `server/app.py`) that imports a web framework gets a warning to move it to the root as `main.py` or to
`app/main.py` (the only places the launcher looks). `conf.py`, build scripts and static-server start scripts (also behind
`npm run dev`) get none.

**The builder follows the control plane.** `LambdaRuntime.startBuild` passes its decision to CodeBuild as the build
variable `EASIER_APP_LANG` (`go`, `python`, `node` or `next`; none when the files have their own `Dockerfile`), and the
buildspec generates that image; for Python it also passes `EASIER_PY_FRAMEWORKS` (the frameworks the control plane's
parser found imported, space-separated, only when there are some). A build without them (a control plane from before this variable) sniffs the files as it
always did: `go.mod`, then Python files, then Next, then Node. That is why a `main.py` beside a Tailwind `package.json`
needs the control plane to be updated too. Rollout order: **update the data-plane stack first** (it ignores a variable
it doesn't know, and sniffs when it is absent), then deploy the control plane. Customer data planes (BYOC stacks) update
on their own schedule, so until one does, the old buildspec sniffs and these cases can differ: Next found only by
`next` in `package.json`, a lone `.py` file with the frameworks it imports installed (and, without `EASIER_PY_FRAMEWORKS`,
only the import forms its grep knows), a `pyproject.toml`'s dependencies (the new buildspec installs them from the file the control plane generates, so they are installed only once the control plane is updated too), a `main` entry, dev dependencies for a `tsx`
or `ts-node` start script. The launcher also reads `import os; import streamlit as st` (and `import os, streamlit`) as a
Streamlit page from the next runtime shim release on; with an older shim such a file is run as a plain script.

**The buildspec is inline and small.** CodeBuild limits an inline buildspec to 25,600 characters. `AppBuilderProject`'s was
21.5k when it carried a base64 `pyproject.toml` helper; the translation now lives in the control plane and the buildspec is
about 13.6k. `scripts/deploy/dataplane-buildspec.test.ts` fails above 20,000, so the next addition has room, or has to move
into the control plane (as a generated file in the archive) too.

### How Python apps start

The builder's generated Python image (used when the source has no `Dockerfile` and has a `requirements.txt`,
`pyproject.toml` or `app.py`, or, with no `package.json`, any top-level `.py` file such as `streamlit_app.py`) installs `requirements.txt` and adds what the start command needs when the app doesn't
list it, with pinned versions: uvicorn 0.57.0 with its `standard` extras, so WebSocket routes work (the dependencies name
FastAPI, Starlette, Quart or Litestar; an uvicorn the app installed without a WebSocket library gets `websockets`), waitress
3.0.2 and gunicorn 27.0.1 (Flask, Django, Bottle, Werkzeug), waitress for Dash (gunicorn only when the app has
`server = app.server`). Package names match as whole words (`dash` is not `dashboard`) and `-r` includes in
`requirements.txt` are read one level deep. The image starts with `runtime-shim start-python`. That subcommand looks at
`/app`, prints one line to stderr saying what it chose and why (it is in the app's logs), and replaces itself with the
server. If the server it chose isn't importable (the install step and the detection are separate readings of the same
files), it says so and falls back: gunicorn to the launcher below, uvicorn to `python <file>`.

- **Which file.** Files are tried in this order: `app.py`, `main.py`, `server.py`, `api.py`, `application.py`,
  `wsgi.py`, `asgi.py`, `streamlit_app.py`, `Home.py`, `app/main.py`, then the other top-level `.py` files (not
  `test_*`, `setup.py`, `manage.py`, a vendored `bottle.py`). The first one that defines the app object (or is a
  Streamlit page, see below) wins. The object can have any name (`server = Flask(...)`). An explicit object beats the
  factory that builds it (`app = create_app("production")` is served as `app`); `create_app()`-style factories without
  required arguments work otherwise; a Django project's `<project>/wsgi.py` is used. An `app = something()` it can't
  read is served as the framework named in `requirements.txt` / `pyproject.toml`.
- **The file runs start-up code** (it starts a server: `app.run(...)` on a Flask / Flask-SocketIO / Dash / Quart / Bottle
  object, `uvicorn.run(...)`, `run_simple(...)`, waitress's `serve`, Bottle's `run`, Gradio's `demo.launch()`, wherever
  in the file, including inside a function; or it has an `if __name__ == "__main__":` block): this is where agent-written
  apps create their tables (`init_db()`, `db.create_all()`), seed data, set `app.secret_key` and start schedulers, so
  the file is run as `__main__`. A bare `x.run(` only counts when `x` is `app` / `application` / `socketio` / `sio`
  or a name the file assigns a Flask / Quart / Bottle / Dash / SocketIO object to: `subprocess.run`, `asyncio.run`,
  `chain.run`, `agent.run` and the like are not server starts. A script that starts its server from a function and has no top-level app object (`def main(): app =
  Flask(__name__); app.run(...)`) takes this path too. The shim execs `python -c <launcher> <file> <object> <kind>`;
  the launcher is embedded in the shim binary (nothing else is added to the image). It executes the script as
  `__main__` (project root first on `sys.path`, as for `uvicorn app.main:app`) after redirecting the server calls
  (`Flask.run`, `werkzeug.serving.run_simple`, `uvicorn.run`, `waitress.serve`, `bottle.run`, Quart's `run` and
  Flask-SocketIO's `SocketIO.run`, which also works when the `SocketIO` object comes from another module and when the
  app passes `allow_unsafe_werkzeug=True`) to `0.0.0.0:$PORT` with debug mode, the reloader and extra workers switched
  off. The libraries are patched by an import hook when the script (or anything it imports) first imports them, so the
  launcher itself imports nothing heavy before the script runs, and `eventlet.monkey_patch()` /
  `gevent.monkey.patch_all()` at the top of the script still come first. `Flask.run` reads `.env` files as Flask does
  (with `python-dotenv` installed). WSGI apps are served by waitress (pure Python, threaded, no fork, no `/dev/shm`;
  on SIGTERM it stops accepting and lets requests in flight finish for a few seconds), else werkzeug's threaded server,
  else the standard library's; ASGI apps by uvicorn. If the script returns without having started a server (or exits:
  a `click` / `argparse` command line in `__main__` that prints its usage and calls `sys.exit` does), the app object it
  defined is served the same way, with the globals the script set up. Only an exit with no code, `0` or `2` (what a
  click / argparse / typer usage message ends with) falls back to serving the app; `sys.exit(1)` and
  `sys.exit("FATAL: …")` end the process with that status, as `python app.py` would. The patches are applied each time
  a library finishes importing (`importlib.reload` included) and also to a library that was imported before the
  launcher started (a `.pth` file or `sitecustomize` that imports uvicorn), including its public alias `uvicorn.run`.
  `GRADIO_SERVER_NAME=0.0.0.0` and `GRADIO_SERVER_PORT=$PORT` are set in the app's environment (unless the app sets them), so `demo.launch()` binds
  `$PORT` directly.
- **No start-up code** (a plain FastAPI module, a factory, Django's `wsgi.py`, Dash's `server`):
  ASGI (FastAPI, Starlette, Quart, Litestar) is `python -m uvicorn <module>:<object> --host 0.0.0.0 --port $PORT`;
  WSGI is `python -m gunicorn <module>:<object> --bind 0.0.0.0:$PORT --worker-tmp-dir /tmp --threads 8 --timeout 120
  --access-logfile -`: one worker, no `/dev/shm`, which Lambda doesn't have, and a timeout above the function's 60 s.
  `--no-control-socket` is added when the installed gunicorn lists it (gunicorn 25 and later try to create a control
  socket under `$HOME`, which is read-only on Lambda); a gunicorn the app pinned that is older doesn't get it.
- **Streamlit**: `python -m streamlit run <file> --server.port $PORT --server.address 0.0.0.0 --server.headless true
  --browser.gatherUsageStats false`. Files are checked in the order above, so a Streamlit `app.py` wins over a FastAPI
  `api.py`. Among several files that import Streamlit the page wins: one with top-level `st.` calls, or a `__main__`
  block or a conventional name (`streamlit_app.py`, `Home.py`, `app.py`) that no other file imports; helper modules
  that only define functions are skipped.
- Anything else: `python <file>` (`app.py`, or the first candidate), as before.

Without a `requirements.txt` the image installs the control plane's `.easier-requirements.txt` (a `pyproject.toml`'s dependencies, see above), or the frameworks the `.py` files import.

**Rollout order.** The image's command is `runtime-shim start-python`, so the shim 0.3.0 must exist before builds
produce it: publish `runtime-shim-0.3.0` (deploy workflow, `shim_version=0.3.0`), then update the data-plane stack.
If the stack is updated first, the builder notices that the shim it wraps with is older than 0.3.0 (it runs
`runtime-shim version` on it), logs a warning, and uses the previous Python start command for that build, so apps
keep deploying (without the new behaviour) until the shim is published.

### Apps that ignore `$PORT`

The Lambda Web Adapter, the container task's health check and its sidecar only talk to `$PORT` (8080). With
`runtime-shim -- <command>` the shim therefore watches the app: when the app's own process tree (not other processes of
the network namespace, like the Lambda runtime API or the sidecar) listens on exactly one TCP port, that port isn't
`$PORT`, and nothing listens on `$PORT`, **for 3 seconds in a row** (the same socket the whole time; the Lambda init
budget is 10 s), the shim listens on `0.0.0.0:$PORT` and forwards the connections to it (`0.0.0.0` is reached on
`127.0.0.1`, `::` on `::1` then `127.0.0.1`). The first watch gives up after 20 s. The sockets come from
`/proc/net/tcp{,6}` rows whose inode is open in the app or its descendants. This is how an Express app with
`app.listen(3000)` is served. It logs one line when forwarding starts (`the app listens on …, not $PORT: forwarding
0.0.0.0:8080 to it (set EASIER_PORT_FORWARD=0 to turn this off)`), on its own line even when the app's stderr is in the
middle of one. An app that listens on two ports, or on `$PORT` itself, is left alone, and if `$PORT` can't be bound the
shim logs that and carries on. `EASIER_PORT_FORWARD=0` turns all of this off.

**Bind `$PORT` first.** The settle keeps the shim from taking `$PORT` from an app that opens a helper port first and
binds `$PORT` a little later, but it can't wait forever: an app that binds `$PORT` after more than the settle time
finds the shim on it. The safe way to write an app is to listen on `$PORT` before anything else (and not on a second
port at all if it can be avoided). If an app does bind late, the shim heals it:

- **Self-heal restart (narrow).** The shim restarts the app only when all three hold: it was forwarding `$PORT` (it had
  taken it), the app exited with a non-zero status within about 20 s of starting, **and the app's own output (stdout or
  stderr, anywhere since it started: each stream is scanned as the shim passes it through) contains an address-in-use marker**:
  `EADDRINUSE`, `Address already in use`, `address already in use`, `Errno 98`, `bind: address already in use`, musl's `Address in use` or `os error 98` (Alpine, static-musl Rust), or, last, a plain `already in use` (Spring Boot, Vite). Any
  other exit, whether a crash with another error (an unhandled promise rejection, a `TypeError`), a clean exit, or a
  failure later than that, is the app's own: the shim exits with the app's status exactly as it did before port
  forwarding existed, and the platform's retries and health checks take over. In particular a Node app on a hard-coded
  port that crashes once for some other reason is **not** started a second time.
  The restart closes the shim's `$PORT` listener and ends the forwarded connections, then logs why (`the app exited
  with code 1 after 5.1s with "EADDRINUSE" in its output, while this shim was forwarding $PORT … Starting it once more
  …`, which also names `EASIER_PORT_FORWARD=0`). Forwarding **stays on** for the second run, but its settle time is
  `max(3 s, 2 × the first run's lifetime + 2 s)` and the watch is that much longer: an app that really binds `$PORT`
  late gets `$PORT` first, and a hard-coded app is still forwarded to afterwards. It happens once per shim lifetime;
  after that the app's exit status is the shim's. **The app's start-up side effects (migrations, seeding, a scheduler,
  messages it sends) run twice in that one case**: another reason to bind `$PORT` first, and `EASIER_PORT_FORWARD=0`
  turns forwarding, and with it the restart, off.
  The app always runs in its own process group (so, run locally with a terminal attached, it's a background group:
  Ctrl-C reaches it through the shim's signal relay, and it can't read the terminal; Lambda and ECS have no terminal).
  Before the restart the shim SIGKILLs that group and waits (up to 5 s)
  until no process of it is left, collecting the members that were reparented to it when it is PID 1 (a zombie keeps a
  group alive). If a process the first run started in another session or process group (a daemonised helper) is still
  running afterwards (seen when the shim is PID 1 or a subreaper: any child of the shim that wasn't there before the
  app started), the shim does **not** restart: two copies of an app must never run under one writer lock. It logs
  that and exits with the first run's status. A SIGTERM or SIGINT the shim received ends the run without a restart;
  other signals that arrive while the app is being restarted are held and delivered to the new process. The restart
  works the same on Lambda (the shim is the container's entrypoint under the Web Adapter extension) and on ECS. With
  `EASIER_WRITER_LOCK` the lock stays held across the restart and the watchdog covers whichever process group runs;
  output of both runs goes through the same redaction. The restart costs the first run's start-up time and the longer
  settle on top of the second's, which on Lambda can exceed the 10 s init budget.
- **Orphans (shim 0.3.1).** When the shim is PID 1 (the container tier: ECS doesn't run an init process in the app
  container), processes the app starts and leaves behind (`sh -c 'cmd &'`, a daemonising helper, a wrapper that doesn't
  wait) are reparented to the shim when their parent dies, and stay `<defunct>` until the shim waits for them (only orphans:
  a child whose parent still runs is that parent's to collect). Before
  0.3.1 it only did in the restart above, so an app that spawned a background process every few seconds ran out of PIDs.
  Now one loop collects them: on each `SIGCHLD`, plus a 1 s tick as a safety net, it looks at the shim's next zombie child
  with `waitid(P_ALL, WNOWAIT)` and `wait4`s it by pid unless it is the app. The app is never reaped there: it stays
  with `exec.Cmd.Wait`, so its exit code, the `128+signal` rule, and the 5 s `WaitDelay` that bounds the output pipes
  held open by a grandchild are the same as without the reaper. (A `wait4(-1)` loop, as tini does, would steal the app's
  status from `exec.Cmd.Wait`.) The restart's group kill, stray detection and the writer-lock watchdog are unchanged:
  the reaper only collects zombies, and a live stray is still a stray. On Lambda the shim is not PID 1 and the reaper is
  off.
- **Watching again.** When the app closes the socket the shim forwards to (it restarted a server, or switched ports),
  the shim stops forwarding, logs it, and starts watching again, with a fresh settle and no deadline, so an app that
  opens its port again later is forwarded to again. The watch ends for good when something listens on `$PORT`.

**Ownership of every connection.** The shim only ever connects to a socket that is the app's. Before it dials for a
client, and again right after the dial (before any data is copied), it checks that the process and descriptor that held
the target socket at the last full look still have exactly that socket open (one `readlink` of `/proc/<pid>/fd/<n>`: a
socket's inode never changes and isn't reused while it exists). If that fails it reads the whole tree again (the TCP
tables and every descriptor of the app's processes) to find where the socket went; if the app doesn't hold it any
more, the client's connection is closed, the shim stops forwarding (it logs `the app no longer listens on …`) and
starts watching again. An idle forwarder reads the whole tree every 200 ms as well. A replacement socket that takes the
port over (another process, or the app restarted by something else) therefore never receives a client's connection. A
temporary accept error (out of file descriptors) is retried with a back-off instead of ending the forwarding.

## Static sites with a build script

A static site whose `package.json` has a `build` script (a Vite, Astro or Create React App site) builds in its own
CodeBuild project, the **static builder** (`easier-<env>-static-builder`), never in the control plane. Server apps are
not affected: an app with a server entrypoint is built from its Dockerfile as above, and its `build` script is not run.

**What gets built.** Git sources are built by default; uploads are published as they are, as they always were:

| Source | Builds when the root `package.json` has `scripts.build`… |
| --- | --- |
| GitHub link (push, PR preview) and `deploy-github` | by default; `build = false` in `easier.toml` opts out (the files are published as they are) |
| Dashboard upload, `POST /v1/apps/:id/deploy`, `deploy-zip`, CLI, MCP | only on an explicit opt-in: `build = true` in `easier.toml`, or `build: true` in the `/deploy` request (`easier deploy --build`, the MCP `deploy_app` tool's `build` parameter) |
| `POST /v1/apps/:id/deploy-static` (older clients; the CLI and MCP always use `/deploy`) | never: `build: true` is answered 400 `build_not_supported` rather than ignored; `build = true` in the manifest is ignored |

The CLI and MCP send the upload to `/deploy` and add `build: true` only for `--build` / the `build` parameter: with neither,
the server reads `easier.toml` (`build = true` builds, as for a dashboard upload), and publishes the files as they are when
it says nothing. An upload that asks for a build where none can run (no static builder, or the owner isn't on the allowlist
below, or in development, where an upload is never built in-process) is refused with 422 `build_unavailable` rather than
published unbuilt. A build answers `202` with `build.status` `queued` /
`building`: the release is **not live** until the build succeeded and its output was published (the previous release keeps
serving); clients poll `GET /v1/apps/:id/status` for `build`. `[static] output = "<dir>"` in `easier.toml` picks the folder to
publish instead of the first of `dist`, `build`, `out`, `.output/public`, `public` that has an `index.html` (a relative folder with no `..` anywhere in it: the control plane and the buildspec refuse the same names). **A build does
not see the app's environment variables** (`VITE_*` and the like): nothing of the app's config or secrets is passed to it, so
values a site needs at build time must be in its source.

**Rollout controls.** Builds are on only for the owners in the control-plane stack's `StaticBuildsAllowlist`
(`EASIER_STATIC_BUILD_ALLOWLIST`: comma-separated owner emails, `*` for everyone; empty, the default, is nobody, so enabling
`StaticBuilds` builds nothing until owners are added). An owner can have **2 static builds running at once** across their
apps (429 `too_many_builds`). A new deploy doesn't count the app's own builds that are already running (it supersedes and
stops them), but does count the app's queued ones (so a burst of parallel deploys to one app is capped too) and any build
that may still be running unseen (below). The project's `ConcurrentBuildLimit` is the data-plane stack's
`StaticBuildConcurrency` (5), a build's CodeBuild timeout (10 minutes) equals what the owner's build minutes reserve for it
(`BUILD_RESERVATION_MINUTES`): keep the two equal. A build waiting for a free slot is dropped by CodeBuild after
`QueuedTimeoutInMinutes` (15), not its 8-hour default.

**A build that couldn't be tracked.** If CodeBuild accepted a build but recording it failed, the build is stopped. When
stopping fails too, the release and its build row stay, with the CodeBuild id recorded and `release_builds.may_still_run`
set. Its minutes stay reserved, and it counts against the owner's running builds, whatever happens to the row (a newer
deploy superseding it ends the row, not the reservation), until the reconcile loop sees CodeBuild report it ended
(it is stopped again on each pass until then) or 30 minutes (`ORPHAN_DEADLINE_MS`: queue wait, timeout and a margin)
pass. A row still queued when CodeBuild reports its build ended is failed.

**What happens.** Any deploy path calls `DeployPipeline.publish`. When the files have a root `package.json` with
`scripts.build`, no server entrypoint, the source asks for a build (above), the owner is allowed, the runtime has a static
builder (`EASIER_STATIC_BUILD_PROJECT`), and builds aren't allowed in-process (they are only with
`EASIER_ALLOW_INPROCESS_BUILD=true`, development, where a git checkout is built in the process and an upload that asks
for a build is refused with `build_unavailable`), publish:

1. scans the source for hardcoded secrets (the phishing scan runs on the output, which is what gets served);
2. creates the release **and its build row** (`release_builds`, `output_key` set) in one transaction, so the owner's
   quotas are admitted together: `deploys_per_day`, storage for the source's size, and the 10-minute reservation of
   `build_minutes_per_month`, exactly as for a server deploy; a GitHub deploy's fence is checked in that transaction;
3. zips the source to `_staging/static-builds/<app>/<random 128 bits>/source.zip`, presigns the build's two URLs (below)
   and starts the build with them and with `SOURCE_S3_KEY` and `OUTPUT_S3_KEY` (the same folder's `output.zip`), then
   answers `202` with the build
   (`queued → building`); the app keeps serving its current release. Older in-flight builds of the app are superseded
   and stopped (`release_builds.superseded`), and a later release that goes live first supersedes this one;
4. the reconcile loop (`LambdaRuntime`, every task) polls CodeBuild; on success the build goes `building → deploying`
   (its minutes stop counting there) and one task, holding the app's lease, reads `output.zip` (at most 50 MB) and
   publishes it **through the same pipeline as an upload** (`StaticBuildPublisher`): the output is extracted within the
   release budget (5,000 files, 50 MB), then the secret scan, the phishing scan (flagging the app, or refusing on a
   public-like one, exactly as an upload), the owner's storage quota with the output's size, the upload to
   `apps/<app>/static/<release>/`, the deploy fence again, and the activation transaction, which also marks the build
   `succeeded`. Every change to the app or the release before that (the phishing flag, the new files) is made only while
   the build is still the current one, checked inside its transaction: output that finishes after a newer release went
   live (or a rollback) is dropped and changes nothing, flags nothing. A failure that may pass (S3, the database, an upload
   timeout) is retried with backoff like a server rollout (10 s, 20 s, 40 s, 80 s, then the build fails with a generic
   "Publishing the build output failed" message; the cause is in the control plane's logs only). Whatever refuses it fails
   the build with the reason (`Build output refused: Hardcoded secret detected …
   Found in: assets/config.js (aws-access-key, line 1)`; never the value), and nothing goes live;
5. a failed build keeps the end of its CodeBuild log (`build.log_tail`, the app's secrets redacted, 8 KB), like a server
   build's: the dashboard, `easier deploy` and `GET /v1/apps/:id/status` show it. A build with no output folder fails with
   "none of dist, build, out, .output/public or public holds an index.html". Builds stuck over 30 minutes are failed.

**In the build.** `unzip`, then the package manager of the lockfile (`bun.lock`/`bun.lockb` → `bun install`;
`pnpm-lock.yaml` → `pnpm install --frozen-lockfile`; `yarn.lock` → `yarn install`; `package-lock.json` → `npm ci`;
none → `bun install`), then `<pm> run build` with `NODE_ENV=production` (only for the build: the install keeps the dev
dependencies the build needs) and `CI=true`; Node 22 and bun 1.4.5. The output is the first of `dist`, `build`, `out`,
`.output/public`, `public` with an `index.html` (the same list as the development build), archived without symlinks
(the archive is never trusted beyond the scans above).

**Isolation.** The project is not the server builder: a project and role of their own (`EasierStaticBuildRole-<env>`)
with no Docker (`PrivilegedMode: false`), no ECR, no VPC, and no secrets of the control plane or the app in its
environment (`DATA_BUCKET`, `CI`, the build's `APP_ID`, `RELEASE_ID`, `SOURCE_S3_KEY`, `OUTPUT_S3_KEY` and the presigned
URLs below: no control-plane credentials, no app secrets). With `StaticBuildS3Access=presigned` the role may only write log
streams named `static/…` in the builds log group (the project's `LogsConfig` sets the prefix): **no S3 and no KMS
permission at all**. By default (`role`, the transition below) it still may `s3:GetObject` and `s3:PutObject` under
`_staging/static-builds/*` (expires after a day) and use KMS through S3; it can't list the bucket, so a build reaches
another build's objects only by guessing a 128-bit key. The site's own scripts run without the project's AWS credentials
or the presigned URLs in their environment (unset, as defence in depth: the container's credentials endpoint is reachable
from it, as in the server builder's accepted gap below, which is why the role is that narrow). That `unset`, and leaving
symlinks out of the archive, are **defence in depth only**: the site's code runs as root in the container and can read the
credentials and the URLs from `/proc` or the endpoint and put anything into its output. What bounds it is the role and the
URLs (below), the output scans and limits, and the quotas. Network egress is open, as for server builds (`bun install`
needs the registry). The control plane starts, stops and reads the project's builds as its environment role
(`ManageEnvStaticBuilds`); it reads and deletes nothing else new.

**Presigned URLs.** For each build the control plane (`LambdaRuntime.startStaticBuild`) presigns, as the environment role
(`EasierControlPlaneRole-<env>`, which holds the bucket's S3 and KMS permissions: the signer's permissions are what count
when a URL is used, so the role needed no change), and passes through `StartBuild`'s `environmentVariablesOverride`:

| Variable | What it grants |
| --- | --- |
| `SOURCE_URL` | a GET of exactly `source.zip` of this build |
| `OUTPUT_UPLOAD_URL`, `OUTPUT_UPLOAD_FIELDS` (JSON) | a presigned **POST** policy for exactly this build's `output.zip` with `content-length-range` 1 byte to 50 MB (the cap the control plane reads at most): one object, a larger or empty body is refused by S3 |

They are `PLAINTEXT` variables, which is acceptable because each grants one object, only until it expires (30 minutes:
the 15-minute queue limit, the 10-minute build timeout and a 5-minute margin). They are never logged: the buildspec
doesn't print them (`curl -fsS`, no `-v`; the form is piped to curl so it is on no command line either), and the control
plane's logs, audit trail and build rows don't hold them. The bucket's default KMS encryption applies to the object
the POST writes, using the signer's KMS permission; nothing is asked of the client.

**Size.** The signer's session token is in each URL: as the `X-Amz-Security-Token` query parameter of `SOURCE_URL`, as a
form field of the POST, and again base64-encoded inside that POST's `Policy` field (which names the token in a condition).
So a chained role session's token (about 1.3 KB) is in the variables three times. Measured with `presignStaticBuildWith`
(the real signer, a 1.3 KB token, URLs for typical keys): `SOURCE_URL` 1.8 KB, `OUTPUT_UPLOAD_URL` 0.1 KB,
`OUTPUT_UPLOAD_FIELDS` 4.0 KB, **5.9 KB in all** (6.1 KB with the other variables); a 2 KB token gives 8.3 KB. Each extra
100 bytes of token adds about 300 to 400 bytes (more when it holds `+`, `/` or `=`, which the URL percent-encodes). That is
the largest `StartBuild` override the control plane sends. CodeBuild documents no limit on environment variables; a probe
on `easier-hosted-dev-static-builder` (2026-12-15) with 8.7 KB of overrides (names and values) was accepted and the
build reached `PRE_BUILD`. Rollout step 2 below still confirms it with the real URLs.

**Where the URLs are visible.** CloudTrail's `StartBuild` records hold the request parameters, so they hold the URLs, and
so does `codebuild:BatchGetBuilds` for anyone allowed to call it (the build's environment). Acceptable: each URL grants one
object (one GET, one POST of up to 50 MB at a fixed key) for about 30 minutes, and the object is that build's own. Don't
widen who may read CloudTrail or call `BatchGetBuilds` on the environment's account beyond its admins and the
control-plane role without thinking of this. The signer's STS session is named `easier-presign-<release id>`, so CloudTrail's
`AssumeRole` record for a build's URLs names its release.

**SDK packages.** `@aws-sdk/s3-presigned-post` and `@aws-sdk/s3-request-presigner` are pinned to an exact version in
`packages/aws-reconciler/package.json` (JSON can't hold a comment), and must move together with `@aws-sdk/client-s3`
(they take its client as an argument and share its signer and middleware: a mismatch gives type errors at best, URLs that
S3 refuses at worst). Bump all three in one change and run the reconciler's `presignStaticBuildWith` tests.

A presigned URL **stops working when the credentials that signed it expire**, whatever its own expiry says. The control
plane's usual environment-role session is 15 minutes (cached by the SDK), so each build's URLs are signed with a session
of their own (`presignStaticBuild`: one STS `AssumeRole` per build, named `easier-presign-<release id>`, with the 5 s connect and 60 s request timeouts of the other clients) asked to last the URLs'
expiry plus 10 minutes (40 minutes; STS allows an hour at most for a role that is assumed from another role's
session, which the task role is, and the role's `MaxSessionDuration` is 3600). It checks the session it got lasts as long
as the URLs and refuses to start the build otherwise (502 `build_start_failed`).

**Configuration.** Data-plane stack `StaticBuilds` (`disabled` default: creates nothing, no IAM change, sites with a
build script are refused as before) and control-plane stack `StaticBuilds` (`disabled` default; sets
`EASIER_STATIC_BUILD_PROJECT=easier-<env>-static-builder`; needs `DynamicRuntime=lambda`, whose loop drives the
builds). With it unset, or for an owner not on the allowlist, there is no static build: an upload publishes the files as they are
(the pre-existing behaviour; one that asked for a build is refused, 422 `build_unavailable`), and a git deploy (GitHub,
`deploy-github`) of a site with a build script is refused with 422 `build_failed` "In-process builds are disabled in
production for security, and isolated static builds (CodeBuild) aren't available for this app in this environment. Upload
the prebuilt output (e.g. the dist/ folder) instead." (unless its `easier.toml` says `build = false`).

**What counts as "a site to build".** See the table above: git sources by default (`build = false` opts out), uploads only
on `build = true` / `build: true` / `--build`. Static sites without a `build` script, and server apps (never built by their
script), are unaffected.

**Rolling it out** (the data-plane change adds an IAM role, which CI's service role can't create, so an admin makes
the change set by hand, as for [Google sign-in](google-sign-in.md)):

1. **Deploy this release normally** (the Deploy workflow, `both`). Both templates gain `StaticBuilds` defaulting to
   `disabled`, so the change sets contain no IAM change and CI accepts them; the migration adds
   `release_builds.output_key`. Nothing changes for apps.
2. **Admin change set on the data-plane stack** with `StaticBuilds=enabled`, keeping every other parameter, with the
   admin service role ([Which service role](deploys-and-alerts.md)):

   ```bash
   export AWS_PROFILE=private AWS_REGION=eu-west-1
   aws cloudformation describe-stacks --stack-name easier-hosted-dev \
     --query 'Stacks[0].Parameters[].ParameterKey' --output json \
     | python3 -c 'import json,sys; keys = json.load(sys.stdin)
   print(json.dumps([{"ParameterKey": "StaticBuilds", "ParameterValue": "enabled"}]
                    + [{"ParameterKey": k, "UsePreviousValue": True} for k in keys if k != "StaticBuilds"]))' \
     > /tmp/dp-params.json
   aws cloudformation create-change-set --stack-name easier-hosted-dev --change-set-name admin-static-builds \
     --use-previous-template --capabilities CAPABILITY_NAMED_IAM --parameters file:///tmp/dp-params.json \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin
   aws cloudformation wait change-set-create-complete --stack-name easier-hosted-dev --change-set-name admin-static-builds
   aws cloudformation describe-change-set --stack-name easier-hosted-dev --change-set-name admin-static-builds \
     --query 'Changes[].ResourceChange.[Action,LogicalResourceId,Replacement]' --output table
   # Expect exactly: Add StaticBuildServiceRole, StaticBuilderProject; Modify ControlPlaneRole (the added statement).
   aws cloudformation execute-change-set --stack-name easier-hosted-dev --change-set-name admin-static-builds
   aws cloudformation wait stack-update-complete --stack-name easier-hosted-dev
   ```

   (Substitute the data-plane stack's real name if it differs.) Do this **before** step 3: a control plane pointing at a
   project that doesn't exist, or that its role may not start, fails each build start with 502 `build_start_failed`.
3. **Change set on the control-plane stack** with `StaticBuilds=enabled` and `StaticBuildsAllowlist=<your email>` (start
   with yourself; `*` for everyone later; any parameter-only change set; it adds only an
   environment variable, so a new task definition and service rollout, no IAM), keeping every other parameter as in the
   Google sign-in steps. The control plane logs nothing special; check `easier-<env>-static-builder` in CodeBuild.
4. **Check it end to end**: deploy a small Vite site (e.g. `bun create vite`) with `easier deploy`: it answers "Building…"
   then goes live; deploy a site whose build fails and see the log lines; deploy one whose `dist/` writes a string like
   `AKIAIOSFODNN7EXAMPLE` and see `Build output refused`.

**Static builder without S3 access (`StaticBuildS3Access`).** The data-plane parameter has two values. `role` (the
default) keeps the role's S3 and KMS statements, so a normal CI deploy changes no IAM. `presigned` removes them, leaving the
role its own log streams. The buildspec uses the presigned URLs when it is given them (`SOURCE_URL`, `OUTPUT_UPLOAD_*`)
and otherwise falls back to the role's access (`aws s3 cp`), so a control plane from before presigning keeps building under
the new template, and a new control plane builds under the old one. Rolling out (the IAM change needs an admin change set,
as above):

1. **Deploy the release normally** (`both`). The data-plane change set has no IAM change (`StaticBuildS3Access` defaults to
   `role`, and the buildspec change is no IAM change), the control plane starts presigning. Builds now use the URLs.
2. **The gate: one real build with URLs.** Deploy a small Vite site (`easier deploy`) and see it go live, **before
   going on to step 3**. A successful build here is the proof that (a) CodeBuild accepted the size of the environment
   overrides (about 6 KB, see Size above), (b) S3 accepted the presigned POST with the bucket's SSE-KMS and the session
   token, and (c) the signer's session lasted. If it fails, nothing has changed in IAM yet: stay on `role`, and fix or roll
   back first. A CodeBuild size rejection shows as a **502 `build_start_failed`** on the deploy, with the `StartBuild` error
   in the control plane's logs (the line starts `[lambda-runtime] could not start the static build of rel_…:`; the log is
   name and message only, never the URLs):

   ```bash
   aws logs filter-log-events --log-group-name <control-plane log group> --filter-pattern '"could not start the static build"' \
     --start-time $(( ($(date +%s) - 600) * 1000 )) --query 'events[].message' --output text
   # e.g. `ValidationException` / `InvalidInputException` naming the environment variables' size. A 403 from S3 at the
   # upload shows instead in the app's build log (`curl: (22) … error: 403`), after the build was accepted.
   ```

   Then list the *names* (never the values: they are the URLs) of that build's variables, to see it ran with URLs:

   ```bash
   aws codebuild batch-get-builds --ids <build id from the app's status> \
     --query 'builds[0].environment.environmentVariables[].name' --output text
   # Expect SOURCE_URL, OUTPUT_UPLOAD_URL and OUTPUT_UPLOAD_FIELDS next to the keys. The build log shows the buildspec's
   # commands as written, including the `aws s3 cp` fallback's text: that is not proof either way.
   ```

3. **Admin change set on the data-plane stack** with `StaticBuildS3Access=presigned`, keeping every other parameter (as
   for `StaticBuilds` above, with this parameter in its place), with the admin service role, **when no static build is
   running** (a build started without URLs would lose its S3 access mid-build) **and every control-plane task presigns**
   (one from before it would fail its builds at `aws s3 cp` with AccessDenied):

   ```bash
   aws cloudformation describe-stacks --stack-name easier-hosted-dev \
     --query 'Stacks[0].Parameters[].ParameterKey' --output json \
     | python3 -c 'import json,sys; keys = json.load(sys.stdin)
   print(json.dumps([{"ParameterKey": "StaticBuildS3Access", "ParameterValue": "presigned"}]
                    + [{"ParameterKey": k, "UsePreviousValue": True} for k in keys if k != "StaticBuildS3Access"]))' \
     > /tmp/dp-params.json
   aws cloudformation create-change-set --stack-name easier-hosted-dev --change-set-name admin-static-presigned \
     --use-previous-template --capabilities CAPABILITY_NAMED_IAM --parameters file:///tmp/dp-params.json \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin
   aws cloudformation wait change-set-create-complete --stack-name easier-hosted-dev --change-set-name admin-static-presigned
   aws cloudformation describe-change-set --stack-name easier-hosted-dev --change-set-name admin-static-presigned \
     --query 'Changes[].ResourceChange.[Action,LogicalResourceId,Replacement]' --output table
   # Expect exactly: Modify StaticBuildServiceRole (the policy loses its S3 and KMS statements).
   aws cloudformation execute-change-set --stack-name easier-hosted-dev --change-set-name admin-static-presigned
   aws cloudformation wait stack-update-complete --stack-name easier-hosted-dev
   ```

4. **Verify**: `aws iam get-role-policy --role-name EasierStaticBuildRole-<env> --policy-name EasierStaticBuildScoped`
   shows only `logs:CreateLogStream` / `logs:PutLogEvents`; deploy a small site and see it build and go live (step 2 proved
   S3 takes the POST and CodeBuild takes the variables; this proves the build needed nothing else). If it fails, set `role` the same way and look at the build's log
   tail: `curl: (22) … error: 403` is an expired or refused URL (signer session or policy), 400 a body over the size range.

A new environment can enable `StaticBuilds` and set `StaticBuildS3Access=presigned` in the same admin change set once the
control plane presigns. The buildspec's `aws s3 cp` fallback, and the `role` value, can be removed in a later release,
once nothing runs without presigning.

**Rolling back from presigned URLs.** Order matters. Once `StaticBuildS3Access=presigned`, set it back to `role` (the same
admin change set as step 3, with the value swapped, when no static build is running) **before** rolling the control plane
back to a version from before #58: that version starts builds without URLs, and a build without URLs falls back to `aws s3 cp`,
which the role no longer allows (`AccessDenied`, every build fails). The other order is safe: a control plane that presigns
builds fine under `role`.

**Rolling back.** Set the control-plane stack's `StaticBuilds=disabled` (builds stop being accepted; the
control plane still reads output with its environment role's S3 access, so builds already running finish and publish as
usual, or are failed as stuck after 30 minutes, whichever the loop sees first). To end them at once, see the kill switch
below. The data-plane resources can stay; setting its `StaticBuilds=disabled` removes the role and project through another
admin change set (stop running builds first: a build can't be stopped once its project is gone).

**Kill switch for running builds.** Emptying `StaticBuildsAllowlist` stops new builds. To stop the ones running now:

```bash
export AWS_PROFILE=private AWS_REGION=eu-west-1
for id in $(aws codebuild list-builds-for-project --project-name easier-<env>-static-builder \
    --query 'ids[]' --output text); do
  aws codebuild stop-build --id "$id" --query 'build.buildStatus' --output text
done
```

The reconcile loop then sees them fail ("build failed") and fails their releases; nothing goes live. Setting the project's
`ConcurrentBuildLimit` (`StaticBuildConcurrency`) to 1 slows a flood without stopping it.

**Cost watch.** A build costs CodeBuild's `BUILD_GENERAL1_SMALL` ARM minutes (a few cents per hour of build time), bounded
per owner by `build_minutes_per_month` and the 2-at-once cap, and in total by `StaticBuildConcurrency` × 10 minutes. Put an
AWS Budget or a CloudWatch billing alarm on the account's CodeBuild spend (`AWS CodeBuild` service) before widening the
allowlist, and look at it after the first week: a spike there with no matching growth in `release_builds` rows is abuse of
the project from outside the control plane (the role can't be assumed by anything but CodeBuild).
Hosted-dev has one: the AWS Budget `easier-hosted-dev-codebuild`, $20 a month on the `AWS CodeBuild` service (server and
static builds together), alerting the `easier-hosted-dev-alerts` topic at 25% and 100% of actual spend and at 100% of
forecast.

Follow-ups (known gaps):

- Secrets are Lambda environment variables: readable by anyone allowed `lambda:GetFunction*` in the account and
  limited to 4 KB in total. Move them to Secrets Manager, read by the function's role (the permissions boundary
  already allows `easier/<env>/apps/<app-id>/*`).
- No per-app reserved concurrency (the account limit couldn't cover hundreds of apps). The IAP caps each app at 20
  invocations in flight per IAP task (429 above it, `EASIER_APP_MAX_INFLIGHT`), all the apps of one owner at 32
  (429, `EASIER_OWNER_MAX_INFLIGHT`) and all apps at 150 per task (503, `EASIER_LAMBDA_MAX_INFLIGHT`), which bounds how much of the account's
  Lambda concurrency one app takes through the IAP; scheduled crons and Run now go through the IAP too.
  See [Cost, Resource & DoS Guardrails](../05-security-and-isolation.md#5-cost-resource--dos-guardrails).
- Old Lambda versions of a live app are never deleted (needs `lambda:DeleteFunction` on qualified ARNs and a
  keep-active-plus-last-N policy). A **deleted** app's function (with all its versions), execution role, log group and
  images are removed 30 days after its deletion ([Data retention](data-retention.md); with `AppDataPurge` enabled, an
  admin change set).
- ECR only expires untagged images; a control-plane GC should delete app images that back neither the live release
  nor the last N releases of each app.
- Server builds share one CodeBuild project and role. Build containers can't reach the credentials endpoints, but a build
  that escaped its container could read other apps' source archives under `_staging/builds/` and push to the apps
  repository; isolate per build (per-build session policy or project).
