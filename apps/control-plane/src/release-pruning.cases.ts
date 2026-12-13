/** Release pruning cases shared by the SQLite (release-pruning.test.ts) and Postgres (store/quotas.pg.test.ts) suites. */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { DomainError } from "./errors.ts";
import { ReleasePruner, type ReleaseArtifacts } from "./release-pruning.ts";
import type { AppRecord, ControlPlaneStore, ReleaseRecord } from "./store/index.ts";

/** An in-memory bucket: object keys and sizes. */
export class FakeArtifacts implements ReleaseArtifacts {
  readonly objects = new Map<string, number>();
  failing = false;

  put(release: Pick<ReleaseRecord, "id" | "app_id">, size: number): void {
    this.objects.set(`apps/${release.app_id}/static/${release.id}/index.html`, size);
  }

  async removePrefix(prefix: string): Promise<void> {
    if (this.failing) throw new Error("S3 is unavailable");
    for (const key of [...this.objects.keys()]) if (key.startsWith(prefix)) this.objects.delete(key);
  }

  async prefixBytes(prefix: string): Promise<number> {
    let bytes = 0;
    for (const [key, size] of this.objects) if (key.startsWith(prefix)) bytes += size;
    return bytes;
  }

  async hasObjects(prefix: string): Promise<boolean> {
    return [...this.objects.keys()].some((key) => key.startsWith(prefix));
  }
}

const files = (n: number) => ({ "index.html": new Uint8Array(n).fill(65) });

export function releasePruningCases(label: string, open: () => ControlPlaneStore): void {
  let n = 0;
  const setup = async () => {
    const store = open();
    const artifacts = new FakeArtifacts();
    const pruner = new ReleasePruner(store, artifacts, () => {});
    const owner = await store.users.upsert(`prune-${label}-${++n}-${Math.random().toString(36).slice(2, 6)}@acme.com`);
    await store.quotas.setPlan(owner.id, "internal", "ops@easier.test", "test");
    const { app } = await store.apps.createOrGet(owner, `prune-${label}-${n}-${Math.random().toString(36).slice(2, 6)}`);
    const deploy = async (target: AppRecord = app, size = 100) => {
      const release = await store.releases.create(target, owner, files(size), { actorType: "human" });
      artifacts.put(release, size);
      await store.releases.activate((await store.apps.getById(target.id))!, release, owner, "human", "deployed");
      return release;
    };
    return { store, artifacts, pruner, owner, app, deploy };
  };

  test("keeps the live release and the 9 most recent others; the rest go, with their files and storage", async () => {
    const { store, artifacts, pruner, owner, app, deploy } = await setup();
    const releases: ReleaseRecord[] = [];
    for (let i = 0; i < 13; i++) releases.push(await deploy());
    // Roll back to release #2: it stays live, so it's kept along with the 9 most recent others (#13 … #5).
    await store.releases.activate((await store.apps.getById(app.id))!, releases[1]!, owner, "human", "rolled_back");
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(1300);

    expect(await pruner.pruneApp(app.id)).toEqual({ pruned: 3, removed: 3, failed: 0 });
    const kept = (await store.releases.list(app.id)).map((r) => Number(r.seq_num));
    expect(kept).toEqual([13, 12, 11, 10, 9, 8, 7, 6, 5, 2]);
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(1000);
    for (const seq of [1, 3, 4]) {
      const r = releases[seq - 1]!;
      expect(await artifacts.prefixBytes(`apps/${app.id}/static/${r.id}/`)).toBe(0);
      expect(existsSync(store.releases.dir(app.id, r))).toBe(false);
    }
    expect(existsSync(store.releases.dir(app.id, releases[1]!))).toBe(true);
    const audit = (await store.audit.listAppLogs(app.id)).find((e) => e.event_type === "app.releases.pruned");
    expect(audit?.message).toBe("Removed 3 old release(s) (#1, #3, #4): each app keeps its last 10");
    // Nothing more to do the second time.
    expect(await pruner.pruneApp(app.id)).toEqual({ pruned: 0, removed: 0, failed: 0 });
  });

  test("a release not published yet never takes a rollback target's place; an old unpublished one goes", async () => {
    const { store, pruner, owner, app, deploy } = await setup();
    const published: ReleaseRecord[] = [];
    for (let i = 0; i < 10; i++) published.push(await deploy());
    // A deploy under way (its files being uploaded, or refused later and discarded): pruning meanwhile keeps all 10.
    const uploading = await store.releases.create(app, owner, files(10), { actorType: "human" });
    expect(await pruner.pruneApp(app.id)).toEqual({ pruned: 0, removed: 0, failed: 0 });
    await store.releases.discard(uploading);
    expect((await store.releases.list(app.id)).map((r) => r.id).sort()).toEqual(published.map((r) => r.id).sort());
    // One that never went live and never will (created over an hour ago, no build): pruned.
    const abandoned = await store.releases.create(app, owner, files(10), { actorType: "human" });
    await store.db.run(
      "UPDATE releases SET created_at = ? WHERE id = ?",
      new Date(Date.now() - 2 * 3600_000).toISOString(),
      abandoned.id,
    );
    expect(await pruner.pruneApp(app.id)).toMatchObject({ pruned: 1 });
    expect(Number((await store.releases.get(app.id, abandoned.id))!.pruned_at)).toBeGreaterThan(0);
    expect(await store.releases.list(app.id)).toHaveLength(10);
  });

  test("a release discarded after its upload started stays as the record of its files until they're removed", async () => {
    const { store, artifacts, pruner, owner, app } = await setup();
    const release = await store.releases.create(app, owner, files(70), { actorType: "human", uploading: true });
    artifacts.put(release, 70);
    await store.releases.markUploadSettled(release.id);
    // Its activation failed: discarded, but its files are in the bucket.
    await store.releases.discard(release);
    const kept = (await store.releases.get(app.id, release.id))!;
    expect(Number(kept.pruned_at)).toBeGreaterThan(0);
    expect(await store.releases.list(app.id)).toHaveLength(0);
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(70);
    expect(await pruner.pruneApp(app.id)).toMatchObject({ removed: 1 });
    expect(await artifacts.prefixBytes(`apps/${app.id}/`)).toBe(0);
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(0);
    // One that never uploaded (refused before) leaves no record.
    const refused = await store.releases.create(app, owner, files(5), { actorType: "human" });
    await store.releases.discard(refused);
    expect(await store.releases.get(app.id, refused.id)).toBeNull();
  });

  test("a deleted app's release still uploading keeps its files until the upload settles (or an hour passed)", async () => {
    const { store, artifacts, pruner, owner, app } = await setup();
    const release = await store.releases.create(app, owner, files(40), { actorType: "human", uploading: true });
    artifacts.put(release, 40);
    await store.apps.delete(app.id, owner);
    expect(await pruner.pruneApp(app.id)).toEqual({ pruned: 1, removed: 0, failed: 0 });
    expect(await artifacts.prefixBytes(`apps/${app.id}/`)).toBe(40);
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(40);
    // The control plane that uploaded stopped mid-way (never settled): an hour later, removed anyway.
    await store.db.run(
      "UPDATE releases SET created_at = ? WHERE id = ?",
      new Date(Date.now() - 2 * 3600_000).toISOString(),
      release.id,
    );
    expect(await pruner.pruneApp(app.id)).toEqual({ pruned: 0, removed: 1, failed: 0 });
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(0);
  });

  test("files that reappear under a release whose files were removed are counted, and removed again", async () => {
    const { store, artifacts, pruner, owner, app } = await setup();
    const release = await store.releases.create(app, owner, files(60), { actorType: "human", uploading: true });
    artifacts.put(release, 60);
    await store.releases.markUploadSettled(release.id, false);
    await store.releases.discard(release);
    expect(await pruner.pruneApp(app.id)).toMatchObject({ removed: 1 });
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(0);
    // A late write lands after the removal. Past the upload window, the next pass looks again.
    artifacts.put(release, 60);
    await store.db.run(
      "UPDATE releases SET created_at = ? WHERE id = ?",
      new Date(Date.now() - 2 * 3600_000).toISOString(),
      release.id,
    );
    // While it can't be removed, it counts.
    artifacts.failing = true;
    expect((await pruner.pruneAll()).failed).toBeGreaterThanOrEqual(1);
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(60);
    artifacts.failing = false;
    await pruner.pruneAll();
    expect(await artifacts.prefixBytes(`apps/${app.id}/`)).toBe(0);
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(0);
    const row = (await store.releases.get(app.id, release.id))!;
    expect(Number(row.artifacts_verified_at)).toBeGreaterThan(0);
    // Verified: not listed again.
    artifacts.put(release, 60);
    await pruner.pruneAll();
    expect(await artifacts.prefixBytes(`apps/${app.id}/`)).toBe(60);
  });

  test("an empty file written under a release whose files were removed is removed too before it's verified", async () => {
    const { store, artifacts, pruner, owner, app } = await setup();
    const release = await store.releases.create(app, owner, files(60), { actorType: "human", uploading: true });
    artifacts.put(release, 60);
    await store.releases.markUploadSettled(release.id, false);
    await store.releases.discard(release);
    expect(await pruner.pruneApp(app.id)).toMatchObject({ removed: 1 });
    // A late zero-byte object (an empty file of the aborted upload) lands after the removal.
    artifacts.put(release, 0);
    await store.db.run(
      "UPDATE releases SET created_at = ? WHERE id = ?",
      new Date(Date.now() - 2 * 3600_000).toISOString(),
      release.id,
    );
    expect(await pruner.pruneApp(app.id)).toEqual({ pruned: 0, removed: 1, failed: 0 });
    expect([...artifacts.objects.keys()].filter((k) => k.includes(release.id))).toEqual([]);
    const row = (await store.releases.get(app.id, release.id))!;
    expect(Number(row.artifacts_removed_at)).toBeGreaterThan(0);
    expect(Number(row.artifacts_verified_at)).toBeGreaterThan(0);
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(0);
  });

  test("the hourly pass finds an expired unpublished upload on an app with few releases", async () => {
    const { store, artifacts, pruner, owner, app, deploy } = await setup();
    await deploy();
    // An upload whose control plane stopped mid-way, over an hour ago: never settled, never published.
    const stuck = await store.releases.create(app, owner, files(30), { actorType: "human", uploading: true });
    artifacts.put(stuck, 30);
    await store.db.run(
      "UPDATE releases SET created_at = ? WHERE id = ?",
      new Date(Date.now() - 2 * 3600_000).toISOString(),
      stuck.id,
    );
    await pruner.pruneAll();
    expect(Number((await store.releases.get(app.id, stuck.id))!.artifacts_removed_at)).toBeGreaterThan(0);
    expect(await artifacts.prefixBytes(`apps/${app.id}/static/${stuck.id}/`)).toBe(0);
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(100);
  });

  test("a pruned release can't be rolled back to or go live", async () => {
    const { store, pruner, owner, app, deploy } = await setup();
    const releases: ReleaseRecord[] = [];
    for (let i = 0; i < 11; i++) releases.push(await deploy());
    await pruner.pruneApp(app.id);
    const pruned = (await store.releases.get(app.id, releases[0]!.id))!;
    expect(Number(pruned.pruned_at)).toBeGreaterThan(0);
    const current = (await store.apps.getById(app.id))!;
    const rollback = await store.releases.rollback(current, owner, "human", pruned.id).then(
      () => null,
      (e: DomainError) => e,
    );
    expect(rollback?.code).toBe("release_pruned");
    expect(rollback?.message).toContain("each app keeps its last 10 releases");
    const activated = await store.releases.activate(current, pruned, owner, "human", "rolled_back").then(
      () => null,
      (e: DomainError) => e,
    );
    expect(activated?.code).toBe("release_pruned");
    expect((await store.apps.getById(app.id))!.active_release_id).toBe(releases[10]!.id);
  });

  test("a release a build still uses is kept beyond the 10", async () => {
    const { store, pruner, owner, app, deploy } = await setup();
    const first = await store.releases.create(app, owner, files(10), { actorType: "human" });
    await store.builds.create(app.id, first.id);
    for (let i = 0; i < 11; i++) await deploy();
    await pruner.pruneApp(app.id);
    expect(Number((await store.releases.get(app.id, first.id))!.pruned_at)).toBe(0);
  });

  test("a deleted app keeps no releases: its storage goes once the pruner removed them", async () => {
    const { store, artifacts, pruner, owner, app, deploy } = await setup();
    await deploy();
    await deploy();
    await store.apps.delete(app.id, owner);
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(200);
    expect(await pruner.pruneApp(app.id)).toEqual({ pruned: 2, removed: 2, failed: 0 });
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(0);
    expect([...artifacts.objects.keys()].filter((k) => k.includes(app.id))).toEqual([]);
  });

  test("files that couldn't be removed keep counting, and are removed at the next pass", async () => {
    const { store, artifacts, pruner, owner, app, deploy } = await setup();
    for (let i = 0; i < 11; i++) await deploy();
    artifacts.failing = true;
    expect(await pruner.pruneApp(app.id)).toEqual({ pruned: 1, removed: 0, failed: 1 });
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(1100);
    expect(await store.releases.list(app.id)).toHaveLength(10);
    artifacts.failing = false;
    expect((await pruner.pruneAll()).removed).toBeGreaterThanOrEqual(1);
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(1000);
  });

  test("backfill: releases of unknown size get it from the bucket", async () => {
    const { store, pruner, owner, deploy } = await setup();
    const release = await deploy(undefined, 321);
    await store.db.run("UPDATE releases SET bytes = -1 WHERE id = ?", release.id);
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(0);
    const res = await pruner.backfillBytes();
    expect(res.measured).toBeGreaterThanOrEqual(1);
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(321);
  });

  test("pruning races activation without a pruned release ever going live", async () => {
    const { store, pruner, owner, app, deploy } = await setup();
    const releases: ReleaseRecord[] = [];
    for (let i = 0; i < 11; i++) releases.push(await deploy());
    // A rollback to the oldest release (about to be pruned) and a prune pass, at once.
    const current = (await store.apps.getById(app.id))!;
    await Promise.allSettled([
      store.releases.activate(current, releases[0]!, owner, "human", "rolled_back"),
      pruner.pruneApp(app.id),
    ]);
    const after = (await store.apps.getById(app.id))!;
    const live = (await store.releases.get(app.id, after.active_release_id))!;
    expect(Number(live.pruned_at)).toBe(0);
  });
}
