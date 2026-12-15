/**
 * Writes src/files.generated.ts from files/<template>/**: every template's files as text, keyed by template id and
 * path. The templates are real files so they stay easy to edit and run; the generated module is what the control
 * plane and the CLI bundle (no file reads at run time). `bun run generate` after editing a template; the package's
 * test fails while the generated module is out of date.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { GENERATED_PATH, renderGeneratedModule } from "../src/generate.ts";

const root = join(import.meta.dir, "..");
writeFileSync(join(root, GENERATED_PATH), renderGeneratedModule(root));
console.log(`wrote ${GENERATED_PATH}`);
