import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeArtifacts } from "../release-pruning.cases.ts";
import { ReleasePruner } from "../release-pruning.ts";
import { ControlPlaneStore } from "../store/index.ts";
import { parseReleasesArgs, releasesMaintenance } from "./releases.ts";

let dir: string;
let store: ControlPlaneStore;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-ops-releases-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("scripts/ops/releases.ts", () => {
  test("arguments", () => {
    expect(parseReleasesArgs(["--prune", "--backfill-bytes"])).toEqual({ prune: true, backfillBytes: true });
    expect(parseReleasesArgs([])).toContain("Usage:");
    expect(parseReleasesArgs(["--prune", "--all"])).toContain("Usage:");
  });

  test("backfills unknown sizes, then prunes every app's backlog", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "backlog");
    const artifacts = new FakeArtifacts();
    for (let i = 0; i < 12; i++) {
      const release = await store.releases.create(app, alice, { "index.html": new Uint8Array(50) }, { actorType: "human" });
      artifacts.put(release, 50);
      await store.releases.activate((await store.apps.getById(app.id))!, release, alice, "human", "deployed");
    }
    // Releases from before sizes were recorded.
    await store.db.run("UPDATE releases SET bytes = -1 WHERE app_id = ?", app.id);
    const out = await releasesMaintenance(new ReleasePruner(store, artifacts, () => {}), { prune: true, backfillBytes: true });
    expect(out).toBe(
      "sizes: 12 release(s) measured, 0 left unknown (no files found; they count 0)\n" +
        "pruning: 1 app(s), 2 release(s) pruned, 2 release(s)' files removed",
    );
    expect(await store.quotas.storageBytes(store.db, alice.id)).toBe(500);
  });
});
