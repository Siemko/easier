import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releasePruningCases } from "./release-pruning.cases.ts";
import { startReleaseSweep, type ReleasePruner } from "./release-pruning.ts";
import { ControlPlaneStore } from "./store/index.ts";

describe("release pruning on SQLite", () => {
  let dir: string;
  let store: ControlPlaneStore;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "easier-pruning-"));
    store = await ControlPlaneStore.open({ dbPath: join(dir, "cp.db"), storageDir: join(dir, "storage") });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  releasePruningCases("sqlite", () => store);
});

describe("the background pruning pass", () => {
  test("runs pruneAll every interval until stopped, and survives a failing pass", async () => {
    let passes = 0;
    const pruner = {
      pruneAll: async () => {
        passes++;
        if (passes === 1) throw new Error("S3 is unavailable");
        return { apps: 0, pruned: 0, removed: 0, failed: 0 };
      },
    } as unknown as ReleasePruner;
    const logged: string[] = [];
    const stop = startReleaseSweep(pruner, 10, (line) => logged.push(line));
    await Bun.sleep(80);
    stop();
    const after = passes;
    await Bun.sleep(40);
    expect(after).toBeGreaterThanOrEqual(3);
    expect(passes).toBe(after);
    expect(logged[0]).toContain("the pruning pass failed: Error: S3 is unavailable");
  });
});
