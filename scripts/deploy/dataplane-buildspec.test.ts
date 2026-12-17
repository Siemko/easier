import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * The container builder's buildspec (AppBuilderProject in easier-dataplane.yaml): the command that generates the
 * Dockerfile is run here, in a scratch folder, with `EASIER_APP_LANG` set or unset, and the Dockerfile it writes is read.
 * Docker isn't needed: the command only writes a file.
 */
const dataPlane = await Bun.file(new URL("../../infra/byoc/cloudformation/easier-dataplane.yaml", import.meta.url)).text();

/** The AppBuilderProject's inline buildspec as CodeBuild receives it (the YAML block, dedented). */
function buildSpecText(): string {
  const start = dataPlane.indexOf("BuildSpec: |\n", dataPlane.indexOf("  AppBuilderProject:\n"));
  expect(start).toBeGreaterThan(-1);
  const end = dataPlane.indexOf("\n  # Static sites with a build script", start);
  return dataPlane.slice(start + "BuildSpec: |\n".length, end).replace(/^ {10}/gm, "");
}

function builderCommands(): string[] {
  const spec = Bun.YAML.parse(buildSpecText()) as { phases: Record<string, { commands: string[] }> };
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
function fakePip(exitCode = 0, aptExitCode = 0): { bin: string; log: string; apt: string } {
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
  // `apt-get` (python:3.12-slim has no git: the install step adds it for git+ requirements) logs its commands.
  const apt = join(root, "apt.log");
  writeFileSync(join(bin, "apt-get"), `#!/bin/sh\necho "apt-get $*" >> ${apt}\nexit ${aptExitCode}\n`, { mode: 0o755 });
  // The step's `rm -rf /var/lib/apt/lists/*` cleans the image's apt cache. On a CI runner that folder exists and isn't the
  // test's to delete (on macOS it doesn't exist): those paths are skipped, everything else goes to the real rm.
  writeFileSync(
    join(bin, "rm"),
    '#!/bin/sh\nfor a in "$@"; do shift; case "$a" in /var/lib/apt/lists/*) ;; *) set -- "$@" "$a";; esac; done\nexec /bin/rm "$@"\n',
    { mode: 0o755 },
  );
  return { bin, log, apt };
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
      expect(dockerfile).toContain('reqs="requirements.txt pyproject.toml .easier-requirements.txt /tmp/detected-requirements.txt"');
      expect(dockerfile).toContain("CMD [\"/opt/easier/runtime-shim\", \"start-python\"]");
    });
  });

  describe("the Python image's dependencies", () => {
    const python = (tree: Record<string, string>, env: Record<string, string> = {}) => dockerfileFor(tree, "python", env);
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

    const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((l) => l !== "" && !l.startsWith("#")) : []);
    const installStep = (dockerfile: string) => runSteps(dockerfile).find((step) => step.includes("-r .easier-requirements.txt"))!;
    /** What the control plane's generated file looks like (store/python-requirements.ts): a comment header and requirement lines. */
    const GENERATED = "# Generated by Easier from pyproject.toml\nflask>=3.0,<4\n./libs/helpers\n";

    test("the generated requirements are installed from the build context's .easier-requirements.txt; nothing is generated by the buildspec", async () => {
      const { dockerfile, dir } = await python({ "pyproject.toml": "[project]\n", "main.py": "1", ".easier-requirements.txt": GENERATED });
      expect(dockerfile).toContain("pip install --no-cache-dir -r .easier-requirements.txt");
      expect(dockerfile).toContain("[ ! -f requirements.txt ] && [ -s .easier-requirements.txt ]");
      // The old helper (and its base64) are gone, and the buildspec writes no file of its own into the build context.
      expect(dockerfile).not.toContain("base64");
      expect(dockerfile).not.toContain("PYDEPS");
      expect(readFileSync(join(dir, ".easier-requirements.txt"), "utf8")).toBe(GENERATED);
      expect(runSteps(dockerfile!).every((step) => !step.includes("\n"))).toBe(true);
    });

    test("the install step installs the file only with no requirements.txt; a failed pip fails the step", async () => {
      const { dockerfile, dir } = await python({ "main.py": "1", ".easier-requirements.txt": GENERATED });
      const step = installStep(dockerfile!);
      const pip = fakePip();
      const ok = await sh(step, dir, pip.bin);
      expect(ok.code).toBe(0);
      // pip names what it installs; the build log doesn't repeat the file (it can hold URLs), only its notes.
      expect(ok.out).not.toContain("flask>=3.0,<4");
      expect(ok.out).not.toContain("# Generated");
      expect(lines(pip.log)).toEqual(["flask>=3.0,<4", "./libs/helpers"]);
      for (const code of [1, 23]) {
        const failing = fakePip(code);
        expect((await sh(step, dir, failing.bin)).code).toBe(code);
      }
      // A requirements.txt wins: the generated file is not installed.
      writeFileSync(join(dir, "requirements.txt"), "x\n");
      const withFile = fakePip();
      expect((await sh(step, dir, withFile.bin)).code).toBe(0);
      expect(existsSync(withFile.log)).toBe(false);
      // No generated file (a pyproject.toml with no dependencies): nothing to install.
      rmSync(join(dir, "requirements.txt"));
      rmSync(join(dir, ".easier-requirements.txt"));
      const none = fakePip();
      expect((await sh(step, dir, none.bin)).code).toBe(0);
      expect(existsSync(none.log)).toBe(false);
    });

    test("the build log gets the file's notes and nothing else of it", async () => {
      const notes = '# easier: skipping "pywin32": platform = "win32" doesn\'t match linux';
      const { dockerfile, dir } = await python({ "main.py": "1", ".easier-requirements.txt": `${GENERATED}flask\n${notes}\n` });
      const out = await sh(installStep(dockerfile!), dir, fakePip().bin);
      expect(out.code).toBe(0);
      expect(out.out.trim()).toBe(notes);
    });

    test("git is installed only for a git+ requirement, before pip, and a failed apt-get fails the step", async () => {
      const gitFile = "# Generated by Easier\nflask\nfoo @ git+https://github.com/o/r.git@v1#egg=foo\n";
      const { dockerfile, dir } = await python({ "main.py": "1", ".easier-requirements.txt": gitFile });
      const step = installStep(dockerfile!);
      expect(step).toContain("apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*");
      const pip = fakePip();
      expect((await sh(step, dir, pip.bin)).code).toBe(0);
      expect(readFileSync(pip.apt, "utf8").trim().split("\n")).toEqual(["apt-get update", "apt-get install -y --no-install-recommends git"]);
      expect(lines(pip.log)).toEqual(["flask", "foo @ git+https://github.com/o/r.git@v1#egg=foo"]);
      // apt-get failing fails the build before pip runs.
      const broken = fakePip(0, 100);
      expect((await sh(step, dir, broken.bin)).code).toBe(100);
      expect(existsSync(broken.log)).toBe(false);
      // No git+ requirement (a git+ only in a note, or in a path or plain name): no apt-get at all.
      for (const body of ["flask\n./libs/helpers\nfoo @ https://example.com/foo.whl\n", '# easier: "x": mentions git+https://example\nflask\n']) {
        writeFileSync(join(dir, ".easier-requirements.txt"), body);
        const plain = fakePip();
        expect((await sh(step, dir, plain.bin)).code).toBe(0);
        expect(existsSync(plain.apt)).toBe(false);
        expect(existsSync(plain.log)).toBe(true);
      }
    });

    test("the framework fallback runs when there is no requirements.txt and no generated file, not when there is one", async () => {
      const tree = { "app.py": "import flask\n", "pyproject.toml": "[tool.ruff]\n" };
      const bare = await python(tree, { EASIER_PY_FRAMEWORKS: "flask" });
      const barePip = fakePip();
      expect((await sh(frameworkStep(bare.dockerfile!), bare.dir, barePip.bin)).code).toBe(0);
      expect(lines(barePip.log)).toEqual(["flask"]);
      const generated = await python({ ...tree, ".easier-requirements.txt": GENERATED }, { EASIER_PY_FRAMEWORKS: "flask" });
      const generatedPip = fakePip();
      expect((await sh(frameworkStep(generated.dockerfile!), generated.dir, generatedPip.bin)).code).toBe(0);
      expect(existsSync(generatedPip.log)).toBe(false);
      // The grep fallback (a control plane that sends no list) behaves the same.
      const old = await python(tree);
      const oldPip = fakePip();
      expect((await sh(frameworkStep(old.dockerfile!), old.dir, oldPip.bin)).code).toBe(0);
      expect(lines(oldPip.log)).toEqual(["flask"]);
    });

    test("the launcher's servers are chosen from the generated requirements too, and the generated file is not left in the image", async () => {
      const { dockerfile } = await python({ "pyproject.toml": "[project]\n" });
      expect(dockerfile).toContain('reqs="requirements.txt pyproject.toml .easier-requirements.txt /tmp/detected-requirements.txt"');
      expect(dockerfile).toContain("rm -f /tmp/detected-requirements.txt .easier-requirements.txt");
    });
  });

  test("the whole buildspec stays well under CodeBuild's 25,600-character limit for an inline buildspec", () => {
    const spec = buildSpecText();
    // The limit counts the buildspec as CodeBuild gets it (the YAML text after CloudFormation). The pyproject translation lives
    // in the control plane (store/python-requirements.ts) so this stays small: it was 21.5k with the embedded helper.
    expect(spec.length).toBeLessThanOrEqual(20_000);
    expect(spec).not.toContain("base64 -d");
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

/**
 * Remote sources (`ADD <url>`) are fetched by the Docker daemon on the builder's own network, outside the FORWARD rules:
 * the buildspec denies them with a BuildKit source policy, checks that Docker enforces it, and explains the refusal.
 * Run with a fake `docker` on PATH (every branch), and once with the real one when it's there.
 */
describe("remote ADD sources", () => {
  const policyStep = () => builderCommands().find((c) => c.includes("policy-probe"))!;
  const buildStep = () => builderCommands().find((c) => c.includes("app-build.status"))!;

  /** Runs `command` in a scratch /tmp (its paths rewritten) with a fake docker; returns its exit code, output and calls. */
  async function withFakeDocker(
    command: string,
    fake: { readonly enforces?: boolean; readonly buildOutput?: string; readonly buildExit?: number },
    tree: Record<string, string> = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), "easier-add-policy-"));
    scratch.push(dir);
    const tmp = join(dir, "tmp");
    const app = join(tmp, "app");
    mkdirSync(app, { recursive: true });
    for (const [path, text] of Object.entries(tree)) writeFileSync(join(app, path), text);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const calls = join(dir, "calls");
    writeFileSync(
      join(bin, "docker"),
      [
        "#!/bin/sh",
        `echo "policy=$EXPERIMENTAL_BUILDKIT_SOURCE_POLICY args=$*" >> '${calls}'`,
        'case "$*" in',
        `  *policy-probe*) [ '${fake.enforces ? 1 : 0}' = 1 ] && echo 'ERROR: source "http://127.0.0.1:9/" denied by policy: source denied by policy'; exit 1 ;;`,
        `  *) printf '%s\\n' '${fake.buildOutput ?? "#1 done"}'; exit ${fake.buildExit ?? 0} ;;`,
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const script = command.replaceAll("/tmp/", `${tmp}/`);
    const proc = Bun.spawn(["sh", "-c", script], {
      cwd: app,
      env: { PATH: `${bin}:${process.env["PATH"]}`, RELEASE_ID: "rel_1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
    const code = await proc.exited;
    return { code, out, calls: existsSync(calls) ? readFileSync(calls, "utf8") : "", tmp };
  }

  test("the policy denies http, https and git sources, and an enforcing Docker lets every build through", async () => {
    const own = await withFakeDocker(policyStep(), { enforces: true }, { Dockerfile: "FROM scratch\n" });
    expect(own.code).toBe(0);
    expect(own.out).toContain("Remote ADD sources are denied for this build");
    const policy = JSON.parse(readFileSync(join(own.tmp, "source-policy.json"), "utf8")) as {
      rules: Array<{ action: string; selector: { identifier: string; matchType: string } }>;
    };
    expect(policy.rules.map((r) => [r.action, r.selector.identifier, r.selector.matchType])).toEqual([
      ["DENY", "http://*", "WILDCARD"],
      ["DENY", "https://*", "WILDCARD"],
      ["DENY", "git://*", "WILDCARD"],
    ]);
    // The probe runs under the policy, and needs no image (FROM scratch) and no network (it must be refused first).
    expect(own.calls).toContain(`policy=${own.tmp}/source-policy.json args=build -q ${own.tmp}/policy-probe`);
    expect(readFileSync(join(own.tmp, "policy-probe", "Dockerfile"), "utf8")).toBe("FROM scratch\nADD http://127.0.0.1:9/ /probe\n");
  });

  test("a Docker that doesn't enforce it: an app's own Dockerfile isn't built; a generated one is, with a warning", async () => {
    const own = await withFakeDocker(policyStep(), { enforces: false }, { Dockerfile: "FROM scratch\n" });
    expect(own.code).toBe(1);
    expect(own.out).toContain("This app's own Dockerfile can't be built here right now");
    const generated = await withFakeDocker(policyStep(), { enforces: false });
    expect(generated.code).toBe(0);
    expect(generated.out).toContain("WARNING: this Docker doesn't enforce BuildKit source policies");
  });

  test("the app's build runs under the policy; a refusal says why, other failures just fail", async () => {
    const ok = await withFakeDocker(buildStep(), { buildOutput: "#1 [internal] load build definition", buildExit: 0 });
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("#1 [internal] load build definition");
    expect(ok.calls).toContain(`policy=${ok.tmp}/source-policy.json args=build -t easier-local/app:rel_1 ${ok.tmp}/app`);

    const denied = await withFakeDocker(buildStep(), {
      buildOutput: 'ERROR: failed to solve: source "https://example.com/x" denied by policy',
      buildExit: 1,
    });
    expect(denied.code).toBe(1);
    expect(denied.out).toContain("download it in a RUN step instead");

    const broken = await withFakeDocker(buildStep(), { buildOutput: "ERROR: npm install failed", buildExit: 1 });
    expect(broken.code).toBe(1);
    expect(broken.out).not.toContain("download it in a RUN step");
  });

  // The policy file as written, against the real BuildKit: no image pulls (FROM scratch), refused before any fetch.
  const realDocker = Bun.spawnSync(["docker", "buildx", "version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  test.skipIf(!realDocker)("real BuildKit refuses ADD of a URL under the policy, even through an ARG", async () => {
    const { tmp } = await withFakeDocker(policyStep(), { enforces: true });
    for (const dockerfile of [
      "FROM scratch\nADD http://127.0.0.1:9/ /x\n",
      "FROM scratch\nARG U=http://127.0.0.1:9/\nADD $U /x\n",
      "FROM scratch\nADD https://github.com/moby/moby.git#v20.10.0:hack /src\n",
    ]) {
      const ctx = mkdtempSync(join(tmp, "ctx-"));
      writeFileSync(join(ctx, "Dockerfile"), dockerfile);
      const proc = Bun.spawn(["docker", "build", "-q", ctx], {
        env: { ...process.env, EXPERIMENTAL_BUILDKIT_SOURCE_POLICY: join(tmp, "source-policy.json") },
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
      expect({ code: await proc.exited, denied: out.includes("denied by policy") }).toEqual({ code: 1, denied: true });
    }
  }, 120_000);
});
