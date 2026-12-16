import { fileText, type DeployFiles } from "../files.ts";

/**
 * What makes a release a server app (built in the cloud and run on Lambda or ECS) instead of static files. The rule: a
 * release is a server release only when the builder (`AppBuilderProject` in easier-dataplane.yaml) will actually build
 * and start it. Anything else keeps its old behaviour (static files, or a static build when it has a `build` script).
 * Any one of these is enough:
 *
 *  1. A root entry file: `server.ts`, `index.ts`, `server.js`, `index.js` or `app.py`. (With a root `index.html`,
 *     `index.js` and `index.ts` are browser scripts, not entrypoints.)
 *  2. A Node app whose entry can sit anywhere (`src/index.js`), with NO `build` script (the server image never runs one;
 *     a project with a `build` script is a static build: Vite, CRA, `tsc` + `node dist/index.js`, Next's `output: "export"`):
 *     a. its `package.json` lists a server framework (`NODE_SERVER_DEPENDENCIES`) in `dependencies` and has a `start`
 *        script (that isn't a static file server) or a `main` that names a file in the release; or
 *     b. its `start` script is `node|bun|tsx|ts-node <file>` and that file is in the release (a plain `node:http`
 *        server with no framework).
 *     Next.js in server mode is the one exception to "no build script": `next` in `dependencies`, a `start` script and
 *     no `output: "export"` in next.config.*. The Next image runs `npm run build` itself.
 *  3. A Python app: a top-level `.py` file (not a test or `setup.py`), or `app/main.py` (the FastAPI tutorial layout; the
 *     runtime shim's launcher looks there too), imports a web framework (`PYTHON_WEB_FRAMEWORKS`) and either the release
 *     has a `requirements.txt` or `pyproject.toml`, or that file has a conventional entry name (`PYTHON_ENTRY_NAMES`; the
 *     builder then installs the imported frameworks itself). A root `index.html` without a Python dependency file means a
 *     static site with a dev script: the Python rule is skipped. The runtime shim's `start-python`
 *     (services/runtime-shim/internal/pystart) works out which file to run.
 *
 * The control plane also tells the builder what it decided (`serverImageLang`, the `EASIER_APP_LANG` build variable, and
 * `pythonFrameworks`, the `EASIER_PY_FRAMEWORKS` one), so the image is the one for that decision and not a second guess
 * from the files.
 */
export const DYNAMIC_ENTRYPOINTS = ["server.ts", "index.ts", "server.js", "index.js", "app.py"] as const;

/** Server frameworks for Node: a `package.json` listing one in `dependencies` (and no build script) is a server app (rule 2a). */
export const NODE_SERVER_DEPENDENCIES: ReadonlySet<string> = new Set([
  "express",
  "hono",
  "@hono/node-server",
  "fastify",
  "koa",
  "@nestjs/core",
  "h3",
  "polka",
  "restify",
  "socket.io",
  "elysia",
]);

/** Python web frameworks: a top-level `.py` file importing one is a server app (rule 3). Every one has a pip package of its name. */
export const PYTHON_WEB_FRAMEWORKS = [
  "flask",
  "fastapi",
  "starlette",
  "quart",
  "litestar",
  "django",
  "bottle",
  "streamlit",
  "gradio",
  "dash",
] as const;

/** Top-level file names the Python launcher (`start-python`) looks for first; a framework import in one of them is enough. */
export const PYTHON_ENTRY_NAMES: ReadonlySet<string> = new Set([
  "main.py",
  "app.py",
  "server.py",
  "api.py",
  "wsgi.py",
  "asgi.py",
  "application.py",
  "streamlit_app.py",
  "Home.py",
  // The one nested entry the launcher (pystart's `priority`) looks for: the FastAPI tutorial layout.
  "app/main.py",
]);

/**
 * Python source with its comments removed and every string replaced by `""`, so what's left is code only: an
 * `import streamlit` inside a docstring or a `"#"` before a real import on the same line can't fool the check. Newlines
 * inside triple-quoted strings are kept, so the code's lines stay lines.
 */
export function pythonCodeOnly(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i] as string;
    if (c === "#") {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (c === '"' || c === "'") {
      const quote = source.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let j = i + quote.length;
      while (j < source.length && !source.startsWith(quote, j)) {
        if (source[j] === "\\") {
          if (source[j + 1] === "\n") out += "\n";
          j += 2;
          continue;
        }
        if (source[j] === "\n") {
          if (quote.length === 1) break; // an unterminated one-line string ends with its line
          out += "\n";
        }
        j++;
      }
      i = source.startsWith(quote, j) ? j + quote.length : j;
      out += '""';
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/**
 * A regex matching `import <name>`, `import <name> as x`, `import os, <name>` and `from <name>[.sub] import …` for any of
 * `names`, at the start of a statement (not `streamlit_aggrid`, not `flask_cors`).
 */
export function pythonImportOf(names: readonly string[]): RegExp {
  const alternatives = names.join("|");
  return new RegExp(
    `(?:^|;)[ \\t]*(?:from\\s+(?:${alternatives})\\b|import\\s+(?:[\\w.]+(?:\\s+as\\s+\\w+)?\\s*,\\s*)*(?:${alternatives})\\b)`,
    "m",
  );
}

const WEB_FRAMEWORK_IMPORT = pythonImportOf(PYTHON_WEB_FRAMEWORKS);

/** A top-level `.py` file that isn't an app's entry: tests and packaging scripts. */
const isHelperScript = (name: string): boolean =>
  name === "setup.py" || name === "conftest.py" || name.startsWith("test_") || name.endsWith("_test.py");

/** The top-level `.py` files of a release that may hold an app (not tests or packaging scripts), with their paths. */
export function topLevelPythonFiles(files: DeployFiles): string[] {
  return Object.keys(files).filter((path) => !path.includes("/") && path.endsWith(".py") && !isHelperScript(path));
}

/** The top-level `.py` files plus `app/main.py`: where an app can be (what the runtime shim's launcher looks at). */
const pythonCandidateFiles = (files: DeployFiles): string[] => [
  ...topLevelPythonFiles(files),
  ...(["app/main.py"] as const).filter((path) => path in files),
];

interface PackageJson {
  readonly main?: unknown;
  readonly scripts?: Record<string, unknown>;
  readonly dependencies?: Record<string, unknown>;
}

function packageJson(files: DeployFiles): PackageJson | null {
  const bytes = files["package.json"];
  const text = bytes ? fileText(bytes) : null;
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as PackageJson) : null;
  } catch {
    return null;
  }
}

const script = (pkg: PackageJson, name: string): string | null => {
  const value = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts[name] : undefined;
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
};

/** The `main` of a package.json as a path in the release (`./src/index.js` → `src/index.js`), or null. */
function mainFile(pkg: PackageJson, files: DeployFiles): string | null {
  if (typeof pkg.main !== "string") return null;
  const path = pkg.main.trim().replace(/^(?:\.\/)+/, "");
  return path !== "" && path in files ? path : null;
}

/** The server frameworks a `package.json` lists in `dependencies` (not `devDependencies`: a bundler's dev server isn't one). */
const serverDependencies = (pkg: PackageJson): string[] =>
  pkg.dependencies && typeof pkg.dependencies === "object"
    ? Object.keys(pkg.dependencies).filter((name) => NODE_SERVER_DEPENDENCIES.has(name))
    : [];

/**
 * A `start` script that serves files (or runs a bundler's dev or preview server) rather than an app of its own: `serve`,
 * `npx serve`, `http-server`, `live-server`, `vite`, `vite preview`, `astro preview`, `next export`, `bun index.html`
 * (Bun's static dev server), … Never a server signal.
 */
const STATIC_SERVER_SCRIPT =
  /(?:^|[\s;&|(]|\.bin\/)(?:serve|http-server|live-server|lite-server|sirv|sirv-cli|browser-sync|vite|astro|parcel|webpack-dev-server|webpack\s+serve|next\s+export|python3?\s+-m\s+http\.server)(?=\s|$)|(?:^|[\s;&|(])bun\s+(?:run\s+)?(?:-\S+\s+)*[^\s;&|]+\.html?(?=\s|$)/;
export const isStaticServerScript = (command: string): boolean => STATIC_SERVER_SCRIPT.test(command);

/** `npm run X`, `npm run-script X`, `bun run X`, `pnpm [run] X`, `yarn [run] X`: a script that hands over to another script. */
const RUNS_ANOTHER_SCRIPT = /^(?:npm\s+run(?:-script)?|bun\s+run|pnpm\s+run|yarn\s+run)\s+([A-Za-z0-9:_.-]+)(?=\s|$)/;

/**
 * The `start` script, and when it only runs another script of the package (`npm run dev`, `bun run serve`) that script's
 * command instead, one level deep (what the server image's `bun run start` ends up running). Null without a start script.
 */
function effectiveStart(pkg: PackageJson): string | null {
  const start = script(pkg, "start");
  if (start === null) return null;
  const delegate = RUNS_ANOTHER_SCRIPT.exec(start)?.[1];
  const target = delegate !== undefined && delegate !== "start" ? script(pkg, delegate) : null;
  return target ?? start;
}

/** Options of `node` and friends that take their value as the next word (`--require ./x.js`). */
const FLAGS_WITH_VALUE = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--env-file",
  "--conditions",
  "-C",
  "--tsconfig",
  "--project",
  "-P",
  "--ignore",
]);

/** Subcommands of `tsx` and `ts-node` that run the file all the same (`tsx watch src/index.ts`). */
const RUNNER_SUBCOMMANDS = new Set(["watch", "dev"]);

/** Extensions of files `node`, `bun`, `tsx` or `ts-node` run as a program (not `bun index.html`, Bun's static dev server). */
const SCRIPT_FILE = /\.(?:js|mjs|cjs|ts|mts|cts|jsx|tsx)$/;

interface StartCommand {
  readonly runner: "node" | "bun" | "tsx" | "ts-node";
  /** The word after the runner and its flags, as a path (`./src/index.js` → `src/index.js`); not checked against anything. */
  readonly target: string;
}

/** Parses `[cross-env] [ENV=x] node|bun|tsx|ts-node [flags] [watch] <file> …`; null when the command isn't one of those. */
function parseStartCommand(command: string): StartCommand | null {
  const words = command.trim().split(/\s+/);
  let i = 0;
  while (i < words.length && (words[i] === "cross-env" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] as string))) i++;
  const runner = words[i++];
  if (runner !== "node" && runner !== "bun" && runner !== "tsx" && runner !== "ts-node") return null;
  if (runner === "bun" && words[i] === "run") i++;
  for (;;) {
    const word = words[i];
    if (word === undefined) break;
    if (word.startsWith("-")) i += FLAGS_WITH_VALUE.has(word) ? 2 : 1;
    else if ((runner === "tsx" || runner === "ts-node") && RUNNER_SUBCOMMANDS.has(word)) i++;
    else break;
  }
  const target = (words[i] ?? "").replace(/^["']|["']$/g, "").replace(/^(?:\.\/)+/, "");
  return target !== "" && !/[&|;<>$`]/.test(target) ? { runner, target } : null;
}

/**
 * The file a start script runs when it is `node|bun|tsx|ts-node [flags] [watch] <file> …` (env assignments and
 * `cross-env` in front are skipped), the file is a script (.js .mjs .cjs .ts .mts .cts .jsx .tsx: not `bun index.html`)
 * and it is in the release, as a path in the release; else null. `deno run` isn't here: the Node image has no Deno, so
 * the builder couldn't start it.
 */
export function startScriptFile(command: string, files: DeployFiles): string | null {
  const parsed = parseStartCommand(command);
  return parsed !== null && SCRIPT_FILE.test(parsed.target) && parsed.target in files ? parsed.target : null;
}

/** Whether a `/` after `code` starts a regular expression (after an operator, `(`, `,`, `=`, a keyword, …) rather than dividing. */
function regexMayStartAfter(code: string): boolean {
  let end = code.length;
  while (end > 0 && /\s/.test(code[end - 1] as string)) end--;
  if (end === 0) return true;
  if ("(,=:[!&|?{};+-*%<>~^".includes(code[end - 1] as string)) return true;
  return /(?:^|[^\w$.])(?:return|typeof|case|in|of|delete|void|throw|new|else|do|yield|await)$/.test(code.slice(Math.max(0, end - 10), end));
}

/**
 * JavaScript or TypeScript source reduced to its code: comments (`// …`, `/* … *\/`) removed, every string and template
 * literal replaced by `""` (unless its text is one of `keep`, which stays as written) and every regular expression literal
 * by `0`, so config-looking text inside a string (`"output: 'export'"`) or a `//` inside a regex (`/[//]/`) can't be
 * mistaken for code or for the start of a comment. A regex literal is recognised by what comes before the `/` (after
 * `)`, an identifier or a number a `/` divides). Template literals are not parsed for their `${…}` code.
 */
export function jsCodeOnly(source: string, keep: readonly string[] = []): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i] as string;
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== c) {
        if (source[j] === "\\") j++;
        else if (source[j] === "\n" && c !== "`") break; // an unterminated one-line string ends with its line
        j++;
      }
      const text = source.slice(i + 1, j);
      out += keep.includes(text) && source[j] === c ? c + text + c : '""';
      i = j + 1;
    } else if (c === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      out += " ";
      i = end === -1 ? source.length : end + 2;
    } else if (c === "/" && regexMayStartAfter(out)) {
      let j = i + 1;
      let inClass = false;
      while (j < source.length && source[j] !== "\n" && (inClass || source[j] !== "/")) {
        if (source[j] === "\\") j++;
        else if (source[j] === "[") inClass = true;
        else if (source[j] === "]") inClass = false;
        j++;
      }
      if (source[j] === "/") {
        j++;
        while (/[a-z]/i.test(source[j] ?? "")) j++;
        out += "0";
        i = j;
      } else {
        out += c; // no closing `/` on the line: not a regex after all
        i++;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/**
 * `output: "export"` as written in a config (in code, not inside a string or a comment): also quoted keys (`"output": "export"`, `'output': 'export'`) and an
 * assignment (`nextConfig.output = "export"`). A conditional or computed `output` (`process.env.X ? "export" : undefined`)
 * doesn't match: it is a server (documented in lambda.md), which is what the build does when the condition is false.
 */
const NEXT_OUTPUT_EXPORT = /(?:\boutput|["'`]output["'`])\s*[:=]\s*["'`]export["'`]/;

/** next.config.* with `output: "export"` (a static export, built into `out/`): Next.js as a static build, not a server. */
function nextExports(files: DeployFiles): boolean {
  return Object.keys(files).some((path) => {
    if (!/^next\.config\.(?:js|mjs|cjs|ts|mts|cts)$/.test(path)) return false;
    const text = fileText(files[path] as Uint8Array);
    return text !== null && NEXT_OUTPUT_EXPORT.test(jsCodeOnly(text, ["output", "export"]));
  });
}

/**
 * Next.js in server mode: `next` in `dependencies`, a `start` script that isn't a static file server (`serve out` serves a
 * static export: the image's `npm run start -- -p 8080` would not be `next start`), and no static export in the config.
 * The Next image builds it itself.
 */
function isNextServer(pkg: PackageJson, files: DeployFiles): boolean {
  const dependencies = pkg.dependencies && typeof pkg.dependencies === "object" ? pkg.dependencies : {};
  const start = effectiveStart(pkg);
  return "next" in dependencies && start !== null && !isStaticServerScript(start) && !nextExports(files);
}

/** Rule 2: a Node server app whose entry isn't necessarily at the root. */
function isNodeServer(files: DeployFiles): boolean {
  const pkg = packageJson(files);
  if (!pkg) return false;
  if (isNextServer(pkg, files)) return true;
  // A `build` script makes it a static build project (Vite, CRA, `tsc`, a Next export): the server image never runs it.
  if (script(pkg, "build") !== null) return false;
  // What `bun run start` ends up running: the start script, or the script it hands over to (`npm run dev`).
  const start = effectiveStart(pkg);
  if (start !== null && isStaticServerScript(start)) return false;
  // The image runs `bun run start` whenever there is a start script, else a root entry or `main`.
  if (start !== null && startScriptFile(start, files) !== null) return true;
  return serverDependencies(pkg).length > 0 && (start !== null || mainFile(pkg, files) !== null);
}

/** Whether the release has a Python dependency file (the builder then installs from it). */
const hasPythonDependencyFile = (files: DeployFiles): boolean => "requirements.txt" in files || "pyproject.toml" in files;

/** The top-level Python files that import a web framework and may be the app (rule 3). */
function pythonServerFiles(files: DeployFiles): string[] {
  // A root index.html without a Python dependency file: a static site whose .py files are tooling (a dev script).
  if ("index.html" in files && !hasPythonDependencyFile(files)) return [];
  return pythonCandidateFiles(files).filter((path) => {
    if (!hasPythonDependencyFile(files) && !PYTHON_ENTRY_NAMES.has(path)) return false;
    const source = fileText(files[path] as Uint8Array);
    return source !== null && WEB_FRAMEWORK_IMPORT.test(pythonCodeOnly(source));
  });
}

const isPythonServer = (files: DeployFiles): boolean => pythonServerFiles(files).length > 0;

/**
 * The web frameworks the release's Python files import (in `PYTHON_WEB_FRAMEWORKS` order), for the builder to install when
 * the release has no `requirements.txt` or `pyproject.toml` (`EASIER_PY_FRAMEWORKS`): the same parser that decided this
 * is a Python server, so the installer and the detection can't disagree on an import form (`import os; import streamlit`).
 */
export function pythonFrameworks(files: DeployFiles): string[] {
  const sources = pythonCandidateFiles(files).flatMap((path) => {
    const source = fileText(files[path] as Uint8Array);
    return source === null ? [] : [pythonCodeOnly(source)];
  });
  return PYTHON_WEB_FRAMEWORKS.filter((name) => {
    const importsIt = pythonImportOf([name]);
    return sources.some((code) => importsIt.test(code));
  });
}

/** Whether a release is a Node server by a root entry file (rule 1, the Node ones). */
function hasRootNodeEntry(files: DeployFiles): boolean {
  const entrypoints = "index.html" in files ? DYNAMIC_ENTRYPOINTS.filter((ep) => !ep.startsWith("index.")) : DYNAMIC_ENTRYPOINTS;
  return entrypoints.some((ep) => ep !== "app.py" && ep in files);
}

export function isDynamicRelease(files: DeployFiles): boolean {
  return hasRootNodeEntry(files) || "app.py" in files || isNodeServer(files) || isPythonServer(files);
}

/** What the builder should build a server release as (its `EASIER_APP_LANG`); see `serverImageLang`. */
export type ServerImageLang = "go" | "python" | "node" | "next";

/**
 * The image the builder should generate for a server release, from this module's decision, or null when the files have
 * their own Dockerfile (the builder uses it) or the release isn't a server. Passed to the build as `EASIER_APP_LANG`;
 * a builder without it (an old data plane) sniffs the files instead, with the same priorities.
 */
export function serverImageLang(files: DeployFiles): ServerImageLang | null {
  if ("Dockerfile" in files || !isDynamicRelease(files)) return null;
  if ("go.mod" in files) return "go";
  const python = "app.py" in files || isPythonServer(files);
  const node = hasRootNodeEntry(files) || isNodeServer(files);
  // Both: the builder's old order, a Python dependency file or app.py first.
  if (python && (!node || hasPythonDependencyFile(files) || "app.py" in files)) return "python";
  const pkg = packageJson(files);
  return pkg && isNextServer(pkg, files) ? "next" : "node";
}

/** Folders that hold other people's code or tests, not the app. */
const NON_APP_FOLDER = /(?:^|\/)(?:node_modules|\.venv|venv|env|site-packages|tests?|docs?|examples?|scripts)\//;

/**
 * `.py` files in a folder (`backend/main.py`, `src/main.py`, `server/app.py`) with an entry name that import a web
 * framework: where an app often is, but not where the launcher looks (top-level files and `app/main.py`).
 */
function nestedPythonEntries(files: DeployFiles): string[] {
  return Object.keys(files).filter((path) => {
    if (!path.includes("/") || path === "app/main.py" || NON_APP_FOLDER.test(path)) return false;
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (!PYTHON_ENTRY_NAMES.has(name) || isHelperScript(name)) return false;
    const source = fileText(files[path] as Uint8Array);
    return source !== null && WEB_FRAMEWORK_IMPORT.test(pythonCodeOnly(source));
  });
}

const quoted = (names: Iterable<string>): string => [...names].join(", ");

/**
 * Why a release published as static files might have been meant as a server app, or null when it looks like a plain
 * static site (or a static build, or a static file server's start script). Shown in the deploy response (`warning`) so
 * an agent that deployed a server app notices it was served as files. Only meant for static releases; it is worded as
 * a question ("if this is meant to run as a server") because a static site can have these files too.
 */
export function staticReleaseWarning(files: DeployFiles): string | null {
  const reasons: string[] = [];
  const fixes: string[] = [];
  const pkg = packageJson(files);
  // What `bun run start` would run: the start script, or the script it hands over to (`npm run dev`).
  const start = pkg ? effectiveStart(pkg) : null;
  const hasBuildScript = pkg !== null && script(pkg, "build") !== null;
  const startsStaticServer = start !== null && isStaticServerScript(start);
  if (pkg && start !== null && !hasBuildScript && !startsStaticServer) {
    // A `build` script makes it a static build project; a static file server (`serve`, `vite preview`, …) is a static site.
    reasons.push(
      `its package.json has the start script "${start}", which isn't \`node <file>\` for a file in the release, and it lists none of ${quoted(NODE_SERVER_DEPENDENCIES)} in "dependencies" (devDependencies don't count)`,
    );
    fixes.push(
      "set the start script to `node <your server file>` for JavaScript or `bun <your server file>` for TypeScript (not `node <file>.ts`; the file must be in the deploy), or list the server framework in \"dependencies\"",
    );
  }
  if (pkg && hasBuildScript && !startsStaticServer) {
    // The server image never runs `build` (Next excepted): a server whose start needs its output has nothing to start.
    const frameworks = serverDependencies(pkg);
    const parsed = start !== null ? parseStartCommand(start) : null;
    const runsFile = parsed !== null && !/\.html?$/i.test(parsed.target);
    if (frameworks.length > 0 || runsFile) {
      const signs = [
        ...(frameworks.length > 0 ? [`lists ${frameworks.join(", ")} in "dependencies"`] : []),
        ...(runsFile ? [`has the start script "${start}"`] : []),
      ];
      reasons.push(
        `its package.json has a build script and ${signs.join(" and ")}, but the server image never runs a build script (only Next.js is built there), so a server that needs the build's output (NestJS, \`tsc\` and \`node dist/index.js\`, SvelteKit's adapter-node and \`node build\`) has nothing to start`,
      );
      fixes.push(
        "ship the built output in the deploy (build it first, include dist/ or build/, start it with `node <file>`) and remove the `build` script from package.json (any build script keeps the release a static build), or remove the build script and start the source with `bun src/index.ts`, or bring a Dockerfile",
      );
    }
  }
  const pythonNames = Object.keys(files).filter((path) => PYTHON_ENTRY_NAMES.has(path));
  const nestedEntries = nestedPythonEntries(files);
  const dependencyFileNamesFramework = ["requirements.txt", "pyproject.toml"].some((path) => {
    const text = files[path] ? fileText(files[path] as Uint8Array) : null;
    return text !== null && PYTHON_DEPENDENCY_MENTION.test(text);
  });
  // Not for a static site with a dev script (a root index.html and no dependency file), nor for conf.py or a build script.
  const python = !("index.html" in files) || hasPythonDependencyFile(files);
  if (python && nestedEntries.length > 0) {
    // The launcher only looks at top-level .py files and app/main.py: an app in backend/, src/ or server/ is never started.
    reasons.push(
      `${nestedEntries.slice(0, 3).join(", ")} imports a web framework, but only top-level .py files and app/main.py are started (not files in other folders)`,
    );
    fixes.push("move the entry to the root as `main.py` (or to `app/main.py`)");
  }
  if (python && (pythonNames.length > 0 || (dependencyFileNamesFramework && nestedEntries.length === 0))) {
    reasons.push(
      pythonNames.length > 0
        ? `the entry-looking file ${pythonNames.slice(0, 3).join(", ")} doesn't import any of ${quoted(PYTHON_WEB_FRAMEWORKS)} at the top level`
        : `its dependency file names a web framework, but no top-level .py file imports any of ${quoted(PYTHON_WEB_FRAMEWORKS)}`,
    );
    fixes.push("make the entry .py file import its web framework at the top level (import flask, from fastapi import FastAPI, import streamlit)");
  }
  if (reasons.length === 0) return null;
  return (
    `Published as static files (its source is served as it is, nothing runs) because ${reasons.join(", and ")}. ` +
    `If this is meant to run as a server, ${fixes.join(" and ")}, then deploy again. If it is a static site, ignore this.`
  );
}

/** A dependency file (requirements.txt, pyproject.toml) that names one of the frameworks as a package. */
const PYTHON_DEPENDENCY_MENTION = new RegExp(`(?:^|["'\\s,])(?:${PYTHON_WEB_FRAMEWORKS.join("|")})(?=$|["'\\s,\\[<>=!~;@(])`, "im");
