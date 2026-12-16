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
 *  3. A Python app: a top-level `.py` file (not a test or `setup.py`) imports a web framework (`PYTHON_WEB_FRAMEWORKS`)
 *     and either the release has a `requirements.txt` or `pyproject.toml`, or that file has a conventional entry name
 *     (`PYTHON_ENTRY_NAMES`; the builder then installs the imported frameworks itself). A root `index.html` without a
 *     Python dependency file means a static site with a dev script: the Python rule is skipped. The runtime shim's
 *     `start-python` (services/runtime-shim/internal/pystart) works out which file to run.
 *
 * The control plane also tells the builder what it decided (`serverImageLang`, the `EASIER_APP_LANG` build variable), so
 * the image is the one for that decision and not a second guess from the files.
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
 * `npx serve`, `http-server`, `live-server`, `vite`, `vite preview`, `astro preview`, `next export`, … Never a server signal.
 */
const STATIC_SERVER_SCRIPT =
  /(?:^|[\s;&|(]|\.bin\/)(?:serve|http-server|live-server|lite-server|sirv|sirv-cli|browser-sync|vite|astro|parcel|webpack-dev-server|webpack\s+serve|next\s+export|python3?\s+-m\s+http\.server)(?=\s|$)/;
export const isStaticServerScript = (command: string): boolean => STATIC_SERVER_SCRIPT.test(command);

/** Options of `node` that take their value as the next word (`--require ./x.js`). */
const FLAGS_WITH_VALUE = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "--env-file", "--conditions", "-C"]);

/**
 * The file a start script runs when it is `node|bun|tsx|ts-node [flags] <file> …` (env assignments and `cross-env` in
 * front are skipped) and that file is in the release, as a path in the release; else null. `deno run` isn't here: the
 * Node image has no Deno, so the builder couldn't start it.
 */
export function startScriptFile(command: string, files: DeployFiles): string | null {
  const words = command.trim().split(/\s+/);
  let i = 0;
  while (i < words.length && (words[i] === "cross-env" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] as string))) i++;
  const runner = words[i++];
  if (runner !== "node" && runner !== "bun" && runner !== "tsx" && runner !== "ts-node") return null;
  if (runner === "bun" && words[i] === "run") i++;
  while (i < words.length && (words[i] as string).startsWith("-")) i += FLAGS_WITH_VALUE.has(words[i] as string) ? 2 : 1;
  const file = (words[i] ?? "").replace(/^["']|["']$/g, "").replace(/^(?:\.\/)+/, "");
  return file !== "" && !/[&|;<>$`]/.test(file) && file in files ? file : null;
}

/** next.config.* with `output: "export"` (a static export, built into `out/`): Next.js as a static build, not a server. */
function nextExports(files: DeployFiles): boolean {
  return Object.keys(files).some((path) => {
    if (!/^next\.config\.(?:js|mjs|cjs|ts|mts|cts)$/.test(path)) return false;
    const text = fileText(files[path] as Uint8Array);
    return text !== null && /\boutput\s*:\s*["'`]export["'`]/.test(text);
  });
}

/** Next.js in server mode: `next` in `dependencies`, a `start` script, and no static export. The Next image builds it itself. */
function isNextServer(pkg: PackageJson, files: DeployFiles): boolean {
  const dependencies = pkg.dependencies && typeof pkg.dependencies === "object" ? pkg.dependencies : {};
  return "next" in dependencies && script(pkg, "start") !== null && !nextExports(files);
}

/** Rule 2: a Node server app whose entry isn't necessarily at the root. */
function isNodeServer(files: DeployFiles): boolean {
  const pkg = packageJson(files);
  if (!pkg) return false;
  if (isNextServer(pkg, files)) return true;
  // A `build` script makes it a static build project (Vite, CRA, `tsc`, a Next export): the server image never runs it.
  if (script(pkg, "build") !== null) return false;
  const start = script(pkg, "start");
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
  return topLevelPythonFiles(files).filter((path) => {
    if (!hasPythonDependencyFile(files) && !PYTHON_ENTRY_NAMES.has(path)) return false;
    const source = fileText(files[path] as Uint8Array);
    return source !== null && WEB_FRAMEWORK_IMPORT.test(pythonCodeOnly(source));
  });
}

const isPythonServer = (files: DeployFiles): boolean => pythonServerFiles(files).length > 0;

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
  const start = pkg ? script(pkg, "start") : null;
  // A `build` script is a static build project; a static file server (`serve`, `vite preview`, …) is a static site.
  if (pkg && start !== null && script(pkg, "build") === null && !isStaticServerScript(start)) {
    reasons.push(
      `its package.json has the start script "${start}", which isn't \`node <file>\` for a file in the release, and it lists none of ${quoted(NODE_SERVER_DEPENDENCIES)} in "dependencies" (devDependencies don't count)`,
    );
    fixes.push('set the start script to `node <your server file>` (the file must be in the deploy), or list the server framework in "dependencies"');
  }
  const pythonNames = Object.keys(files).filter((path) => PYTHON_ENTRY_NAMES.has(path));
  const dependencyFileNamesFramework = ["requirements.txt", "pyproject.toml"].some((path) => {
    const text = files[path] ? fileText(files[path] as Uint8Array) : null;
    return text !== null && PYTHON_DEPENDENCY_MENTION.test(text);
  });
  // Not for a static site with a dev script (a root index.html and no dependency file), nor for conf.py or a build script.
  const python = !("index.html" in files) || hasPythonDependencyFile(files);
  if (python && (pythonNames.length > 0 || dependencyFileNamesFramework)) {
    const named = pythonNames.length > 0 ? `the entry-looking file ${pythonNames.slice(0, 3).join(", ")}` : "its dependency file names a web framework, but no top-level .py file";
    reasons.push(`${named} imports none of ${quoted(PYTHON_WEB_FRAMEWORKS)} at the top level`);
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
