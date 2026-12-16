import { describe, expect, test } from "bun:test";
import type { DeployFiles } from "../files.ts";
import { releaseNeedsWebSockets } from "./releases.ts";
import { isDynamicRelease, isStaticServerScript, serverImageLang, staticReleaseWarning, startScriptFile } from "./server-release.ts";

const enc = new TextEncoder();
const files = (input: Record<string, string>): DeployFiles =>
  Object.fromEntries(Object.entries(input).map(([path, text]) => [path, enc.encode(text)]));
const pkg = (value: Record<string, unknown>): string => JSON.stringify(value);

describe("isDynamicRelease: Node", () => {
  test("a Hono app in src/ with start and main is a server, built as Node", () => {
    const release = files({
      "package.json": pkg({
        main: "src/index.js",
        scripts: { start: "node src/index.js" },
        dependencies: { hono: "^4", "@hono/node-server": "^1" },
      }),
      "src/index.js": "import { Hono } from 'hono'",
    });
    expect(isDynamicRelease(release)).toBe(true);
    expect(serverImageLang(release)).toBe("node");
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

  test("a plain node:http server in src/ (no framework) is a server when its start script runs the file", () => {
    const release = files({
      "package.json": pkg({ name: "plain", scripts: { start: "node src/server.js" } }),
      "src/server.js": "require('node:http').createServer(() => {}).listen(process.env.PORT)",
    });
    expect(isDynamicRelease(release)).toBe(true);
    expect(serverImageLang(release)).toBe("node");
    // The file has to be in the release, and the script has to run it.
    expect(isDynamicRelease(files({ "package.json": pkg({ scripts: { start: "node src/server.js" } }), "index.html": "x" }))).toBe(false);
    expect(isDynamicRelease(files({ "package.json": pkg({ scripts: { start: "npm run dev" } }), "src/server.js": "1" }))).toBe(false);
  });

  test("start scripts with env assignments, flags and bun/tsx/ts-node runners are read", () => {
    const f = files({ "src/server.ts": "1", "a.mjs": "1" });
    expect(startScriptFile("NODE_ENV=production node src/server.ts", f)).toBe("src/server.ts");
    expect(startScriptFile("cross-env PORT=1 node --enable-source-maps ./a.mjs", f)).toBe("a.mjs");
    expect(startScriptFile("node --require ./a.mjs src/server.ts", f)).toBe("src/server.ts");
    expect(startScriptFile("bun run src/server.ts", f)).toBe("src/server.ts");
    expect(startScriptFile("bun src/server.ts", f)).toBe("src/server.ts");
    expect(startScriptFile("tsx src/server.ts", f)).toBe("src/server.ts");
    expect(startScriptFile("ts-node src/server.ts", f)).toBe("src/server.ts");
    expect(startScriptFile("node src/missing.js", f)).toBeNull();
    expect(startScriptFile("npm run dev", f)).toBeNull();
    expect(startScriptFile("tsx watch src/server.ts", f)).toBeNull();
    // Deno isn't in the Node image, so the builder couldn't start it.
    expect(startScriptFile("deno run --allow-net src/server.ts", f)).toBeNull();
  });

  test("a tsx start script with tsx in devDependencies is a server", () => {
    const release = files({
      "package.json": pkg({ scripts: { start: "tsx src/server.ts" }, devDependencies: { tsx: "^4" } }),
      "src/server.ts": "Bun.serve({})",
    });
    expect(isDynamicRelease(release)).toBe(true);
    expect(serverImageLang(release)).toBe("node");
  });

  test("ws alone is a client library, not a server dependency; socket.io is", () => {
    expect(isDynamicRelease(files({ "package.json": pkg({ scripts: { start: "npm run dev" }, dependencies: { ws: "8" } }), "x.js": "1" }))).toBe(false);
    expect(isDynamicRelease(files({ "package.json": pkg({ scripts: { start: "npm run dev" }, dependencies: { "socket.io": "4" } }), "x.js": "1" }))).toBe(true);
  });

  test("Next.js in server mode (next in dependencies, a start script) is a server built as Next, with or without next.config", () => {
    const withConfig = files({
      "package.json": pkg({ scripts: { build: "next build", start: "next start" }, dependencies: { next: "15", react: "19" } }),
      "next.config.js": "module.exports = {}",
      "app/page.tsx": "export default () => null",
    });
    expect(isDynamicRelease(withConfig)).toBe(true);
    expect(serverImageLang(withConfig)).toBe("next");
    const noConfig = files({
      "package.json": pkg({ scripts: { build: "next build", start: "next start" }, dependencies: { next: "15" } }),
      "app/page.tsx": "export default () => null",
    });
    expect(isDynamicRelease(noConfig)).toBe(true);
    expect(serverImageLang(noConfig)).toBe("next");
  });

  test('Next.js with output: "export" stays a static build, whichever way the config spells it', () => {
    for (const [name, config] of [
      ["next.config.js", "module.exports = { output: 'export' }"],
      ["next.config.mjs", 'export default { output: "export", images: { unoptimized: true } }'],
      ["next.config.ts", "const config: NextConfig = {\n  output: `export`,\n};\nexport default config;"],
    ] as const) {
      const release = files({
        "package.json": pkg({ scripts: { build: "next build", start: "next start" }, dependencies: { next: "15" } }),
        [name]: config,
        "app/page.tsx": "export default () => null",
      });
      expect(isDynamicRelease(release)).toBe(false);
      expect(serverImageLang(release)).toBeNull();
    }
    // Another output mode is still a server.
    const standalone = files({
      "package.json": pkg({ scripts: { build: "next build", start: "next start" }, dependencies: { next: "15" } }),
      "next.config.js": "module.exports = { output: 'standalone' }",
    });
    expect(isDynamicRelease(standalone)).toBe(true);
  });

  test("Next.js listed only in devDependencies, or with no start script, is not a Next server", () => {
    expect(
      isDynamicRelease(files({ "package.json": pkg({ scripts: { build: "next build", start: "next start" }, devDependencies: { next: "15" } }) })),
    ).toBe(false);
    expect(isDynamicRelease(files({ "package.json": pkg({ scripts: { build: "next build" }, dependencies: { next: "15" } }) }))).toBe(false);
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

  test("Vite + Express (a build script, express in dependencies, the server outside the root) stays a static build", () => {
    for (const start of ["node server/index.js", "vite preview"]) {
      const release = files({
        "package.json": pkg({ scripts: { build: "vite build", start }, dependencies: { express: "^4" }, devDependencies: { vite: "^6" } }),
        "index.html": "<div id=app></div>",
        "server/index.js": "require('express')()",
      });
      expect(isDynamicRelease(release)).toBe(false);
    }
  });

  test("a TypeScript project built with tsc (build script, start runs dist/) is not a server release", () => {
    const release = files({
      "package.json": pkg({
        main: "dist/index.js",
        scripts: { build: "tsc", start: "node dist/index.js" },
        dependencies: { express: "^4" },
        devDependencies: { typescript: "^5" },
      }),
      "dist/index.js": "1",
      "src/index.ts": "1",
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

  test("static file servers as the start script are never a server, even beside a server dependency", () => {
    for (const start of [
      "serve",
      "serve -s .",
      "npx serve .",
      "npx -y serve -l 3000",
      "http-server -p 8080",
      "npx http-server .",
      "live-server --port=3000",
      "vite preview",
      "vite",
      "astro preview",
      "next export",
      "node_modules/.bin/serve .",
      "python3 -m http.server 8080",
    ]) {
      expect(isStaticServerScript(start)).toBe(true);
      const release = files({
        "package.json": pkg({ scripts: { start }, dependencies: { express: "^4" } }),
        "index.html": "x",
        "public/app.js": "1",
      });
      expect(isDynamicRelease(release)).toBe(false);
      expect(staticReleaseWarning(release)).toBeNull();
    }
    // A script that merely names a file starting with the same letters is not one.
    expect(isStaticServerScript("node serve.js")).toBe(false);
    expect(isStaticServerScript("node src/server.js")).toBe(false);
    expect(isStaticServerScript("vite-node server.ts")).toBe(false);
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
    expect(serverImageLang(files({ "server.ts": "Bun.serve({})" }))).toBe("node");
  });
});

describe("isDynamicRelease: Python", () => {
  test("a Streamlit project whose only Python file is streamlit_app.py is a server (Python image, WebSockets)", () => {
    const release = files({ "streamlit_app.py": "import streamlit as st\nst.title('hi')\n" });
    expect(isDynamicRelease(release)).toBe(true);
    expect(releaseNeedsWebSockets(release)).toBe(true);
    expect(serverImageLang(release)).toBe("python");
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

  test("Flask in api.py or wsgi.py, and Litestar in asgi.py, are servers", () => {
    expect(isDynamicRelease(files({ "api.py": "from flask import Flask\napp = Flask(__name__)\n" }))).toBe(true);
    expect(isDynamicRelease(files({ "wsgi.py": "import flask\n" }))).toBe(true);
    expect(isDynamicRelease(files({ "asgi.py": "from litestar import Litestar\n" }))).toBe(true);
  });

  test("without a dependency file, only a conventionally named file counts; with one, any top-level file does", () => {
    const bot = "from flask import Flask\napp = Flask(__name__)\n";
    expect(isDynamicRelease(files({ "mybot.py": bot }))).toBe(false);
    expect(isDynamicRelease(files({ "mybot.py": bot, "requirements.txt": "flask\n" }))).toBe(true);
    expect(isDynamicRelease(files({ "mybot.py": bot, "pyproject.toml": '[project]\ndependencies = ["flask"]\n' }))).toBe(true);
    expect(serverImageLang(files({ "mybot.py": bot, "requirements.txt": "flask\n" }))).toBe("python");
  });

  test("main.py with a Tailwind package.json (no start script, no server dependency) is built as Python", () => {
    const release = files({
      "main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
      "package.json": pkg({ scripts: { css: "tailwindcss -i in.css -o out.css" }, devDependencies: { tailwindcss: "^3" } }),
    });
    expect(isDynamicRelease(release)).toBe(true);
    expect(serverImageLang(release)).toBe("python");
  });

  test("a static site with a root index.html and a Python dev script stays static", () => {
    const release = files({
      "index.html": "<p>hi</p>",
      "api.py": "from flask import Flask\napp = Flask(__name__)\n",
      "package.json": pkg({ scripts: { dev: "python api.py" } }),
    });
    expect(isDynamicRelease(release)).toBe(false);
    expect(staticReleaseWarning(release)).toBeNull();
    // ...unless it says what it installs.
    expect(isDynamicRelease({ ...release, ...files({ "requirements.txt": "flask\n" }) })).toBe(true);
  });

  test("a static site with a stray .py file that imports nothing web stays static", () => {
    const release = files({ "index.html": "<p>hi</p>", "build_data.py": "import json, csv\nprint('x')\n" });
    expect(isDynamicRelease(release)).toBe(false);
  });

  test("a framework named only in a comment, string, look-alike module, test or subfolder doesn't count", () => {
    expect(isDynamicRelease(files({ "index.html": "x", "notes.py": "# import flask\nx = 'import fastapi'\n" }))).toBe(false);
    expect(isDynamicRelease(files({ "main.py": "import flask_cors\nimport streamlit_aggrid\n" }))).toBe(false);
    expect(isDynamicRelease(files({ "index.html": "x", "test_app.py": "import flask\n" }))).toBe(false);
    expect(isDynamicRelease(files({ "index.html": "x", "scripts/serve.py": "import flask\n" }))).toBe(false);
  });

  test("root app.py is still a server, and a Python app beside a Node entry follows its dependency file", () => {
    expect(isDynamicRelease(files({ "app.py": "print(1)\n" }))).toBe(true);
    expect(serverImageLang(files({ "app.py": "print(1)\n" }))).toBe("python");
    expect(serverImageLang(files({ "server.js": "1", "requirements.txt": "flask\n", "app.py": "from flask import Flask\n" }))).toBe("python");
    // A Dockerfile is the author's; go.mod is a Go build.
    expect(serverImageLang(files({ Dockerfile: "FROM x", "server.ts": "1" }))).toBeNull();
    expect(serverImageLang(files({ "go.mod": "module x", "server.js": "1" }))).toBe("go");
    expect(serverImageLang(files({ "index.html": "x" }))).toBeNull();
  });
});

describe("staticReleaseWarning", () => {
  test("a start script that isn't `node <file>` and no server dependency is explained, conditionally and actionably", () => {
    const warning = staticReleaseWarning(
      files({ "package.json": pkg({ scripts: { start: "npm run dev" }, dependencies: {} }), "index.html": "x" }),
    );
    expect(warning).toContain("static files");
    expect(warning).toContain('"npm run dev"');
    expect(warning).toContain("If this is meant to run as a server");
    expect(warning).toContain("node <your server file>");
    expect(warning).toContain("If it is a static site, ignore this");
    // The supported frameworks are listed in full.
    expect(warning).toContain("express, hono, @hono/node-server, fastify, koa, @nestjs/core, h3, polka, restify, socket.io, elysia");
    expect(warning).not.toContain("…");
  });

  test("an entry-named .py file that imports no web framework is explained, with every framework listed", () => {
    const warning = staticReleaseWarning(files({ "README.md": "x", "main.py": "print(1)\n" }));
    expect(warning).toContain("main.py");
    expect(warning).toContain("flask, fastapi, starlette, quart, litestar, django, bottle, streamlit, gradio, dash");
    expect(warning).not.toContain("…");
  });

  test("a dependency file that names a framework with no importing file is explained", () => {
    const warning = staticReleaseWarning(files({ "requirements.txt": "flask==3.0\n", "factory.py": "def create(): ...\n" }));
    expect(warning).toContain("dependency file names a web framework");
    expect(staticReleaseWarning(files({ "requirements.txt": "requests\n", "tool.py": "1\n" }))).toBeNull();
  });

  test("non-entry .py files (conf.py, build scripts) get no warning", () => {
    expect(staticReleaseWarning(files({ "index.html": "x", "conf.py": "project = 'docs'\n" }))).toBeNull();
    expect(staticReleaseWarning(files({ "index.html": "x", "build_data.py": "print(1)\n" }))).toBeNull();
    expect(staticReleaseWarning(files({ "docs.md": "x", "conf.py": "project = 'docs'\n", "make_site.py": "1\n" }))).toBeNull();
  });

  test("a plain static site, a build project, and a static file server's start script get none", () => {
    expect(staticReleaseWarning(files({ "index.html": "x" }))).toBeNull();
    expect(staticReleaseWarning(files({ "index.html": "x", "package.json": pkg({ name: "site" }) }))).toBeNull();
    expect(
      staticReleaseWarning(files({ "index.html": "x", "package.json": pkg({ scripts: { start: "vite", build: "vite build" } }) })),
    ).toBeNull();
    for (const start of ["serve", "npx serve", "http-server .", "live-server", "vite preview", "astro preview", "next export"]) {
      expect(staticReleaseWarning(files({ "index.html": "x", "package.json": pkg({ scripts: { start } }) }))).toBeNull();
    }
  });
});
