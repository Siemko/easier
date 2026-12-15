import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PostgresAdapter } from "../db/adapter.ts";
import { lockAppRow } from "./deploy-fence.ts";
import { ControlPlaneStore } from "./index.ts";

// Opt-in, like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

/**
 * A rename is refused while its app is held for review (#62). Two of the writers of a hold don't take the owner's lock:
 * an abuse report's insert (`AbuseStore.createReport`) and a built site's content flag (`Releases.setContentFlag`). They
 * serialize with a rename on the app's own row, which the rename locks before it reads the hold. Each case here runs
 * the two on two connections (two stores), in both orders.
 */
describe.skipIf(!databaseUrl)("renaming an app while a report or a flag lands on it, on Postgres", () => {
  let dir: string;
  let stores: [ControlPlaneStore, ControlPlaneStore];
  let monitor: SQL;
  beforeAll(async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    monitor = new SQL(databaseUrl!);
    dir = mkdtempSync(join(tmpdir(), "easier-pg-rename-held-"));
    const open = () => ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
    stores = [await open(), await open()];
  });
  afterAll(async () => {
    await monitor.close();
    await Promise.all(stores.map((s) => (s.db as PostgresAdapter).close()));
    rmSync(dir, { recursive: true, force: true });
  });

  let n = 0;
  const unique = (name: string) => `${name}-rh-${++n}-${Math.random().toString(36).slice(2, 6)}`;
  const files = { "index.html": new TextEncoder().encode("hi") };

  /** Waits until a backend of this database is blocked on a lock (the transaction under test, waiting for the holder). */
  async function waitUntilSomeoneWaits(): Promise<void> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const [row] = (await monitor.unsafe(
        "SELECT COUNT(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      )) as Array<{ n: number | string }>;
      if (Number(row?.n ?? 0) > 0) return;
      if (Date.now() > deadline) throw new Error("nothing waited for a lock");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async function fixture() {
    const [store] = stores;
    const alice = await store.users.upsert(`${unique("alice")}@acme.com`);
    const name = unique("held");
    const { app } = await store.apps.createOrGet(alice, name);
    return { alice, app, name };
  }

  test("a flag committed while the rename waits for the app's row: the rename is refused", async () => {
    const [store, other] = stores;
    const { alice, app, name } = await fixture();
    let started: Promise<unknown> | undefined;
    // A content flag's transaction (`Releases.setContentFlag`): the app's row, then the flag written on it. It holds
    // neither the owner's row nor the app domain's, so the rename gets past both and then queues on the app's row.
    await store.db.transaction(async (tx) => {
      await lockAppRow(tx, app.id);
      started = other.apps.rename(app.id, unique("escape"), alice);
      started.catch(() => {});
      await waitUntilSomeoneWaits();
      await tx.run("UPDATE apps SET content_flagged_at = ?, content_flag_summary = 'phishing' WHERE id = ?", Date.now(), app.id);
    });
    await expect(started!).rejects.toMatchObject({ code: "held_for_review", status: 409 });
    expect(await store.apps.getById(app.id)).toMatchObject({ slug: name });
  });

  test("a report inserted while the rename waits for the app's row: the rename is refused", async () => {
    const [store, other] = stores;
    const { alice, app, name } = await fixture();
    let started: Promise<unknown> | undefined;
    // A report's transaction (`AbuseStore.createReport`): the app's row shared, then the insert. It, too, holds nothing
    // of the owner's.
    await store.db.transaction(async (tx) => {
      await tx.get("SELECT 1 AS x FROM apps WHERE id = ? FOR SHARE", app.id);
      started = other.apps.rename(app.id, unique("escape"), alice);
      started.catch(() => {});
      await waitUntilSomeoneWaits();
      await tx.run(
        `INSERT INTO abuse_reports (id, app_id, reason, status, created_at) VALUES (?, ?, 'phishing', 'open', ?)`,
        unique("abr"),
        app.id,
        new Date().toISOString(),
      );
    });
    await expect(started!).rejects.toMatchObject({ code: "held_for_review", status: 409 });
    expect(await store.apps.getById(app.id)).toMatchObject({ slug: name });
  });

  test("the rename first, then a report: the rename goes through and the report lands on the app", async () => {
    const [store, other] = stores;
    const { alice, app } = await fixture();
    const to = unique("renamed");
    let report: Promise<{ id: string }> | undefined;
    await store.db.transaction(async (tx) => {
      await store.apps.rename(app.id, to, alice, tx);
      report = other.abuse.createReport({ app, source: "user", reason: "phishing", details: "fake sign-in" });
      report.catch(() => {});
      // The report waits for the rename to commit: it share-locks the app's row first.
      await waitUntilSomeoneWaits();
    });
    const created = await report!;
    expect(await store.apps.getById(app.id)).toMatchObject({ slug: to });
    expect(await store.abuse.getReport(created.id)).toMatchObject({ app_id: app.id, status: "open" });
    // From now on the report holds the app's (new) name.
    await expect(store.apps.rename(app.id, unique("again"), alice)).rejects.toMatchObject({ code: "held_for_review" });
  });

  test("the rename first, then a content flag: the rename goes through and the flag lands on the app", async () => {
    const [store, other] = stores;
    const { alice, app } = await fixture();
    const release = await store.releases.create(app, alice, files, { actorType: "human" });
    const to = unique("renamed");
    let flagged: Promise<boolean> | undefined;
    await store.db.transaction(async (tx) => {
      await store.apps.rename(app.id, to, alice, tx);
      flagged = other.releases.setContentFlag(release, { summary: "looks like phishing", fingerprint: "fp-rh" });
      flagged.catch(() => {});
      await waitUntilSomeoneWaits();
    });
    expect(await flagged!).toBe(true);
    const after = (await store.apps.getById(app.id))!;
    expect(after.slug).toBe(to);
    expect(after.content_flagged_at).toBeGreaterThan(0);
    await expect(store.apps.rename(app.id, unique("again"), alice)).rejects.toMatchObject({ code: "held_for_review" });
  });
});
