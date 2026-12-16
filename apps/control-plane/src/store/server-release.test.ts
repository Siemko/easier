import { describe, expect, test } from "bun:test";
import type { DeployFiles } from "../files.ts";
import { releaseNeedsWebSockets } from "./releases.ts";
import { isDynamicRelease, staticReleaseWarning } from "./server-release.ts";

const enc = new TextEncoder();
const files = (input: Record<string, string>): DeployFiles =>
  Object.fromEntries(Object.entries(input).map(([path, text]) => [path, enc.encode(text)]));
const pkg = (value: Record<string, unknown>): string => JSON.stringify(value);

describe("isDynamicRelease: Node", () => {
  test("a Hono app in src/ with start and main is a server", () => {
    const release = files({
      "package.json": pkg({
        main: "src/index.js",
        scripts: { start: "node src/index.js" },
        dependencies: { hono: "^4", "@hono/node-server": "^1" },
      }),
      "src/index.js": "import { Hono } from 'hono'",
    });
    expect(isDynamicRelease(release)).toBe(true);
  });

  test("an Express app with only a main (no start script) is a server", () => {
    const release = files({
      "package.json": pkg({ main: "./src/app.js", dependencies: { express: "^4" } }),
      "src/app.js": "require('express')().listen(process.env.PORT)",
    });
    expect(isDynamicRelease(release)).toBe(true);
  });

  test("a main that names a file the release doesn't have is not enough", () => {
    expect(isDynamicRelease(files({ "package.json": pkg({ main: "dist/index.js", dependencies: { express: "^4" } }) }))).toBe(false);
  });

  test("Next.js (build and start scripts) is a server", () => {
    const release = files({
      "package.json": pkg({ scripts: { build: "next build", start: "next start" }, dependencies: { next: "15", react: "19" } }),
      "next.config.js": "module.exports = {}",
      "app/page.tsx": "export default () => null",
    });
    expect(isDynamicRelease(release)).toBe(true);
  });

  test("a Vite project with a build script and express only in devDependencies stays static", () => {
    const release = files({
      "package.json": pkg({
        scripts: { dev: "vite", build: "vite build", start: "vite preview" },
        main: "src/main.js",
        devDependencies: { vite: "^6", express: "^4" },
      }),
      "index.html": "<div id=app></div>",
      "src/main.js": "console.log(1)",
    });
    expect(isDynamicRelease(release)).toBe(false);
  });

  test("Create React App stays static", () => {
    const release = files({
      "package.json": pkg({
        scripts: { start: "react-scripts start", build: "react-scripts build" },
        dependencies: { react: "18", "react-dom": "18", "react-scripts": "5" },
      }),
      "public/index.html": "<div id=root></div>",
      "src/index.js": "import React from 'react'",
    });
    expect(isDynamicRelease(release)).toBe(false);
  });

  test("a static site with a package.json and no server dependency stays static", () => {
    const release = files({
      "package.json": pkg({ name: "site", main: "script.js", scripts: { start: "serve ." }, dependencies: { lodash: "4" } }),
      "index.html": "<script src=script.js></script>",
      "script.js": "1",
    });
    expect(isDynamicRelease(release)).toBe(false);
  });

  test("a server dependency without a start script or main file is not a server", () => {
    expect(isDynamicRelease(files({ "package.json": pkg({ dependencies: { express: "^4" } }), "index.html": "x" }))).toBe(false);
  });

  test("a malformed package.json is ignored", () => {
    expect(isDynamicRelease(files({ "package.json": "{nope", "index.html": "x" }))).toBe(false);
  });

  test("root entry files still work", () => {
    expect(isDynamicRelease(files({ "server.ts": "Bun.serve({})" }))).toBe(true);
    expect(isDynamicRelease(files({ "index.html": "x", "index.js": "1" }))).toBe(false);
  });
});

describe("isDynamicRelease: Python", () => {
  test("a Streamlit project whose only Python file is streamlit_app.py is a server", () => {
    const release = files({ "streamlit_app.py": "import streamlit as st\nst.title('hi')\n" });
    expect(isDynamicRelease(release)).toBe(true);
    expect(releaseNeedsWebSockets(release)).toBe(true);
  });

  test("Home.py with Streamlit is a server needing WebSockets", () => {
    const release = files({ "Home.py": "import streamlit as st\n", "pages/1_x.py": "import streamlit as st\n" });
    expect(isDynamicRelease(release)).toBe(true);
    expect(releaseNeedsWebSockets(release)).toBe(true);
  });

  test("FastAPI in main.py is a server, without WebSockets", () => {
    const release = files({ "main.py": "from fastapi import FastAPI\napp = FastAPI()\n" });
    expect(isDynamicRelease(release)).toBe(true);
    expect(releaseNeedsWebSockets(release)).toBe(false);
  });

  test("Flask in api.py or wsgi.py is a server", () => {
    expect(isDynamicRelease(files({ "api.py": "from flask import Flask\napp = Flask(__name__)\n" }))).toBe(true);
    expect(isDynamicRelease(files({ "wsgi.py": "import flask\n" }))).toBe(true);
  });

  test("a static site with a stray .py file that imports nothing web stays static", () => {
    const release = files({ "index.html": "<p>hi</p>", "build_data.py": "import json, csv\nprint('x')\n" });
    expect(isDynamicRelease(release)).toBe(false);
  });

  test("a framework named only in a comment, string, look-alike module, test or subfolder doesn't count", () => {
    expect(isDynamicRelease(files({ "index.html": "x", "notes.py": "# import flask\nx = 'import fastapi'\n" }))).toBe(false);
    expect(isDynamicRelease(files({ "index.html": "x", "a.py": "import flask_cors\nimport streamlit_aggrid\n" }))).toBe(false);
    expect(isDynamicRelease(files({ "index.html": "x", "test_app.py": "import flask\n" }))).toBe(false);
    expect(isDynamicRelease(files({ "index.html": "x", "scripts/serve.py": "import flask\n" }))).toBe(false);
  });
});

describe("staticReleaseWarning", () => {
  test("a start script without a server dependency is explained", () => {
    const warning = staticReleaseWarning(
      files({ "package.json": pkg({ scripts: { start: "node serve.js" }, dependencies: {} }), "serve.js": "1" }),
    );
    expect(warning).toContain("static files");
    expect(warning).toContain('"start" script');
    expect(warning).toContain("dependencies");
  });

  test("Python files that import no web framework are explained", () => {
    const warning = staticReleaseWarning(files({ "index.html": "x", "tool.py": "print(1)\n" }));
    expect(warning).toContain("tool.py");
  });

  test("a plain static site, and a build project with a start script, get none", () => {
    expect(staticReleaseWarning(files({ "index.html": "x" }))).toBeNull();
    expect(staticReleaseWarning(files({ "index.html": "x", "package.json": pkg({ name: "site" }) }))).toBeNull();
    expect(
      staticReleaseWarning(files({ "index.html": "x", "package.json": pkg({ scripts: { start: "vite", build: "vite build" } }) })),
    ).toBeNull();
  });
});
