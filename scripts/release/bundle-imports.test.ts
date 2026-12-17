import { expect, test } from "bun:test";
import { foreignImports } from "./bundle-imports.ts";

test("Node built-ins pass; text that only looks like an import (a template's file) doesn't count", () => {
  // Shaped like easier-sh 0.2.0's bundle, which the old grep refused: a template's server.ts carried as a string.
  const bundle = [
    "#!/usr/bin/env node",
    'import { createRequire } from "node:module";',
    'import { readFileSync } from "node:fs";',
    'const x = await import("node:path");',
    'var __require = createRequire(import.meta.url);',
    'const fs2 = __require("node:fs");',
    "const serverTs = `import { Database } from \"bun:sqlite\";\\nconst db = new Database(\"app.db\");`;",
    'const note = `Created ${shown}/ from "${t.name}"`;',
    "const other = 'import left from \"left-pad\"';",
  ].join("\n");
  expect(foreignImports(bundle)).toEqual([]);
});

test("a package that isn't bundled is caught, however it's imported", () => {
  expect(foreignImports('#!/usr/bin/env node\nimport { z } from "zod";\n')).toEqual(["zod"]);
  expect(foreignImports('const m = await import("left-pad");')).toEqual(["left-pad"]);
  expect(foreignImports('const m = require("chalk");')).toEqual(["chalk"]);
  expect(foreignImports('export * from "@easier/schema";')).toEqual(["@easier/schema"]);
  // The bundler's createRequire shim for externals.
  expect(foreignImports('var __require = createRequire(import.meta.url);\nconst a = __require("yaml");')).toEqual(["yaml"]);
  expect(foreignImports('import { Database } from "bun:sqlite";')).toEqual(["bun:sqlite"]);
});
