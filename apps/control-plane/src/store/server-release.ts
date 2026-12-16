import { fileText, type DeployFiles } from "../files.ts";

/**
 * What makes a release a server app (built in the cloud and run on Lambda or ECS) instead of static files. Three rules,
 * any of which is enough:
 *
 *  1. A root entry file: `server.ts`, `index.ts`, `server.js`, `index.js` or `app.py`. (With a root `index.html`,
 *     `index.js` and `index.ts` are browser scripts, not entrypoints.)
 *  2. A Node app whose `package.json` lists a server framework (`NODE_SERVER_DEPENDENCIES`) in `dependencies` and either
 *     has a `start` script or a `main` that names a file in the release. The entry file can sit anywhere (`src/index.js`).
 *     A static build project (Vite, CRA: a `build` script and no server framework in `dependencies`) stays static.
 *  3. A Python app: a top-level `.py` file that imports a web framework (`PYTHON_WEB_FRAMEWORKS`). The runtime shim's
 *     `start-python` (services/runtime-shim/internal/pystart) works out which file to run.
 */
export const DYNAMIC_ENTRYPOINTS = ["server.ts", "index.ts", "server.js", "index.js", "app.py"] as const;

/** Server frameworks and runtimes for Node: a `package.json` listing one in `dependencies` is a server app (rule 2). */
export const NODE_SERVER_DEPENDENCIES: ReadonlySet<string> = new Set([
  "express",
  "hono",
  "@hono/node-server",
  "fastify",
  "koa",
  "next",
  "@nestjs/core",
  "h3",
  "polka",
  "restify",
  "socket.io",
  "ws",
  "elysia",
]);

/** Python web frameworks: a top-level `.py` file importing one is a server app (rule 3). */
export const PYTHON_WEB_FRAMEWORKS = [
  "flask",
  "fastapi",
  "starlette",
  "quart",
  "django",
  "bottle",
  "streamlit",
  "gradio",
  "dash",
] as const;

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

const hasScript = (pkg: PackageJson, name: string): boolean => {
  const script = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts[name] : undefined;
  return typeof script === "string" && script.trim() !== "";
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

/** Rule 2: a Node server app whose entry isn't necessarily at the root. */
function isNodeServer(files: DeployFiles): boolean {
  const pkg = packageJson(files);
  // No server framework in `dependencies` means a static site, or a static build project (Vite, CRA: a `build` script,
  // the framework in `devDependencies` at most). Next.js has `build` and `start` and IS a server.
  if (!pkg || serverDependencies(pkg).length === 0) return false;
  return hasScript(pkg, "start") || mainFile(pkg, files) !== null;
}

/** Rule 3: a top-level Python file that imports a web framework. */
function isPythonServer(files: DeployFiles): boolean {
  return topLevelPythonFiles(files).some((path) => {
    const source = fileText(files[path] as Uint8Array);
    return source !== null && WEB_FRAMEWORK_IMPORT.test(pythonCodeOnly(source));
  });
}

export function isDynamicRelease(files: DeployFiles): boolean {
  // A root index.html means index.js/index.ts are browser scripts, not server entrypoints.
  const entrypoints = "index.html" in files ? DYNAMIC_ENTRYPOINTS.filter((ep) => !ep.startsWith("index.")) : DYNAMIC_ENTRYPOINTS;
  return entrypoints.some((ep) => ep in files) || isNodeServer(files) || isPythonServer(files);
}

/**
 * Why a release published as static files might have been meant as a server app, or null when it looks like a plain
 * static site. Shown in the deploy response (`warning`) so an agent that deployed a server app notices it was served as
 * files. Only meant for static releases.
 */
export function staticReleaseWarning(files: DeployFiles): string | null {
  const reasons: string[] = [];
  const fixes: string[] = [];
  const pkg = packageJson(files);
  // A `build` script makes it a static build project (Vite, CRA: their `start` is a dev server), not a missed server.
  if (pkg && hasScript(pkg, "start") && !hasScript(pkg, "build")) {
    reasons.push(
      `its package.json has a "start" script but lists no server framework (${[...NODE_SERVER_DEPENDENCIES].slice(0, 6).join(", ")}, …) in "dependencies" (devDependencies don't count)`,
    );
    fixes.push('list the framework in "dependencies" of package.json');
  }
  const python = topLevelPythonFiles(files);
  if (python.length > 0) {
    const shown = python.slice(0, 3).join(", ") + (python.length > 3 ? ", …" : "");
    reasons.push(`it has top-level Python files (${shown}) that import none of ${PYTHON_WEB_FRAMEWORKS.join(", ")}`);
    fixes.push("make the entry .py file import its web framework at the top level");
  }
  if (reasons.length === 0) return null;
  return (
    `Published as static files (its source is served as it is, nothing runs) because ${reasons.join(", and ")}. ` +
    `If this is a server app, ${fixes.join(" and ")}, then deploy again. If it is a static site, ignore this.`
  );
}
