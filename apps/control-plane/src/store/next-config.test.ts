import { describe, expect, spyOn, test } from "bun:test";
import { nextConfigExportsStatically } from "./next-config.ts";

const exports = (source: string, file = "next.config.mjs"): boolean => nextConfigExportsStatically(file, source);

describe("nextConfigExportsStatically: what counts as output: \"export\"", () => {
  test("an object literal, however it is exported or quoted", () => {
    for (const [file, source] of [
      ["next.config.js", "module.exports = { output: 'export' }"],
      ["next.config.js", 'module.exports = { "output": "export" }'],
      ["next.config.mjs", 'export default { output: "export", images: { unoptimized: true } }'],
      ["next.config.mjs", "export default { 'output': 'export' }"],
      ["next.config.mjs", "export default { ['output']: 'export' }"],
      ["next.config.mjs", "export default { output: `export` }"],
      ["next.config.js", "exports.default = { output: 'export' }"],
      ["next.config.mjs", 'export default { output: "export" } // trailing'],
    ] as const) {
      expect([file, source, exports(source, file)]).toEqual([file, source, true]);
    }
  });

  test("a const the default export refers to, in TypeScript with types, satisfies and as", () => {
    expect(exports('import type { NextConfig } from "next";\nconst nextConfig: NextConfig = {\n  output: "export",\n};\nexport default nextConfig;', "next.config.ts")).toBe(true);
    expect(exports('const config = { output: "export" } satisfies NextConfig;\nexport default config;', "next.config.ts")).toBe(true);
    expect(exports('const config = { output: "export" as const };\nexport default config;', "next.config.mts")).toBe(true);
    expect(exports('const config = { output: "export" };\nmodule.exports = config;', "next.config.cjs")).toBe(true);
    expect(exports('const config = { output: "export" };\nexport { config as default };')).toBe(true);
    // Two levels of reference.
    expect(exports('const base = { output: "export" };\nconst config = base;\nexport default config;')).toBe(true);
  });

  test("an assignment to the config object", () => {
    expect(exports('const nextConfig = {};\nnextConfig.output = "export";\nexport default nextConfig;')).toBe(true);
    expect(exports('const c = {};\nc["output"] = \'export\';\nmodule.exports = c;', "next.config.js")).toBe(true);
    expect(exports('module.exports = { reactStrictMode: true };\nmodule.exports.output = "export";', "next.config.js")).toBe(true);
    // The assignment sets another value, or sits inside a condition: dynamic, so a server.
    expect(exports('const c = { output: "export" };\nc.output = "standalone";\nexport default c;')).toBe(false);
    expect(exports('const c = {};\nif (process.env.STATIC) { c.output = "export"; }\nexport default c;')).toBe(false);
    // Another object's `output` isn't the config's.
    expect(exports('const other = {};\nother.output = "export";\nexport default {};')).toBe(false);
  });

  test("a wrapper call's arguments, a spread, a function returning the config", () => {
    // The curried form (`withBundleAnalyzer({ enabled })(nextConfig)`) too.
    expect(exports('import withBundleAnalyzer from "@next/bundle-analyzer";\nconst nextConfig = { output: "export" };\nexport default withBundleAnalyzer({ enabled: true })(nextConfig);')).toBe(true);
    expect(exports('const nextConfig = { output: "export" };\nexport default withSentryConfig(nextConfig, { silent: true });')).toBe(true);
    expect(exports('export default withBundleAnalyzer({ output: "export" });')).toBe(true);
    expect(exports('const base = { output: "export" };\nexport default { ...base, reactStrictMode: true };')).toBe(true);
    expect(exports('const base = { output: "export" };\nexport default { ...base, output: "standalone" };')).toBe(false);
    expect(exports('export default { output: "standalone", ...{ output: "export" } };')).toBe(true);
    expect(exports('export default () => ({ output: "export" });')).toBe(true);
    expect(exports('export default async function config() {\n  const c = { output: "export" };\n  return c;\n}')).toBe(true);
  });

  test("the last `output` wins", () => {
    expect(exports('export default { output: "export", output: "standalone" }')).toBe(false);
    expect(exports('export default { output: "standalone", output: "export" }')).toBe(true);
  });
});

describe("nextConfigExportsStatically: dynamic or absent means a server (documented)", () => {
  test("another mode, a conditional, a computed value, a variable, a call", () => {
    for (const source of [
      "export default { output: 'standalone' }",
      "export default {}",
      'export default { output: process.env.EXPORT ? "export" : undefined }',
      'export default { output: process.env.EXPORT && "export" }',
      'const mode = "export";\nexport default { output: mode }',
      'export default { output: ["export"][0] }',
      'export default { output: "exp" + "ort" }',
      'export default { output: `${"export"}` }',
      'export default { [key]: "export" }',
      'export default makeConfig()',
      'export default (phase) => phase === "build" ? { output: "export" } : {}',
      "export default { output: undefined }",
      'const config = { output: "export" };\nexport default other;',
    ]) {
      expect([source, exports(source)]).toEqual([source, false]);
    }
  });

  test("a config that isn't exported is not the config", () => {
    expect(exports('const unused = { output: "export" };')).toBe(false);
    expect(exports('console.log({ output: "export" });')).toBe(false);
  });
});

describe("nextConfigExportsStatically: text that only looks like the setting", () => {
  test("comments, strings, templates and regular expressions", () => {
    for (const source of [
      'export default {\n  // output: "export",\n}',
      "export default {\n  /* output: 'export', */\n}",
      'export default {\n  /*\n   output: "export"\n  */\n  reactStrictMode: true,\n}',
      '// output: "export"\nexport default {}',
      'export default { reactStrictMode: true } // output: "export"',
      'export default { description: \'set output: "export" for a static site\' }',
      'export default { description: "output: \'export\'" }',
      'const doc = `\n  output: "export"\n`;\nexport default {}',
      'export default { note: "a // b", other: "output = \\"export\\"" }',
      'const sample = "{ output: \\"export\\" }";\nexport default { reactStrictMode: true }',
      'export default { re: /output: "export"/ }',
    ]) {
      expect([source, exports(source)]).toEqual([source, false]);
    }
  });

  test("the real setting after such text still counts", () => {
    for (const source of [
      'export default { env: { A: "http://x//y" }, output: "export" }',
      'const doc = "output: \'standalone\'";\nexport default { output: "export" }',
      'export default { re: /[//]/, output: "export" }',
      'export default { re: /[/*]/g, output: "export" }',
      'const re = /https?:[/][/]/i; export default { output: "export" }',
      'export default { half: 4 / 2, output: "export" } // trailing',
      'const w = 10; const h = w / 2; // a // b\nexport default { output: "export" }',
      'const a = (1 + 2) / 3, b = a / 4; export default { output: "export" }',
    ]) {
      expect([source, exports(source)]).toEqual([source, true]);
    }
  });

  test("Sol's round-3 fixtures: nested template literals, and a regex right after `if (…)`", () => {
    // Nested template literals whose `${…}` hold quotes, braces and comment markers.
    expect(exports('const t = `a ${`b ${"}"} /* ${1}`} c // d`;\nexport default { output: "export" }')).toBe(true);
    expect(exports('const t = `x ${`y`} // output: "export"`;\nexport default {}')).toBe(false);
    expect(exports('const t = `${`${`output: "export"`}`}`;\nexport default {}')).toBe(false);
    // A regex literal after `if (…)` (a scanner reads that `/` as a division and then sees a comment).
    expect(exports('if (process.env.X) /[//]/.test(y);\nexport default { output: "export" }')).toBe(true);
    expect(exports('if (process.env.X) /output: "export"/.test(y);\nexport default {}')).toBe(false);
  });
});

describe("nextConfigExportsStatically: a config that can't be parsed is a server, and is logged", () => {
  test("a syntax error", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(exports('export default { output: "export" ')).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("could not parse next.config.mjs");
      expect(exports("export default { output: \"export\" }\n}}}", "next.config.ts")).toBe(false);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  test("CommonJS that is only valid as a script (sloppy mode) still parses", () => {
    expect(exports('with (Math) {}\nmodule.exports = { output: "export" }', "next.config.js")).toBe(true);
  });

  test("a hashbang and top-level await are fine", () => {
    expect(exports('#!/usr/bin/env node\nconst x = await Promise.resolve(1);\nexport default { output: "export" }')).toBe(true);
  });
});

describe("nextConfigExportsStatically: bounded work (the analysis runs on the request thread)", () => {
  /** `const a0 = f(a1, a1, …); const a1 = f(a2, …); …`: without memoisation each level multiplies the work by `width`. */
  const chain = (levels: number, width: number): string => {
    const args = (n: number) => Array.from({ length: width }, () => `a${n}`).join(", ");
    const decls = Array.from({ length: levels }, (_, i) => `const a${i} = f(${args(i + 1)});`).join("\n");
    return `${decls}\nconst a${levels} = { output: "export" };\nexport default a0;`;
  };

  test("a ~2 KB config whose declarations refer to each other many times over finishes at once (it took minutes)", () => {
    const source = chain(8, 60);
    expect(source.length).toBeLessThan(3_000);
    const started = performance.now();
    expect(exports(source)).toBe(true);
    expect(performance.now() - started).toBeLessThan(100);
  });

  test("the same with a conflicting value deep in the chain is still answered at once", () => {
    const started = performance.now();
    expect(exports(chain(30, 60).replace('output: "export"', "output: undefined"))).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  });

  test("a cycle between declarations is dynamic, not a hang", () => {
    expect(exports("const a = b; const b = a; export default a;")).toBe(false);
  });

  test("past the visit budget the config is a server app, and that is logged", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const many = Array.from({ length: 12_000 }, () => "...{}").join(", ");
      const started = performance.now();
      expect(exports(`export default { output: "export", ${many} }`)).toBe(false);
      expect(performance.now() - started).toBeLessThan(500);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("could not analyse next.config.mjs");
    } finally {
      warn.mockRestore();
    }
  });

  test("a config larger than 256 KB is a server app and isn't parsed", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const padding = `// ${"x".repeat(256 * 1024)}\n`;
      expect(exports(`${padding}export default { output: "export" }`)).toBe(false);
      expect(String(warn.mock.calls[0]?.[0])).toContain("larger than");
    } finally {
      warn.mockRestore();
    }
  });

  test("deeply nested source doesn't crash the analysis", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(exports(`export default { output: "export", x: ${"[".repeat(20_000)}${"]".repeat(20_000)} }`)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("nextConfigExportsStatically: conditional mutations and functions with several returns", () => {
  test("an assignment inside an if, a loop, try or a nested block makes the config dynamic", () => {
    expect(exports('const c = { output: "export" };\nif (process.env.SERVER) { c.output = "standalone"; }\nexport default c;')).toBe(false);
    expect(exports('const c = {};\nif (process.env.STATIC) c.output = "export";\nexport default c;')).toBe(false);
    expect(exports('const c = { output: "export" };\ntry { c.output = undefined } catch {}\nexport default c;')).toBe(false);
    expect(exports('const c = { output: "export" };\nfor (const x of [1]) { c["output"] = x }\nexport default c;')).toBe(false);
    expect(exports('const c = { output: "export" };\nprocess.env.X && (c.output = "standalone");\nexport default c;')).toBe(false);
    expect(exports('const c = { output: "export" };\nc.output ||= "standalone";\nexport default c;')).toBe(false);
    expect(exports('module.exports = { output: "export" };\nif (process.env.X) module.exports.output = "standalone";', "next.config.js")).toBe(false);
  });

  test("an unconditional top-level assignment still counts, and so does one to webpack's own config", () => {
    expect(exports('const c = {};\nc.output = "export";\nexport default c;')).toBe(true);
    expect(exports('export default { output: "export", webpack(config) { if (config.output) { config.output = {}; } return config; } }')).toBe(true);
  });

  test("a function with several returns that disagree is dynamic; ones that agree are not", () => {
    expect(exports('export default function config() { if (process.env.X) return { output: "export" }; return {}; }')).toBe(false);
    expect(exports('export default () => { if (process.env.X) { return { output: "export" }; } return { output: "standalone" }; }')).toBe(false);
    expect(exports('export default () => { if (process.env.X) { return { output: "export", a: 1 }; } return { output: "export" }; }')).toBe(true);
    expect(exports('export default () => { return { output: "export" }; }')).toBe(true);
    // A return inside a nested function isn't the config's.
    expect(exports('export default () => { const f = () => ({ output: "standalone" }); return { output: "export", f }; }')).toBe(true);
    // A bare return somewhere: the config isn't always the object.
    expect(exports('export default () => { if (process.env.X) return; return { output: "export" }; }')).toBe(false);
    // A path that ends without a return gives undefined: not established.
    expect(exports('export default () => { if (process.env.STATIC) return { output: "export" }; }')).toBe(false);
  });

  test("an assignment to the config inside a function counts as conditional (it runs only if the function is called)", () => {
    expect(exports('const config = { output: "export" };\nfunction server() { config.output = "standalone"; }\nif (process.env.SERVER) server();\nexport default config;')).toBe(false);
    expect(exports('const config = { output: "export" };\nconst f = () => { config.output = "standalone" };\nexport default config;')).toBe(false);
  });

  test("a function's own parameter or variable named like the config isn't the config", () => {
    // webpack's `config` parameter shadows a top-level `config` of the same name.
    expect(
      exports('const config = { output: "export", webpack: (config, { dev }) => { if (!dev) { config.output = { ...config.output, publicPath: "/x/" }; } return config; } };\nexport default config;'),
    ).toBe(true);
    expect(exports('const config = { output: "export" };\nfunction g() { const config = {}; config.output = "x"; return config; }\nexport default config;')).toBe(true);
    expect(exports('const config = { output: "export" };\nfunction g({ config }) { config.output = "x"; }\nexport default config;')).toBe(true);
  });
});

describe("nextConfigExportsStatically: changes made behind the analysis' back are dynamic", () => {
  test("an alias, a side-effect call or Object.assign on the config, and an output getter → server", () => {
    expect(exports('const config = { output: "export" };\nfunction server() { const c = config; c.output = "standalone"; }\nserver();\nexport default config;')).toBe(false);
    expect(exports('const config = { output: "export" };\nObject.assign(config, { output: "standalone" });\nexport default config;')).toBe(false);
    expect(exports('const config = { output: "export" };\nconst x = Object.assign(config, { output: "standalone" });\nexport default config;')).toBe(false);
    expect(exports('const config = { output: "export" };\nmutate(config);\nexport default config;')).toBe(false);
    expect(exports('const config = { output: "export" };\nconfig.set("output", "x");\nexport default config;')).toBe(false);
    expect(exports('const base = { output: "export" };\nexport default { ...base, get output() { return "standalone"; } };')).toBe(false);
    expect(exports('export default { output() { return "export"; } };')).toBe(false);
  });

  test("the usual configs are still static", () => {
    expect(exports('const nextConfig = { output: "export" };\nmodule.exports = nextConfig;', "next.config.js")).toBe(true);
    expect(exports('const nextConfig = { output: "export" };\nexport default withBundleAnalyzer(nextConfig);')).toBe(true);
    expect(exports('const nextConfig = { output: "export" };\nmodule.exports = withX(nextConfig);', "next.config.js")).toBe(true);
    expect(exports('const nextConfig = {};\nnextConfig.output = "export";\nexport default nextConfig;')).toBe(true);
    expect(exports('const base = "/docs";\nconst basePath = base;\nexport default { output: "export", basePath };')).toBe(true);
    expect(exports('const nextConfig = { output: "export" };\nconsole.log(nextConfig);\nexport default nextConfig;')).toBe(true);
    expect(exports('const nextConfig = { output: "export" };\nmodule.exports = () => nextConfig;', "next.config.js")).toBe(true);
    expect(exports('const nextConfig = { output: "export" };\nexport { nextConfig as default };')).toBe(true);
  });
});

describe("nextConfigExportsStatically: a function config's own variable follows the same rule", () => {
  test("changed inside an if, try or loop in the function → server", () => {
    expect(exports('module.exports = (phase) => { const nextConfig = { output: "export" };\n  if (process.env.SERVER) { nextConfig.output = undefined; } return nextConfig; };', "next.config.js")).toBe(false);
    expect(exports('module.exports = () => { const c = { output: "export" }; if (process.env.SERVER) c.output = "standalone"; return c; };', "next.config.js")).toBe(false);
    expect(exports('export default async () => { let c = { output: "export" }; try { c.output = await x(); } catch {} return c; };')).toBe(false);
  });

  test("set directly in the function body → still static", () => {
    expect(exports('module.exports = (phase) => { const nextConfig = {}; nextConfig.output = "export"; return nextConfig; };', "next.config.js")).toBe(true);
    expect(exports('export default (phase, { defaultConfig }) => { const nextConfig = { output: "export" }; return nextConfig; };')).toBe(true);
  });
});

describe("nextConfigExportsStatically: only what the exported config is built from can make it dynamic", () => {
  test("helpers used with method calls or side-effect calls don't (CommonJS configs)", () => {
    expect(exports("const path = require('path');\nmodule.exports = { output: 'export', sassOptions: { includePaths: [path.join(__dirname, 'styles')] } };", "next.config.js")).toBe(true);
    expect(
      exports("const path = require('path');\nmodule.exports = { output: 'export', webpack(config) { config.resolve.alias['@'] = path.resolve(__dirname, 'src'); return config; } };", "next.config.js"),
    ).toBe(true);
    expect(exports("const dotenv = require('dotenv');\ndotenv.config();\nmodule.exports = { output: 'export' };", "next.config.js")).toBe(true);
    expect(exports("const locales = ['en', 'de'];\nmodule.exports = { output: 'export', async rewrites() { return locales.map((l) => ({ source: `/${l}`, destination: '/' })); } };", "next.config.js")).toBe(true);
    expect(exports("const options = {};\nObject.assign(options, { a: 1 });\nexport default { output: 'export' };")).toBe(true);
  });

  test("a function config's own variable changed by a call, a delete or a computed write → server", () => {
    expect(exports("module.exports = () => { const c = { output: 'export' }; if (process.env.S) Object.assign(c, { output: 'standalone' }); return c; };", "next.config.js")).toBe(false);
    expect(exports("module.exports = () => { const c = { output: 'export' }; mutate(c); return c; };", "next.config.js")).toBe(false);
    expect(exports("export default () => { const config = { output: 'export' }; Object.assign(config, { output: 'standalone' }); return config; };")).toBe(false);
  });

  test("delete and computed writes on the config → server", () => {
    expect(exports("const nextConfig = { output: 'export' };\nif (process.env.SERVER) delete nextConfig.output;\nmodule.exports = nextConfig;", "next.config.js")).toBe(false);
    expect(exports("const config = { output: 'export' };\nconfig['out' + 'put'] = 'standalone';\nexport default config;")).toBe(false);
    expect(exports("const config = { output: 'export' };\nfor (const k in over) config[k] = over[k];\nexport default config;")).toBe(false);
  });
});

describe("nextConfigExportsStatically: module.exports changes, held references and unknown keys → server", () => {
  test("module.exports changed after it is set", () => {
    expect(exports('module.exports = { output: "export" };\nObject.defineProperty(module.exports, "output", { value: "standalone" });', "next.config.js")).toBe(false);
    expect(exports('module.exports = { output: "export" };\ndelete module.exports.output;', "next.config.js")).toBe(false);
    expect(exports('module.exports = { output: "export" };\nmodule.exports[key] = "standalone";', "next.config.js")).toBe(false);
  });

  test("the config held by another object or array, and a computed key", () => {
    expect(exports('const config = { output: "export" };\nconst holder = { config };\nholder.config.output = "standalone";\nexport default config;')).toBe(false);
    expect(exports('const config = { output: "export" };\nconst list = [config];\nlist[0].output = "standalone";\nexport default config;')).toBe(false);
    expect(exports('export default { output: "export", ["out" + "put"]: "standalone" };')).toBe(false);
    // A literal computed key is still read.
    expect(exports('export default { ["output"]: "export" };')).toBe(true);
  });
});

describe("nextConfigExportsStatically: aliases and conditional replacement of the whole config → server", () => {
  test("a change through a top-level alias", () => {
    expect(exports("const config = { output: 'export' };\nconst alias = config;\nObject.assign(alias, { output: 'standalone' });\nmodule.exports = config;", "next.config.js")).toBe(false);
    expect(exports("const config = { output: 'export' };\nconst alias = config;\nmutate(alias);\nmodule.exports = config;", "next.config.js")).toBe(false);
    expect(exports("const config = { output: 'export' };\nconst alias = config;\ndelete alias.output;\nmodule.exports = config;", "next.config.js")).toBe(false);
  });

  test("the config replaced on some paths", () => {
    expect(exports("let config = { output: 'export' };\nif (process.env.S) config = { ...config, output: 'standalone' };\nexport default config;")).toBe(false);
    expect(exports("module.exports = { output: 'export' };\nif (process.env.S) module.exports = { output: 'standalone' };", "next.config.js")).toBe(false);
    expect(exports("export default () => { let c = { output: 'export' }; if (process.env.S) c = {}; return c; };")).toBe(false);
  });

  test("any reassignment of the config's binding counts as a server (the evaluation reads only its declaration)", () => {
    expect(exports("let config = {};\nconfig = { output: 'export' };\nexport default config;")).toBe(false);
    expect(exports("let config = { output: 'export' };\nconfig = { output: 'standalone' };\nexport default config;")).toBe(false);
    expect(exports("let config = { output: 'export' };\nconfig = { output: 'standalone' };\nmodule.exports = config;", "next.config.js")).toBe(false);
    expect(exports("export default () => { let c = { output: 'export' }; c = { ...c, output: 'standalone' }; return c; };")).toBe(false);
  });

  test("a write through an alias, or a config picked by a condition", () => {
    expect(exports("const config = { output: 'export' };\nconst alias = config;\nalias.output = 'standalone';\nexport default config;")).toBe(false);
    expect(exports("const config = { output: 'export' };\nconst a = process.env.X ? config : {};\na.output = 's';\nexport default config;")).toBe(false);
    expect(exports("const config = { output: 'export' };\nconst a = config || {};\na.output = 's';\nexport default config;")).toBe(false);
    expect(exports("const config = { output: 'export' };\nconst a = (0, config);\na.output = 's';\nexport default config;")).toBe(false);
  });
});

describe("nextConfigExportsStatically: module.exports used other than set directly → server", () => {
  test("an alias of module.exports, module['exports'], or module.exports held elsewhere", () => {
    expect(exports('module.exports = { output: "export" };\nconst config = module.exports;\nconfig.output = "standalone";', "next.config.js")).toBe(false);
    expect(exports('module.exports = { output: "export" };\ndelete module["exports"].output;', "next.config.js")).toBe(false);
    expect(exports('module.exports = { output: "export" };\nconst holder = { c: module.exports };\nholder.c.output = "standalone";', "next.config.js")).toBe(false);
    expect(exports('module.exports = { output: "export" };\nconst m = module;\nm.exports.output = "standalone";', "next.config.js")).toBe(false);
  });

  test("set directly at the top level is still read", () => {
    expect(exports('module.exports = { output: "export" };', "next.config.js")).toBe(true);
    expect(exports('module.exports = {};\nmodule.exports.output = "export";', "next.config.js")).toBe(true);
    expect(exports('module.exports = { output: "export", images: { unoptimized: true } };\nmodule.exports.basePath = "/docs";', "next.config.js")).toBe(true);
  });
});
