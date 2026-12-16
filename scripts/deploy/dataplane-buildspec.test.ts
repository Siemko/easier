import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
async function dockerfileFor(tree: Record<string, string>, lang?: string): Promise<{ dockerfile: string | null; output: string }> {
  const dir = mkdtempSync(join(tmpdir(), "easier-dataplane-buildspec-"));
  scratch.push(dir);
  for (const [path, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const env: Record<string, string> = { PATH: process.env["PATH"] ?? "" };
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
  return { dockerfile, output: out + err };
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
      expect(await decide({ scripts: { start: "node src/server.js" }, devDependencies: { tsx: "^4" } })).toBe(false);
      expect(await decide({ scripts: { start: "tsx src/server.ts" }, dependencies: { tsx: "^4" } })).toBe(false);
      expect(await decide({ scripts: { start: "node src/server.js" } })).toBe(false);
      expect(await decide({})).toBe(false);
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
