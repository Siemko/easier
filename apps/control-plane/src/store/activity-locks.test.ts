import { afterAll, beforeAll, describe } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activityLockCases } from "./activity-locks.cases.ts";
import { ControlPlaneStore } from "./index.ts";

describe("activity locks on SQLite", () => {
  let dir: string;
  let store: ControlPlaneStore;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "easier-activity-locks-"));
    store = await ControlPlaneStore.open({ dbPath: join(dir, "cp.db"), storageDir: join(dir, "storage") });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  activityLockCases("sqlite", () => ({ stores: [store, store] }));
});
