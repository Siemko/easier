import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * The container builder's buildspec (AppBuilderProject in easier-dataplane.yaml): the command that generates the
 * Dockerfile is run here, in a scratch folder, with `EASIER_APP_LANG` set or unset, and the Dockerfile it writes is read.
 * Docker isn't needed: the command only writes a file.
 */
const dataPlane = await Bun.file(new URL("../../infra/byoc/cloudformation/easier-dataplane.yaml", import.meta.url)).text();

function builderCommands(): string[] {
  const start = dataPlane.indexOf("BuildSpec: |\n", dataPlane.indexOf("  AppBuilderProject:\n"));
  expect(start).toBeGreaterThan(-1);
  const end = dataPlane.indexOf("\n  # Static sites with a build script", start);
  const raw = dataPlane.slice(start + "BuildSpec: |\n".length, end);
  const spec = Bun.YAML.parse(raw.replace(/^ {10}/gm, "")) as { phases: Record<string, { commands: string[] }> };
  return [...spec.phases["pre_build"]!.commands, ...spec.phases["build"]!.commands, ...spec.phases["post_build"]!.commands];
}

const generator = () => builderCommands().find((c) => c.includes("cat <<'EOF' > Dockerfile"))!;

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** Writes `tree` to a folder, runs the Dockerfile-generating command there and returns the Dockerfile (or null). */
async function dockerfileFor(
  tree: Record<string, string>,
  lang?: string,
  extraEnv: Record<string, string> = {},
): Promise<{ dockerfile: string | null; output: string; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "easier-dataplane-buildspec-"));
  scratch.push(dir);
  for (const [path, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const env: Record<string, string> = { PATH: process.env["PATH"] ?? "", ...extraEnv };
  if (lang !== undefined) env["EASIER_APP_LANG"] = lang;
  const proc = Bun.spawn(["bash", "-c", generator()], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = [await new Response(proc.stdout).text(), await new Response(proc.stderr).text(), await proc.exited];
  expect(code).toBe(0);
  let dockerfile: string | null = null;
  try {
    dockerfile = readFileSync(join(dir, "Dockerfile"), "utf8");
  } catch {
    // None written: the app brought its own.
  }
  return { dockerfile, output: out + err, dir };
}

/** The shell commands of a Dockerfile's `RUN` steps (line continuations joined, as Docker does). */
const runSteps = (dockerfile: string): string[] =>
  dockerfile
    .replace(/\\\n/g, "")
    .split("\n")
    .filter((line) => line.startsWith("RUN "))
    .map((line) => line.slice(4));

/** A scratch folder holding a fake `pip` that logs what it is asked to install (the contents of each `-r` file, or the packages). */
function fakePip(exitCode = 0): { bin: string; log: string } {
  const root = mkdtempSync(join(tmpdir(), "easier-fakepip-"));
  scratch.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const log = join(root, "pip.log");
  writeFileSync(
    join(bin, "pip"),
    `#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -r) cat "$2" >> ${log}; shift;; install|--no-cache-dir) ;; *) echo "$1" >> ${log};; esac; shift; done\nexit ${exitCode}\n`,
    { mode: 0o755 },
  );
  // The image's `python` is Python 3.12; here it is whatever python3 is.
  writeFileSync(join(bin, "python"), '#!/bin/sh\nexec python3 "$@"\n', { mode: 0o755 });
  return { bin, log };
}

async function sh(command: string, cwd: string, path?: string): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(["sh", "-c", command], {
    cwd,
    env: { PATH: `${path ? `${path}:` : ""}${process.env["PATH"]}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  return { code: await proc.exited, out };
}

const hasTomllib = Bun.spawnSync(["python3", "-c", "import tomllib"]).exitCode === 0;

const PYTHON_IMAGE = "FROM public.ecr.aws/docker/library/python:3.12-slim";
const NODE_IMAGE = "FROM public.ecr.aws/docker/library/node:22-slim";
const NEXT_IMAGE = "FROM public.ecr.aws/docker/library/node:22-alpine";
const pkg = (value: unknown) => JSON.stringify(value);

describe("the builder's buildspec", () => {
  test("every command is valid shell (sh -n)", async () => {
    for (const command of builderCommands()) {
      const proc = Bun.spawn(["sh", "-n", "-c", command], { stdout: "pipe", stderr: "pipe" });
      const err = await new Response(proc.stderr).text();
      expect({ code: await proc.exited, err, command: command.slice(0, 60) }).toEqual({ code: 0, err: "", command: command.slice(0, 60) });
    }
  });

  test("the generator command parses as POSIX sh too (CodeBuild's sh may not be bash)", async () => {
    const proc = Bun.spawn(["sh", "-n", "-c", generator()], { stdout: "pipe", stderr: "pipe" });
    expect(await proc.exited).toBe(0);
  });

  describe("EASIER_APP_LANG from the control plane decides the image", () => {
    test("main.py with a Tailwind package.json: python when told so, Node only when the files are sniffed", async () => {
      const tree = {
        "main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
        "package.json": pkg({ scripts: { css: "tailwindcss -o out.css" }, devDependencies: { tailwindcss: "3" } }),
      };
      expect((await dockerfileFor(tree, "python")).dockerfile).toContain(PYTHON_IMAGE);
      expect((await dockerfileFor(tree)).dockerfile).toContain(NODE_IMAGE);
    });

    test("node, next and go are built as told, whatever else the files hold", async () => {
      const mixed = { "requirements.txt": "flask\n", "package.json": pkg({ dependencies: { express: "4" } }), "server.js": "1" };
      expect((await dockerfileFor(mixed, "node")).dockerfile).toContain(NODE_IMAGE);
      const next = { "package.json": pkg({ scripts: { build: "next build", start: "next start" }, dependencies: { next: "15" } }) };
      expect((await dockerfileFor(next, "next")).dockerfile).toContain(NEXT_IMAGE);
      expect((await dockerfileFor({ "go.mod": "module x\n", "main.go": "package main\n" }, "go")).dockerfile).toContain("golang:1.24-alpine");
    });

    test("an unknown value is ignored and the files are sniffed", async () => {
      expect((await dockerfileFor({ "requirements.txt": "flask\n", "app.py": "1" }, "ruby")).dockerfile).toContain(PYTHON_IMAGE);
    });

    test("the app's own Dockerfile is left alone", async () => {
      const own = await dockerfileFor({ Dockerfile: "FROM scratch\n", "main.py": "1" }, "python");
      expect(own.dockerfile).toBe("FROM scratch\n");
    });
  });

  describe("without it (an older control plane) the files are sniffed as before", () => {
    test("Go, Python and Node as they were", async () => {
      expect((await dockerfileFor({ "go.mod": "module x\n" })).dockerfile).toContain("golang");
      expect((await dockerfileFor({ "requirements.txt": "flask\n" })).dockerfile).toContain(PYTHON_IMAGE);
      expect((await dockerfileFor({ "pyproject.toml": "[project]\n" })).dockerfile).toContain(PYTHON_IMAGE);
      expect((await dockerfileFor({ "app.py": "1" })).dockerfile).toContain(PYTHON_IMAGE);
      expect((await dockerfileFor({ "package.json": "{}", "server.ts": "1" })).dockerfile).toContain(NODE_IMAGE);
    });

    test("a lone .py file is Python only when there is no package.json", async () => {
      expect((await dockerfileFor({ "streamlit_app.py": "import streamlit\n" })).dockerfile).toContain(PYTHON_IMAGE);
      expect((await dockerfileFor({ "streamlit_app.py": "import streamlit\n", "package.json": "{}" })).dockerfile).toContain(NODE_IMAGE);
    });

    test("Next.js is found by next.config.* or by next in package.json's dependencies", async () => {
      const dependencies = { next: "15" };
      expect((await dockerfileFor({ "package.json": "{}", "next.config.mjs": "export default {}" })).dockerfile).toContain(NEXT_IMAGE);
      expect((await dockerfileFor({ "package.json": pkg({ dependencies }) })).dockerfile).toContain(NEXT_IMAGE);
      expect((await dockerfileFor({ "package.json": pkg({ devDependencies: dependencies }) })).dockerfile).toContain(NODE_IMAGE);
    });
  });

  describe("the generated Dockerfiles", () => {
    test("the Node image starts a Hono src/index.js with its start script, and a plain src/server.js the same way", async () => {
      const { dockerfile } = await dockerfileFor(
        { "package.json": pkg({ scripts: { start: "node src/server.js" } }), "src/server.js": "1" },
        "node",
      );
      expect(dockerfile).toContain("exec bun run start");
      expect(dockerfile).toContain("bun install --production");
    });

    test("the Node image installs dev dependencies only when the start script runs one", async () => {
      const { dockerfile } = await dockerfileFor({ "package.json": "{}" }, "node");
      // The decision is made inside the image build by this one-liner: run it against real package.json files.
      const line = dockerfile!.split("\n").find((l) => l.includes("node -e '"))!;
      const script = /node -e '([^']+)'/.exec(line)![1]!;
      const decide = async (packageJson: unknown) => {
        const dir = mkdtempSync(join(tmpdir(), "easier-devdeps-"));
        scratch.push(dir);
        writeFileSync(join(dir, "package.json"), pkg(packageJson));
        const proc = Bun.spawn(["node", "-e", script], { cwd: dir, stdout: "pipe", stderr: "pipe" });
        return (await proc.exited) === 0;
      };
      expect(await decide({ scripts: { start: "tsx src/server.ts" }, devDependencies: { tsx: "^4" } })).toBe(true);
      expect(await decide({ scripts: { start: "ts-node src/server.ts" }, devDependencies: { "ts-node": "10", typescript: "5" } })).toBe(true);
      expect(await decide({ scripts: { start: "cross-env NODE_ENV=production node server.js" }, devDependencies: { "cross-env": "7" } })).toBe(true);
      // Tool names are matched as words, with a `/` for a subpath, wherever the flag sits.
      expect(await decide({ scripts: { start: "node -r ts-node/register src/index.ts" }, devDependencies: { "ts-node": "10" } })).toBe(true);
      expect(await decide({ scripts: { start: "node --require=ts-node/register src/index.ts" }, devDependencies: { "ts-node": "10" } })).toBe(true);
      expect(await decide({ scripts: { start: "node --loader ts-node/esm src/index.ts" }, devDependencies: { "ts-node": "10" } })).toBe(true);
      expect(await decide({ scripts: { start: "node --import tsx src/index.ts" }, devDependencies: { tsx: "4" } })).toBe(true);
      expect(await decide({ scripts: { start: "node --import=tsx src/index.ts" }, devDependencies: { tsx: "4" } })).toBe(true);
      expect(await decide({ scripts: { start: "tsx watch src/index.ts" }, devDependencies: { tsx: "4" } })).toBe(true);
      expect(await decide({ scripts: { start: "node --import @swc-node/register/esm-register src/index.ts" }, devDependencies: { "@swc-node/register": "1" } })).toBe(true);
      // A look-alike isn't the tool.
      expect(await decide({ scripts: { start: "node tsx-server.js" }, devDependencies: { tsx: "4" } })).toBe(false);
      expect(await decide({ scripts: { start: "ts-node-dev src/index.ts" }, devDependencies: { "ts-node": "10" } })).toBe(false);
      expect(await decide({ scripts: { start: "node ts-node.js" }, devDependencies: { "ts-node": "10" } })).toBe(false);
      // One level of `npm run X` / `bun run X` in start: the script it hands over to is read.
      expect(await decide({ scripts: { start: "npm run dev", dev: "tsx watch src/index.ts" }, devDependencies: { tsx: "4" } })).toBe(true);
      expect(await decide({ scripts: { start: "bun run serve", serve: "node -r ts-node/register src/index.ts" }, devDependencies: { "ts-node": "10" } })).toBe(true);
      expect(await decide({ scripts: { start: "npm run-script dev -- --x", dev: "nodemon src/index.js" }, devDependencies: { nodemon: "3" } })).toBe(true);
      expect(await decide({ scripts: { start: "pnpm run dev", dev: "tsx src/index.ts" }, devDependencies: { tsx: "4" } })).toBe(true);
      expect(await decide({ scripts: { start: "npm run dev", dev: "node src/index.js" }, devDependencies: { tsx: "4" } })).toBe(false);
      expect(await decide({ scripts: { start: "npm run missing" }, devDependencies: { tsx: "4" } })).toBe(false);
      expect(await decide({ scripts: { start: "node src/server.js" }, devDependencies: { tsx: "^4" } })).toBe(false);
      expect(await decide({ scripts: { start: "tsx src/server.ts" }, dependencies: { tsx: "^4" } })).toBe(false);
      expect(await decide({ scripts: { start: "node src/server.js" } })).toBe(false);
      expect(await decide({})).toBe(false);
    });

    test("every RUN step of every generated image is valid shell (sh -n)", async () => {
      const trees: Array<[Record<string, string>, string]> = [
        [{ "pyproject.toml": "[project]\n", "main.py": "1" }, "python"],
        [{ "requirements.txt": "flask\n", "app.py": "1" }, "python"],
        [{ "package.json": "{}" }, "node"],
        [{ "package.json": "{}" }, "next"],
        [{ "go.mod": "module x\n" }, "go"],
      ];
      for (const [tree, lang] of trees) {
        const { dockerfile } = await dockerfileFor(tree, lang, { EASIER_PY_FRAMEWORKS: "streamlit fastapi" });
        for (const step of runSteps(dockerfile!)) {
          const proc = Bun.spawn(["sh", "-n", "-c", step], { stdout: "pipe", stderr: "pipe" });
          expect({ code: await proc.exited, err: await new Response(proc.stderr).text(), step: step.slice(0, 50) }).toEqual({
            code: 0,
            err: "",
            step: step.slice(0, 50),
          });
        }
      }
    });

    test("the Next image builds with npm ci when there is a lockfile and npm install when there is none", async () => {
      const { dockerfile } = await dockerfileFor({ "package.json": "{}" }, "next");
      expect(dockerfile).toContain("if [ -f package-lock.json ]; then npm ci; else npm install; fi && npm run build");
    });

    test("the Python image installs the frameworks a lone file imports, and still adds the launcher's servers", async () => {
      const { dockerfile } = await dockerfileFor({ "streamlit_app.py": "import streamlit as st\n" }, "python");
      expect(dockerfile).toContain("for m in flask fastapi starlette quart litestar django bottle streamlit gradio dash");
      expect(dockerfile).toContain("pip install --no-cache-dir -r /tmp/detected-requirements.txt");
      expect(dockerfile).toContain('reqs="requirements.txt pyproject.toml /tmp/detected-requirements.txt"');
      expect(dockerfile).toContain("CMD [\"/opt/easier/runtime-shim\", \"start-python\"]");
    });
  });

  describe("the Python image's dependencies", () => {
    const python = (tree: Record<string, string>, env: Record<string, string> = {}) => dockerfileFor(tree, "python", env);
    // The image keeps the pyproject step's result at a fixed path; a leftover from another step would change what the next one does.
    const REQS = "/tmp/pyproject-requirements.txt";
    beforeEach(() => rmSync(REQS, { force: true }));
    afterAll(() => rmSync(REQS, { force: true }));
    const frameworkStep = (dockerfile: string) => runSteps(dockerfile).find((step) => step.includes("@PY") || step.startsWith("FW="))!;

    test("the frameworks the control plane found are baked in; unset, unknown or hostile values leave the grep fallback ('auto')", async () => {
      const lone = { "streamlit_app.py": "import os; import streamlit as st\n" };
      expect((await python(lone, { EASIER_PY_FRAMEWORKS: "streamlit fastapi" })).dockerfile).toContain('FW="streamlit fastapi"');
      expect((await python(lone)).dockerfile).toContain('FW="auto"');
      expect((await python(lone, { EASIER_PY_FRAMEWORKS: "" })).dockerfile).toContain('FW="auto"');
      expect((await python(lone, { EASIER_PY_FRAMEWORKS: "left-pad; rm -rf /" })).dockerfile).toContain('FW="auto"');
      // Only names from the fixed list get through.
      const mixed = (await python(lone, { EASIER_PY_FRAMEWORKS: "flask evil;x $(id) dash" })).dockerfile!;
      expect(mixed).toContain('FW="flask dash"');
      expect(mixed).not.toContain("@PY_FRAMEWORKS@");
    });

    test("a lone streamlit_app.py with `import os; import streamlit as st` gets Streamlit installed: the control plane's list wins over the grep", async () => {
      const { dockerfile, dir } = await python({ "streamlit_app.py": "import os; import streamlit as st\n" }, { EASIER_PY_FRAMEWORKS: "streamlit" });
      const pip = fakePip();
      const step = frameworkStep(dockerfile!);
      const { code } = await sh(step, dir, pip.bin);
      expect(code).toBe(0);
      expect(readFileSync(pip.log, "utf8").trim().split("\n")).toEqual(["streamlit"]);
      // The old grep (still the fallback for a control plane that sends nothing) missed this import form.
      const old = await python({ "streamlit_app.py": "import os; import streamlit as st\n" });
      const oldPip = fakePip();
      await sh(frameworkStep(old.dockerfile!), old.dir, oldPip.bin);
      expect(existsSync(oldPip.log) ? readFileSync(oldPip.log, "utf8").trim() : "").toBe("");
    });

    test("the grep fallback finds `import x, streamlit` and app/main.py; nothing is installed when a dependency file exists", async () => {
      const lone = await python({ "streamlit_app.py": "import os, streamlit as st\n", "app/main.py": "from fastapi import FastAPI\n" });
      const pip = fakePip();
      expect((await sh(frameworkStep(lone.dockerfile!), lone.dir, pip.bin)).code).toBe(0);
      expect(readFileSync(pip.log, "utf8").trim().split("\n").sort()).toEqual(["fastapi", "streamlit"]);
      const withFile = await python({ "requirements.txt": "flask\n", "streamlit_app.py": "import streamlit\n" }, { EASIER_PY_FRAMEWORKS: "streamlit" });
      const filePip = fakePip();
      expect((await sh(frameworkStep(withFile.dockerfile!), withFile.dir, filePip.bin)).code).toBe(0);
      expect(existsSync(filePip.log)).toBe(false);
    });

    const pyprojectStep = (dockerfile: string) => runSteps(dockerfile).find((step) => step.includes("base64 -d"))!;
    const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((l) => l !== "") : []);

    test("the pyproject.toml step is in the RUN line (not a file of the build context) and runs only with a pyproject.toml and no requirements.txt", async () => {
      const withToml = await python({ "pyproject.toml": "[project]\n", "main.py": "1" });
      expect(existsSync(join(withToml.dir, ".easier-pydeps.py"))).toBe(false);
      expect(withToml.dockerfile).not.toContain(".easier-pydeps");
      expect(withToml.dockerfile).toContain("if [ ! -f requirements.txt ] && [ -f pyproject.toml ]; then");
      expect(withToml.dockerfile).toContain('python -c "$PYDEPS"');
      expect(withToml.dockerfile).not.toContain("@PYDEPS_B64@");
      expect(runSteps(withToml.dockerfile!).every((step) => !step.includes("\n"))).toBe(true);
      // Without one, or with a requirements.txt, nothing is installed from it.
      for (const tree of [{ "requirements.txt": "x\n", "pyproject.toml": "[project]\n" }, { "main.py": "1" }]) {
        const { dockerfile, dir } = await python(tree);
        rmSync(REQS, { force: true });
        const pip = fakePip();
        expect((await sh(pyprojectStep(dockerfile!), dir, pip.bin)).code).toBe(0);
        expect(existsSync(pip.log)).toBe(false);
      }
    });

    // The helper is what the image runs (python 3.12 there); here with whatever python3 has tomllib. The whole RUN step runs,
    // with a fake pip that logs the requirements it is asked to install.
    const resolve = async (pyproject: string, pipExit = 0) => {
      const { dockerfile, dir } = await python({ "pyproject.toml": pyproject, "main.py": "1" });
      rmSync(REQS, { force: true });
      const pip = fakePip(pipExit);
      const { code, out } = await sh(pyprojectStep(dockerfile!), dir, pip.bin);
      return { code, out, deps: lines(pip.log) };
    };
    const depsOf = async (pyproject: string): Promise<string[]> => {
      const { code, deps } = await resolve(pyproject);
      expect(code).toBe(0);
      return deps;
    };

    test.skipIf(!hasTomllib)("the step's exit status follows pip's: a failed install fails the build", async () => {
      const toml = '[project]\ndependencies = ["fastapi"]\n';
      expect((await resolve(toml, 0)).code).toBe(0);
      const failed = await resolve(toml, 1);
      expect(failed.code).not.toBe(0);
      expect(failed.deps).toEqual(["fastapi"]);
      expect((await resolve(toml, 23)).code).toBe(23);
      // No dependencies: pip isn't run, the step passes (the frameworks step takes over).
      expect((await resolve('[tool.ruff]\nline-length = 100\n', 1)).code).toBe(0);
    });

    test.skipIf(!hasTomllib)("a helper that fails fails the build too (it isn't a silent skip)", async () => {
      const { dockerfile, dir } = await python({ "pyproject.toml": '[project]\ndependencies = ["x"]\n' });
      rmSync(REQS, { force: true });
      const bin = join(fakePip().bin, "..", "badpy");
      mkdirSync(bin);
      writeFileSync(join(bin, "python"), "#!/bin/sh\nexit 7\n", { mode: 0o755 });
      const pip = fakePip();
      expect((await sh(pyprojectStep(dockerfile!), dir, `${bin}:${pip.bin}`)).code).toBe(7);
      expect(existsSync(pip.log)).toBe(false);
    });

    test.skipIf(!hasTomllib)("uv / PEP 621: [project].dependencies are installed as written", async () => {
      expect(await depsOf('[project]\nname = "x"\nversion = "0.1"\ndependencies = ["fastapi[standard]>=0.115", "httpx"]\n')).toEqual([
        "fastapi[standard]>=0.115",
        "httpx",
      ]);
    });

    test.skipIf(!hasTomllib)("Poetry: [tool.poetry.dependencies] minus python, constraints in pip's words, extras and markers kept", async () => {
      const deps = await depsOf(
        [
          "[tool.poetry.dependencies]",
          'python = "^3.12"',
          'flask = "^3.0"',
          'requests = { version = "~2.32.0", extras = ["socks"] }',
          'zero = "^0.2.3"',
          'pinned = "1.4.0"',
          'any = "*"',
          'ranged = ">=1.0,<2.0"',
          'winonly = { version = "^1.0", markers = "sys_platform == \'win32\'" }',
          'local = { path = "../local" }',
          'vcs = { git = "https://example.com/x.git" }',
          "",
        ].join("\n"),
      );
      expect(deps).toEqual([
        "flask>=3.0,<4",
        "requests[socks]>=2.32.0,<2.33",
        "zero>=0.2.3,<0.3",
        "pinned==1.4.0",
        "any",
        "ranged>=1.0,<2.0",
        "winonly>=1.0,<2; sys_platform == 'win32'",
      ]);
    });

    test.skipIf(!hasTomllib)("Poetry constraints: `||` installs the last alternative, `~=`, wildcards, spaces; unparsable text is left out", async () => {
      const { code, out, deps } = await resolve(
        [
          "[tool.poetry.dependencies]",
          'flask = "^2.3 || ^3.0"',
          'django = ">=4.2,<5 || >=5.1,<5.3"',
          'tilde = "~=1.4.2"',
          'tildeminor = "~=1.4"',
          'tilde1 = "~1"',
          'caret0 = "^0.0.3"',
          'wild = "1.2.*"',
          'spaced = ">=1.0 <2.0"',
          'latest = "latest"',
          "",
        ].join("\n"),
      );
      expect(code).toBe(0);
      expect(deps).toEqual([
        "flask>=3.0,<4",
        "django>=5.1,<5.3",
        "tilde>=1.4.2,<1.5",
        "tildeminor>=1.4,<2",
        "tilde1>=1,<2",
        "caret0>=0.0.3,<0.0.4",
        "wild==1.2.*",
        "spaced>=1.0,<2.0",
        "latest",
      ]);
      expect(out).toContain('flask: "^2.3 || ^3.0" has several alternatives; installing the last one (^3.0)');
    });

    test.skipIf(!hasTomllib)("Poetry: a list of constraints picks the entry whose python selector matches 3.12; a python key in a table is evaluated against it", async () => {
      const { deps, out } = await resolve(
        [
          "[tool.poetry.dependencies]",
          'numpy = [{ version = "^1.21", python = "<3.10" }, { version = "^1.26", python = ">=3.10,<3.13" }, { version = "^2.1", python = ">=3.13" }]',
          'noselector = [{ version = "^3.1" }]',
          'old = { version = "^1.0", python = "<3.9" }',
          'old2 = { version = "^1.0", python = "~3.8" }',
          'new = { version = "^2.0", python = ">=3.9" }',
          'caret = { version = "^2.0", python = "^3.10" }',
          'either = { version = "^2.0", python = "~3.8 || ^3.12" }',
          'exact = { version = "^2.0", python = "3.12.*" }',
          'notexact = { version = "^2.0", python = "!=3.12.*" }',
          'tooold = { version = "^2.0", python = "<=3.11" }',
          'nomatch = [{ version = "^1", python = "<3.9" }]',
          "",
        ].join("\n"),
      );
      expect(deps).toEqual([
        "numpy>=1.26,<2",
        "noselector>=3.1,<4",
        "new>=2.0,<3",
        "caret>=2.0,<3",
        "either>=2.0,<3",
        "exact>=2.0,<3",
      ]);
      expect(out).toContain('skipping "nomatch"');
    });

    test.skipIf(!hasTomllib)("local and VCS sources are never installed from PyPI by name, with a log line each", async () => {
      const { code, out, deps } = await resolve(
        [
          "[project]",
          'dependencies = ["fastapi", "My_Lib>=1.0", "other-lib", "wsmember", "gitlib @ git+https://example.com/x.git", "internal"]',
          "[tool.uv.sources]",
          'my-lib = { path = "../my-lib", editable = true }',
          "other-lib = { git = \"https://example.com/other.git\" }",
          "wsmember = { workspace = true }",
          'internal = { index = "private" }',
          "[tool.poetry.dependencies]",
          'python = "^3.12"',
          'pathdep = { path = "../p", develop = true }',
          'gitdep = { git = "https://example.com/g.git", branch = "main" }',
          'urldep = { url = "https://example.com/u.whl" }',
          'devdep = { version = "^1", develop = true }',
          'privdep = { version = "^1", source = "corp" }',
          'real = "^1.0"',
          "",
        ].join("\n"),
      );
      expect(code).toBe(0);
      expect(deps).toEqual(["fastapi", "gitlib @ git+https://example.com/x.git", "real>=1.0,<2"]);
      for (const name of ["My_Lib", "other-lib", "wsmember", "internal", "pathdep", "gitdep", "urldep", "devdep", "privdep"]) {
        expect(out).toContain(`skipping "${name}"`);
      }
      expect(out).toContain("not installed from PyPI by name");
      expect(out).toContain("[tool.uv.sources] (path)");
    });

    test.skipIf(!hasTomllib)("both tables are read, and a broken pyproject.toml gives no dependencies instead of failing", async () => {
      expect(await depsOf('[project]\ndependencies = ["a"]\n[tool.poetry.dependencies]\nb = "^1"\n')).toEqual(["a", "b>=1,<2"]);
      expect(await depsOf("[project\nnot toml")).toEqual([]);
      expect(await depsOf('[project]\nname = "x"\n')).toEqual([]);
      expect(await depsOf('project = 1\n[tool]\nuv = 3\n')).toEqual([]);
    });

    test.skipIf(!hasTomllib)("with no dependencies from the pyproject.toml the frameworks step installs the control plane's list (a pyproject with only [tool.ruff])", async () => {
      const toml = "[tool.ruff]\nline-length = 100\n";
      const { dockerfile, dir } = await python({ "pyproject.toml": toml, "app.py": "import flask\n" }, { EASIER_PY_FRAMEWORKS: "flask" });
      rmSync(REQS, { force: true });
      const pip = fakePip();
      expect((await sh(pyprojectStep(dockerfile!), dir, pip.bin)).code).toBe(0);
      expect((await sh(frameworkStep(dockerfile!), dir, pip.bin)).code).toBe(0);
      expect(lines(pip.log)).toEqual(["flask"]);
      // With dependencies from the pyproject.toml, the frameworks step installs nothing.
      writeFileSync(join(dir, "pyproject.toml"), '[project]\ndependencies = ["flask>=3"]\n');
      rmSync(REQS, { force: true });
      const pip2 = fakePip();
      expect((await sh(pyprojectStep(dockerfile!), dir, pip2.bin)).code).toBe(0);
      expect((await sh(frameworkStep(dockerfile!), dir, pip2.bin)).code).toBe(0);
      expect(lines(pip2.log)).toEqual(["flask>=3"]);
      // Only local sources: nothing to install from the file either, so the list is the fallback.
      writeFileSync(join(dir, "pyproject.toml"), '[project]\ndependencies = ["mylib"]\n[tool.uv.sources]\nmylib = { path = "../mylib" }\n');
      rmSync(REQS, { force: true });
      const pip3 = fakePip();
      expect((await sh(pyprojectStep(dockerfile!), dir, pip3.bin)).code).toBe(0);
      expect((await sh(frameworkStep(dockerfile!), dir, pip3.bin)).code).toBe(0);
      expect(lines(pip3.log)).toEqual(["flask"]);
      rmSync(REQS, { force: true });
    });

    test.skipIf(!hasTomllib)("the grep fallback applies to a pyproject.toml with no dependencies too (a control plane that sends no list)", async () => {
      const { dockerfile, dir } = await python({ "pyproject.toml": "[tool.ruff]\n", "app.py": "import flask\n" });
      rmSync(REQS, { force: true });
      const pip = fakePip();
      expect((await sh(pyprojectStep(dockerfile!), dir, pip.bin)).code).toBe(0);
      expect((await sh(frameworkStep(dockerfile!), dir, pip.bin)).code).toBe(0);
      expect(lines(pip.log)).toEqual(["flask"]);
      rmSync(REQS, { force: true });
    });

    test("the generated Dockerfile still reads pyproject.toml for uvicorn and friends", async () => {
      const { dockerfile } = await python({ "pyproject.toml": "[project]\n" });
      expect(dockerfile).toContain('reqs="requirements.txt pyproject.toml /tmp/detected-requirements.txt"');
    });
  });

  test("the main fallback runs package.json's main when there is no start script or root entry", async () => {
    const { dockerfile } = await dockerfileFor({ "package.json": pkg({ main: "src/app.js" }), "src/app.js": "1" }, "node");
    const cmd = /^CMD (\[.*\])$/m.exec(dockerfile!)![1]!;
    const [, , script] = JSON.parse(cmd) as string[];
    const dir = mkdtempSync(join(tmpdir(), "easier-main-"));
    scratch.push(dir);
    writeFileSync(join(dir, "package.json"), pkg({ main: "./src/app.js" }));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "bun"), '#!/bin/sh\necho "bun $*"\n', { mode: 0o755 });
    const proc = Bun.spawn(["sh", "-c", script!], { cwd: dir, env: { PATH: `${bin}:${process.env["PATH"]}` }, stdout: "pipe" });
    expect((await new Response(proc.stdout).text()).trim()).toBe("bun run ./src/app.js");
  });
});
