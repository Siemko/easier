import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { scanTextForSecrets } from "@easier/varlock-bridge";
import { GENERATED_PATH, renderGeneratedModule } from "./generate.ts";
import { findTemplate, TEMPLATE_IDS, TEMPLATES, templateInfo } from "./index.ts";

const root = join(import.meta.dir, "..");
/** Server entrypoints the control plane looks for (DYNAMIC_ENTRYPOINTS, apps/control-plane/src/store/releases.ts). */
const SERVER_ENTRYPOINTS = ["server.ts", "index.ts", "server.js", "index.js", "app.py"];

describe("templates", () => {
  test("the generated module matches files/ (run `bun run generate` in packages/templates)", () => {
    expect(readFileSync(join(root, GENERATED_PATH), "utf8")).toBe(renderGeneratedModule(root));
  });

  test("ids are unique, and every template has files, its main file and next steps", () => {
    expect(new Set(TEMPLATE_IDS).size).toBe(TEMPLATES.length);
    for (const t of TEMPLATES) {
      expect(Object.keys(t.files).length).toBeGreaterThan(0);
      expect(t.files[t.main_file]).toBeDefined();
      expect(t.next_steps.length).toBeGreaterThan(0);
      expect(t.slug).toMatch(/^[a-z0-9-]{3,20}$/);
    }
  });

  test("static templates have an index.html and no server entrypoint; server ones have server.ts", () => {
    for (const t of TEMPLATES) {
      const paths = Object.keys(t.files);
      if (t.runtime === "static") {
        expect(paths).toContain("index.html");
        expect(paths.filter((p) => SERVER_ENTRYPOINTS.includes(p))).toEqual([]);
      } else {
        expect(paths).toContain("server.ts");
        expect(paths).not.toContain("index.html");
      }
      // A SQLite template keeps its data where the runtime persists it.
      if (t.runtime === "sqlite") expect(t.files["server.ts"]).toContain("EASIER_DB_PATH");
    }
  });

  test("no template trips the deploy-time secret scan", () => {
    for (const t of TEMPLATES) {
      for (const [path, text] of Object.entries(t.files)) {
        expect({ template: t.id, path, findings: scanTextForSecrets(text) }).toEqual({ template: t.id, path, findings: [] });
      }
    }
  });

  test("findTemplate and templateInfo", () => {
    expect(findTemplate("prototype")?.name).toBe("Prototype page");
    expect(findTemplate("nope")).toBeUndefined();
    const info = templateInfo(findTemplate("form-sqlite")!);
    expect("files" in info).toBe(false);
    expect(info.runtime).toBe("sqlite");
  });
});
