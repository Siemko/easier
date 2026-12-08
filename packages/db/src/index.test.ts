import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CONTROL_PLANE_TABLES, INITIAL_MIGRATION_PATH } from "./index.ts";

describe("@easier/db", () => {
  test("initial migration defines every core table", () => {
    const sql = readFileSync(INITIAL_MIGRATION_PATH, "utf8");
    for (const table of CONTROL_PLANE_TABLES) {
      expect(sql).toContain(`CREATE TABLE ${table} (`);
    }
  });
});
