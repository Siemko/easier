import { afterAll, beforeAll, describe } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore } from "./index.ts";
import { quotaCases } from "./quotas.cases.ts";

describe("quotas on SQLite", () => {
  let dir: string;
  let store: ControlPlaneStore;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "easier-quotas-"));
    store = await ControlPlaneStore.open({ dbPath: join(dir, "cp.db"), storageDir: join(dir, "storage") });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  quotaCases("sqlite", () => ({ stores: [store, store] }));
});
