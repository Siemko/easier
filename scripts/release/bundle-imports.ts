/**
 * Every import of a published package's bundle (dist/index.mjs) must be a Node built-in: nothing else is installed
 * with it. Run by release-npm.yml on the packed bundle: `bun scripts/release/bundle-imports.ts <bundle.mjs>` exits 1
 * and lists the others.
 *
 * Bun's own scanner reads the imports (static, dynamic and `require`), so text that only looks like one doesn't count:
 * the CLI carries its templates' files as strings (`import { Database } from "bun:sqlite"` is what `easier init`
 * writes, not something the CLI imports). The bundler's `__require("…")` (its createRequire shim for externals) is a
 * plain call the scanner doesn't know, so it's matched by name.
 */

export function foreignImports(code: string): string[] {
  // The scanner refuses a shebang (`#!/usr/bin/env node`, the CLI's first line).
  const source = code.replace(/^#!.*\n/, "\n");
  const paths = new Bun.Transpiler({ loader: "js" }).scanImports(source).map((i) => i.path);
  for (const m of source.matchAll(/\b__require\(\s*["']([^"']+)["']\s*\)/g)) paths.push(m[1]!);
  return [...new Set(paths)].filter((p) => !p.startsWith("node:")).sort();
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: bun scripts/release/bundle-imports.ts <bundle.mjs>");
    process.exit(2);
  }
  const foreign = foreignImports(await Bun.file(file).text());
  if (foreign.length > 0) {
    console.log(foreign.join("\n"));
    process.exit(1);
  }
}
