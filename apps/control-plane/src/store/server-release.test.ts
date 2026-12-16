import { describe, expect, test } from "bun:test";
import type { DeployFiles } from "../files.ts";
import { releaseNeedsWebSockets } from "./releases.ts";
import {
  isDynamicRelease,
  isStaticServerScript,
  pythonFrameworks,
  serverImageLang,
  staticReleaseWarning,
  startScriptFile,
} from "./server-release.ts";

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
    // `watch` and `dev` are subcommands of tsx and ts-node: the file after them is what runs.
    expect(startScriptFile("tsx watch src/server.ts", f)).toBe("src/server.ts");
    expect(startScriptFile("tsx watch --clear-screen=false ./src/server.ts", f)).toBe("src/server.ts");
    expect(startScriptFile("tsx --tsconfig tsconfig.json watch src/server.ts", f)).toBe("src/server.ts");
    expect(startScriptFile("bun --watch src/server.ts", f)).toBe("src/server.ts");
    expect(startScriptFile("node --watch a.mjs", f)).toBe("a.mjs");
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

  test("only a script file counts as the file a start script runs: `bun index.html` (Bun's static dev server) stays static", () => {
    const f = files({ "index.html": "x", "page.htm": "x", "src/server.ts": "1", Makefile: "x" });
    expect(startScriptFile("bun index.html", f)).toBeNull();
    expect(startScriptFile("bun run index.html", f)).toBeNull();
    expect(startScriptFile("bun --hot index.html", f)).toBeNull();
    expect(startScriptFile("node Makefile", f)).toBeNull();
    for (const ext of ["js", "mjs", "cjs", "ts", "mts", "cts", "jsx", "tsx"]) {
      expect(startScriptFile(`bun src/app.${ext}`, files({ [`src/app.${ext}`]: "1" }))).toBe(`src/app.${ext}`);
    }
    const release = files({ "index.html": "x", "package.json": pkg({ scripts: { start: "bun index.html" } }) });
    expect(isDynamicRelease(release)).toBe(false);
    expect(isStaticServerScript("bun index.html")).toBe(true);
    // Not even beside a server dependency, and no warning.
    const withExpress = files({ "index.html": "x", "package.json": pkg({ scripts: { start: "bun index.html" }, dependencies: { express: "4" } }) });
    expect(isDynamicRelease(withExpress)).toBe(false);
    expect(staticReleaseWarning(release)).toBeNull();
    expect(staticReleaseWarning(withExpress)).toBeNull();
  });

  test("a start script that only runs another script is read through that script, one level deep", () => {
    const f = { "src/server.ts": "1", "index.html": "x" };
    const release = (scripts: Record<string, string>) => files({ ...f, "package.json": pkg({ scripts }) });
    expect(isDynamicRelease(release({ start: "npm run dev", dev: "tsx watch src/server.ts" }))).toBe(true);
    expect(isDynamicRelease(release({ start: "bun run serve", serve: "bun src/server.ts" }))).toBe(true);
    expect(isDynamicRelease(release({ start: "npm run-script dev -- --port 3000", dev: "node src/server.ts" }))).toBe(true);
    // Through a static dev server it is a static site, and says nothing.
    for (const dev of ["vite", "serve .", "vite --host", "bun index.html"]) {
      const r = release({ start: "npm run dev", dev });
      expect(isDynamicRelease(r)).toBe(false);
      expect(staticReleaseWarning(r)).toBeNull();
    }
    // Two levels deep isn't followed, and a missing script is just the start script as written.
    expect(isDynamicRelease(release({ start: "npm run a", a: "npm run b", b: "node src/server.ts" }))).toBe(false);
    expect(isDynamicRelease(release({ start: "npm run dev" }))).toBe(false);
    expect(isDynamicRelease(release({ start: "npm run start" }))).toBe(false);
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
    // Quoted keys and an assignment are the same setting.
    for (const [name, config] of [
      ["next.config.js", 'module.exports = { "output": "export" }'],
      ["next.config.mjs", "export default { 'output': 'export' }"],
      ["next.config.js", 'const c = {};\nc.output = "export";\nmodule.exports = c;'],
      ["next.config.mjs", 'export default {\n  // a comment\n  output: "export", // static\n  basePath: "/docs//x",\n}'],
    ] as const) {
      const release = files({
        "package.json": pkg({ scripts: { build: "next build", start: "next start" }, dependencies: { next: "15" } }),
        [name]: config,
      });
      expect(isDynamicRelease(release)).toBe(false);
    }
    // Another output mode is still a server.
    const standalone = files({
      "package.json": pkg({ scripts: { build: "next build", start: "next start" }, dependencies: { next: "15" } }),
      "next.config.js": "module.exports = { output: 'standalone' }",
    });
    expect(isDynamicRelease(standalone)).toBe(true);
  });

  test('commented-out `output: "export"` doesn\'t make a Next app static, and a conditional output is a server', () => {
    const nextApp = (config: string) =>
      files({
        "package.json": pkg({ scripts: { build: "next build", start: "next start" }, dependencies: { next: "15" } }),
        "next.config.mjs": config,
      });
    for (const config of [
      'export default {\n  // output: "export",\n}',
      "export default {\n  /* output: 'export', */\n}",
      'export default {\n  /*\n   output: "export"\n  */\n  reactStrictMode: true,\n}',
      '// output: "export"\nexport default {}',
      'export default { reactStrictMode: true } // output: "export"',
    ]) {
      expect(isDynamicRelease(nextApp(config))).toBe(true);
      expect(serverImageLang(nextApp(config))).toBe("next");
    }
    // A conditional or computed `output` is treated as a server (documented): the condition may well be false at build time.
    for (const config of [
      'export default { output: process.env.EXPORT ? "export" : undefined }',
      'const mode = "export";\nexport default { output: mode }',
    ]) {
      expect(isDynamicRelease(nextApp(config))).toBe(true);
    }
    // A comment marker inside a string is not a comment.
    expect(isDynamicRelease(nextApp('export default { env: { A: "http://x//y" }, output: "export" }'))).toBe(false);
  });

  test('`output: "export"` inside a string or template literal is data, not the config', () => {
    const nextApp = (config: string) =>
      files({
        "package.json": pkg({ scripts: { build: "next build", start: "next start" }, dependencies: { next: "15" } }),
        "next.config.mjs": config,
      });
    for (const config of [
      'export default { description: \'set output: "export" for a static site\' }',
      'export default { description: "output: \'export\'" }',
      'const doc = `\n  output: "export"\n`;\nexport default {}',
      'export default { note: "a // b", other: "output = \\"export\\"" }',
      'const sample = "{ output: \\"export\\" }";\nexport default { reactStrictMode: true }',
    ]) {
      expect(isDynamicRelease(nextApp(config))).toBe(true);
      expect(serverImageLang(nextApp(config))).toBe("next");
    }
    // The real setting after such strings still counts.
    expect(isDynamicRelease(nextApp('const doc = "output: \'standalone\'";\nexport default { output: "export" }'))).toBe(false);
    expect(isDynamicRelease(nextApp("export default { output: `export` }"))).toBe(false);
  });

  test("a `//` or `/*` inside a regex literal doesn't start a comment; a division doesn't start a regex", () => {
    const nextApp = (config: string) =>
      files({
        "package.json": pkg({ scripts: { build: "next build", start: "next start" }, dependencies: { next: "15" } }),
        "next.config.mjs": config,
      });
    for (const config of [
      'export default { re: /[//]/, output: "export" }',
      'export default { re: /[/*]/g, output: "export" }',
      'const re = /https?:[/][/]/i; export default { output: "export" }',
      'export default { test: /^\\/\\/x/, output: "export" }',
      'export default { half: 4 / 2, output: "export" } // trailing',
      'const w = 10; const h = w / 2; // a // b\nexport default { output: "export" }',
      'const a = (1 + 2) / 3, b = a / 4; export default { output: "export" }',
    ]) {
      expect(isDynamicRelease(nextApp(config))).toBe(false);
    }
    // A comment after a division, and a regex after `return`.
    expect(isDynamicRelease(nextApp('const q = 8 / 2; // output: "export"\nexport default {}'))).toBe(true);
    // Sol's round-3 regex fixtures: a regex right after `if (…)` (a scanner takes the `/` for a division), a template
    // literal nested in a template's `${…}` whose braces and quotes confuse a scanner.
    expect(isDynamicRelease(nextApp('if (process.env.X) /output: "export"/.test(y);\nexport default {}'))).toBe(true);
    expect(isDynamicRelease(nextApp('if (a) /[//]/.test(s);\nexport default { output: "export" }'))).toBe(false);
    expect(isDynamicRelease(nextApp('const t = `a ${`b ${"}"} /* ${1}`} c // d`;\nexport default { output: "export" }'))).toBe(false);
    expect(isDynamicRelease(nextApp('const t = `x ${`y`} // output: "export"`;\nexport default {}'))).toBe(true);
  });

  test("`npx serve@latest out` (a version-pinned static server) is never a server signal", () => {
    const release = (start: string) =>
      files({ "package.json": pkg({ scripts: { start }, dependencies: { express: "4" } }), "x.js": "1" });
    for (const start of ["npx serve@latest out", "npx serve@14 out", "npx http-server@14.1.1 out", "serve@latest out", "npx -y serve@^14 -s dist"]) {
      expect([start, isDynamicRelease(release(start))]).toEqual([start, false]);
      expect(staticReleaseWarning(release(start))).toBeNull();
    }
    expect(isDynamicRelease(release("node server.js"))).toBe(true);
  });

  test("the last command of an `a && b` chain decides: a build step then a static server is static, a migration then a server is a server", () => {
    const withStart = (start: string, extra: Record<string, string> = {}) =>
      files({ "package.json": pkg({ scripts: { start } }), "src/index.js": "1", ...extra });
    expect(isDynamicRelease(withStart("npm run build:css && serve out"))).toBe(false);
    expect(isDynamicRelease(withStart("echo hi; npx serve@latest out"))).toBe(false);
    expect(staticReleaseWarning(withStart("npm run build:css && serve out"))).toBeNull();
    expect(isDynamicRelease(withStart("prisma migrate deploy && node src/index.js"))).toBe(true);
    expect(isDynamicRelease(withStart("node scripts/prepare.js && serve public"))).toBe(false);
    // Behind one `npm run`, the chain of the script it runs counts too.
    const indirect = files({ "package.json": pkg({ scripts: { start: "npm run go", go: "npm run css && vite preview" } }), "src/index.js": "1" });
    expect(isDynamicRelease(indirect)).toBe(false);
    // Next.js: `next build && next start` is still the server, `next build && serve out` the static export.
    const next = (start: string) => files({ "package.json": pkg({ scripts: { build: "next build", start }, dependencies: { next: "15" } }) });
    expect(isDynamicRelease(next("next build && next start"))).toBe(true);
    expect(isDynamicRelease(next("next build && serve out"))).toBe(false);
  });

  test("Next.js with a static file server as its start script (`serve out`) is a static export, not Next server mode", () => {
    const nextApp = (start: string, extra: Record<string, unknown> = {}) =>
      files({
        "package.json": pkg({ scripts: { build: "next build", start, ...extra }, dependencies: { next: "15" } }),
        "next.config.mjs": "export default { reactStrictMode: true }",
      });
    for (const start of ["serve out", "npx serve out", "serve -s out", "http-server out", "npx http-server out -p 3000"]) {
      expect(isDynamicRelease(nextApp(start))).toBe(false);
      expect(serverImageLang(nextApp(start))).toBeNull();
    }
    // Behind one `npm run`, too.
    expect(isDynamicRelease(nextApp("npm run serve", { serve: "serve out" }))).toBe(false);
    // `next start` is still the server.
    expect(isDynamicRelease(nextApp("next start"))).toBe(true);
    expect(serverImageLang(nextApp("next start"))).toBe("next");
    expect(staticReleaseWarning(nextApp("serve out"))).toBeNull();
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

  test("app/main.py (the FastAPI tutorial layout, which the launcher looks for) is a server with a dependency file or alone", () => {
    const api = "from fastapi import FastAPI\napp = FastAPI()\n";
    const tutorial = files({ "requirements.txt": "fastapi\n", "app/main.py": api, "app/__init__.py": "" });
    expect(isDynamicRelease(tutorial)).toBe(true);
    expect(serverImageLang(tutorial)).toBe("python");
    expect(isDynamicRelease(files({ "app/main.py": api }))).toBe(true);
    expect(serverImageLang(files({ "app/main.py": api }))).toBe("python");
    // Only app/main.py (the launcher's list), only with a framework import, and not when a root index.html makes it a site.
    expect(isDynamicRelease(files({ "src/main.py": api, "requirements.txt": "fastapi\n" }))).toBe(false);
    expect(isDynamicRelease(files({ "app/main.py": "print(1)\n", "requirements.txt": "fastapi\n" }))).toBe(false);
    expect(isDynamicRelease(files({ "app/main.py": api, "index.html": "x" }))).toBe(false);
  });

  test("pythonFrameworks lists what the Python files import, in any import form the detection accepts", () => {
    const f = (source: string) => pythonFrameworks(files({ "streamlit_app.py": source }));
    expect(f("import os; import streamlit as st\n")).toEqual(["streamlit"]);
    expect(f("import os, streamlit as st\n")).toEqual(["streamlit"]);
    expect(f("from fastapi import FastAPI\nimport uvicorn\n")).toEqual(["fastapi"]);
    expect(f("import flask\nfrom gradio import Blocks\n")).toEqual(["flask", "gradio"]);
    expect(f('"""import streamlit"""\n# import flask\nimport streamlit_aggrid\n')).toEqual([]);
    expect(pythonFrameworks(files({ "app/main.py": "from fastapi import FastAPI\n", "test_x.py": "import flask\n", "sub/x.py": "import dash\n" }))).toEqual([
      "fastapi",
    ]);
    expect(pythonFrameworks(files({ "index.html": "x" }))).toEqual([]);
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
    // Readable: no "imports none of", no double negative.
    expect(warning).toContain("the entry-looking file main.py doesn't import any of flask, fastapi,");
    expect(warning).not.toContain("imports none of");
    expect(warning).toContain("flask, fastapi, starlette, quart, litestar, django, bottle, streamlit, gradio, dash");
    expect(warning).not.toContain("…");
  });

  test("a dependency file that names a framework with no importing file is explained", () => {
    const warning = staticReleaseWarning(files({ "requirements.txt": "flask==3.0\n", "factory.py": "def create(): ...\n" }));
    expect(warning).toContain("dependency file names a web framework, but no top-level .py file imports any of flask,");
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

  test("an entry-looking app/main.py with no framework import is named in the warning", () => {
    expect(staticReleaseWarning(files({ "app/main.py": "print(1)\n", "README.md": "x" }))).toContain("app/main.py");
  });

  test("a Python entry in a subfolder (backend/main.py, src/main.py, server/app.py) says to move it to the root main.py or app/main.py", () => {
    for (const path of ["backend/main.py", "src/main.py", "server/app.py", "api/api.py"]) {
      const warning = staticReleaseWarning(files({ [path]: "from fastapi import FastAPI\napp = FastAPI()\n", "requirements.txt": "fastapi\n" }))!;
      expect(warning).toContain(`${path} imports a web framework, but only top-level .py files and app/main.py are started`);
      expect(warning).toContain("move the entry to the root as `main.py` (or to `app/main.py`)");
      // Not the generic advice, which would send the author the wrong way.
      expect(warning).not.toContain("make the entry .py file import its web framework");
    }
    // Without a dependency file and with a static site's index.html: not an app.
    expect(staticReleaseWarning(files({ "index.html": "x", "tools/app.py": "import flask\n" }))).toBeNull();
    // Tests, vendored code and non-entry names are not entries.
    expect(staticReleaseWarning(files({ "tests/app.py": "import flask\n", "README.md": "x" }))).toBeNull();
    expect(staticReleaseWarning(files({ ".venv/lib/site-packages/x/main.py": "import flask\n", "README.md": "x" }))).toBeNull();
    expect(staticReleaseWarning(files({ "backend/helpers.py": "import flask\n", "README.md": "x" }))).toBeNull();
    // A root entry makes it a server release: no warning is asked for.
    expect(isDynamicRelease(files({ "main.py": "import flask\n", "backend/main.py": "import flask\n" }))).toBe(true);
  });

  test("TypeScript advice names bun, not node", () => {
    const warning = staticReleaseWarning(files({ "index.html": "x", "package.json": pkg({ scripts: { start: "npm run dev" } }) }))!;
    expect(warning).toContain("`bun <your server file>` for TypeScript");
    expect(warning).toContain("not `node <file>.ts`");
  });

  describe("a build script the server image never runs", () => {
    const warns = (packageJson: Record<string, unknown>, extra: Record<string, string> = {}) =>
      staticReleaseWarning(files({ "package.json": pkg(packageJson), "README.md": "x", ...extra }));

    test("NestJS (a server framework in dependencies, a build script) says what to do", () => {
      const warning = warns({
        scripts: { build: "nest build", start: "nest start" },
        dependencies: { "@nestjs/core": "10", "@nestjs/common": "10" },
      })!;
      expect(warning).toContain("has a build script");
      expect(warning).toContain('lists @nestjs/core in "dependencies"');
      expect(warning).toContain("never runs a build script (only Next.js is built there)");
      expect(warning).toContain("If this is meant to run as a server, ship the built output");
      expect(warning).toContain("`bun src/index.ts`");
      expect(warning).toContain("bring a Dockerfile");
      // Shipping the built output isn't enough: the build script itself keeps it a static build.
      expect(warning).toContain("start it with `node <file>`) and remove the `build` script from package.json (any build script keeps the release a static build)");
      expect(warning).toContain("or remove the build script and start the source with `bun src/index.ts`");
      expect(warning).toContain("If it is a static site, ignore this");
    });

    test("tsc + node dist/index.js and SvelteKit's adapter-node `node build` are named", () => {
      const tsc = warns({ scripts: { build: "tsc", start: "node dist/index.js" } })!;
      expect(tsc).toContain('has the start script "node dist/index.js"');
      expect(tsc).toContain("`tsc` and `node dist/index.js`");
      const svelte = warns({ scripts: { build: "vite build", start: "node build" }, devDependencies: { "@sveltejs/adapter-node": "5" } })!;
      expect(svelte).toContain('has the start script "node build"');
      expect(svelte).toContain("`node build`");
      // The start script's file when it is reached through another script.
      expect(warns({ scripts: { build: "tsc", start: "npm run serve", serve: "bun dist/server.js" } })).toContain('"bun dist/server.js"');
    });

    test("no warning for a build project whose start isn't a server, or is a static file server", () => {
      expect(warns({ scripts: { build: "vite build", start: "vite preview" } })).toBeNull();
      expect(warns({ scripts: { build: "vite build", start: "npm run dev", dev: "vite" } })).toBeNull();
      expect(warns({ scripts: { build: "vite build", start: "npx serve dist" }, dependencies: { express: "4" } })).toBeNull();
      expect(warns({ scripts: { build: "vite build", start: "bun index.html" } })).toBeNull();
      expect(warns({ scripts: { build: "vite build" }, devDependencies: { express: "4" } })).toBeNull();
      expect(warns({ scripts: { build: "next build", start: "next start" }, dependencies: { next: "15" } })).toBeNull();
    });
  });
});
