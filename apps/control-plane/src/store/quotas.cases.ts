/**
 * Quota cases shared by the SQLite (quotas.test.ts) and Postgres (quotas.pg.test.ts) suites: each limit at its
 * boundary, concurrent requests at the boundary (on Postgres through two stores, i.e. two connection pools), the
 * structured refusal, the usage report and the audited operator changes.
 */
import { expect, test } from "bun:test";
import type { DomainError } from "../errors.ts";
import { PLANS, type QuotaLimit, type QuotaOverrides } from "../plans.ts";
import { deployPrPreview } from "../routes/github-webhook.ts";
import { IapSseHub } from "../sse.ts";
import type { AppRecord, ControlPlaneStore, UserRecord } from "./index.ts";
import { pauseBefore, within } from "../testing/pause.ts";
import { isQuotaExceeded, Quotas } from "./quotas.ts";

export interface QuotaBackend {
  /** Two stores on one database (the same one twice on SQLite, whose connection serializes transactions). */
  readonly stores: readonly [ControlPlaneStore, ControlPlaneStore];
}

const bytes = (n: number) => new Uint8Array(n).fill(65);
const staticFiles = (n = 10) => ({ "index.html": bytes(n) });
const serverFiles = () => ({ "server.ts": new TextEncoder().encode("Bun.serve({ fetch: () => new Response('hi') })") });

async function refusal(promise: Promise<unknown>): Promise<DomainError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  if (!isQuotaExceeded(err)) throw new Error(`expected quota_exceeded, got ${err instanceof Error ? err.message : String(err)}`);
  return err;
}

function expectRefusal(err: DomainError, limit: QuotaLimit, status: number, used: number, max: number): void {
  expect(err.code).toBe("quota_exceeded");
  expect(err.status).toBe(status);
  expect(err.details).toMatchObject({ limit, used, max, plan: "free" });
  expect(err.message.length).toBeGreaterThan(20);
}

export function quotaCases(label: string, backend: () => QuotaBackend): void {
  let n = 0;
  const account = async (overrides: QuotaOverrides = {}, options: { readonly approvePublic?: boolean } = {}): Promise<UserRecord> => {
    const [store] = backend().stores;
    const user = await store.users.upsert(`${label}-${++n}-${Math.random().toString(36).slice(2, 6)}@acme.com`);
    if (Object.keys(overrides).length > 0) await store.quotas.setOverrides(user.id, overrides, "ops@easier.test", "test");
    if (options.approvePublic || overrides.public_apps !== undefined) {
      await store.abuse.approvePublicSharing(user.id, "ops@easier.test", "test");
    }
    return user;
  };
  const slug = (name: string) => `${name}-${label}-${++n}-${Math.random().toString(36).slice(2, 6)}`;
  let repo = 1000;
  /** A PR's preview of `parent`, opened and published (a release of `size` bytes). */
  const openPreview = async (store: ControlPlaneStore, owner: UserRecord, parent: AppRecord, size = 10) => {
    const key = { parentAppId: parent.id, repo: `github:${++repo}`, prNumber: 1 };
    const { generation } = await store.prPreviews.record(key, owner, { action: "opened", at: 1_000 });
    const claim = await store.prPreviews.claim(key, owner, slug("pr"), generation);
    if (claim.kind !== "ready") throw new Error(claim.kind);
    await store.releases.create(claim.app, owner, staticFiles(size), { actorType: "git" });
    return { key, app: claim.app };
  };

  test("new accounts are on the free plan; overrides replace single limits", async () => {
    const [store] = backend().stores;
    const user = await account();
    const free = await store.quotas.account(user.id);
    expect(free.plan).toBe("free");
    expect(free.limits).toEqual(PLANS.free.limits);
    expect(free.limits.build_minutes_per_month).toBe(300);
    expect(free.limits.previews).toBe(5);
    await store.quotas.setOverrides(user.id, { active_apps: 25 }, "ops@easier.test", "workshop");
    const raised = await store.quotas.account(user.id);
    expect(raised.limits.active_apps).toBe(25);
    expect(raised.limits.deploys_per_day).toBe(PLANS.free.limits.deploys_per_day);
    await store.quotas.setPlan(user.id, "internal", "ops@easier.test", "service account");
    expect((await store.quotas.account(user.id)).limits.deploys_per_day).toBe(PLANS.internal.limits.deploys_per_day);
    const audit = await store.audit.listAppLogs(`account:${user.id}`);
    expect(audit.map((e) => e.event_type).sort()).toEqual(["account.plan.changed", "account.quota_overrides.changed"]);
    expect(audit.every((e) => e.actor_email === "ops@easier.test" && e.actor_type === "operator")).toBe(true);
  });

  test("active apps: refused at the limit with 402; deleted apps don't count", async () => {
    const [store] = backend().stores;
    const user = await account({ active_apps: 2 });
    const a = (await store.apps.createOrGet(user, slug("a"))).app;
    await store.apps.createOrGet(user, slug("b"));
    expectRefusal(await refusal(store.apps.createOrGet(user, slug("c"))), "active_apps", 402, 2, 2);
    // An existing slug is no new app.
    expect((await store.apps.createOrGet(user, a.slug)).created).toBe(false);
    await store.apps.delete(a.id, user);
    expect((await store.apps.createOrGet(user, slug("c"))).created).toBe(true);
  });

  test("active apps: concurrent creates at the boundary never exceed the limit", async () => {
    const { stores } = backend();
    const user = await account({ active_apps: 3 });
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => stores[i % 2]!.apps.createOrGet(user, slug(`race${i}`))),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    for (const r of results) if (r.status === "rejected") expect(isQuotaExceeded(r.reason)).toBe(true);
    expect(await stores[0].quotas.activeApps(stores[0].db, user.id)).toBe(3);
  });

  test("active apps: a state change read before a delete never brings the app back (its slot may be reused)", async () => {
    const [store] = backend().stores;
    const user = await account({ active_apps: 1 });
    const { app } = await store.apps.createOrGet(user, slug("paused"));
    await store.apps.setState(app.id, "quarantined", user.email, "human");
    // A resume read the app (quarantined), then the owner deleted it and created another app in its slot.
    await store.apps.delete(app.id, user);
    await store.apps.createOrGet(user, slug("reused"));
    const resumed = await store.db
      .transaction((tx) => store.apps.setState(app.id, "active", user.email, "human", tx, ["quarantined"]))
      .then(
        () => null,
        (e: DomainError) => e,
      );
    expect(resumed?.code).toBe("app_not_found");
    expect((await store.apps.getById(app.id))!.state).toBe("deleted");
    expect(await store.quotas.activeApps(store.db, user.id)).toBe(1);
  });

  test("deploys per day: 429 with retry_after_s and a humanized time; releases older than 24 hours don't count", async () => {
    const [store] = backend().stores;
    const user = await account({ deploys_per_day: 2 });
    const { app } = await store.apps.createOrGet(user, slug("deploys"));
    const first = await store.releases.create(app, user, staticFiles(), { actorType: "human" });
    await store.releases.create(app, user, staticFiles(), { actorType: "agent" });
    const err = await refusal(store.releases.create(app, user, staticFiles(), { actorType: "git" }));
    expectRefusal(err, "deploys_per_day", 429, 2, 2);
    expect(Number(err.details?.["retry_after_s"])).toBeGreaterThan(23 * 3600);
    expect(err.message).toContain("You can deploy again in about 24 hours.");
    expect(err.message).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    // The refused release left nothing behind.
    expect(await store.releases.list(app.id)).toHaveLength(2);
    await store.db.run(
      "UPDATE releases SET created_at = ? WHERE id = ?",
      new Date(Date.now() - 25 * 3600_000).toISOString(),
      first.id,
    );
    await store.releases.create(app, user, staticFiles(), { actorType: "human" });
  });

  test("an editor deploying to someone else's app hears about the app's owner, not 'you'", async () => {
    const [store] = backend().stores;
    const owner = await account({ deploys_per_day: 0 });
    const editor = await account();
    const { app } = await store.apps.createOrGet(owner, slug("shared"));
    const err = await refusal(store.releases.create(app, editor, staticFiles(), { actorType: "human" }));
    expect(err.message).toStartWith("This app's owner deployed 0 times in the last 24 hours");
    expect(err.message).toContain("Deploys can resume again");
  });

  test("deploys per day: concurrent deploys of one account (several apps) never exceed the limit", async () => {
    const { stores } = backend();
    const user = await account({ deploys_per_day: 4 });
    const apps = [
      (await stores[0].apps.createOrGet(user, slug("d1"))).app,
      (await stores[0].apps.createOrGet(user, slug("d2"))).app,
    ];
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        stores[i % 2]!.releases.create(apps[i % 2]!, user, staticFiles(), { actorType: "human" }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(4);
    for (const r of results) if (r.status === "rejected") expect(isQuotaExceeded(r.reason)).toBe(true);
  });

  test("storage: a release that would go over is refused; a deleted app's releases count until they're removed", async () => {
    const [store] = backend().stores;
    const user = await account({ storage_bytes: 250 });
    const { app } = await store.apps.createOrGet(user, slug("storage"));
    const release = await store.releases.create(app, user, staticFiles(100), { actorType: "human" });
    expect(Number(release.bytes)).toBe(100);
    await store.releases.create(app, user, staticFiles(100), { actorType: "human" });
    const err = await refusal(store.releases.create(app, user, staticFiles(100), { actorType: "human" }));
    expectRefusal(err, "storage_bytes", 402, 200, 250);
    expect(err.details?.["requested"]).toBe(100);
    // Deleting the app doesn't free its storage by itself: its files are still there until the pruner removes them.
    await store.apps.delete(app.id, user);
    expect(await store.quotas.storageBytes(store.db, user.id)).toBe(200);
    const other = (await store.apps.createOrGet(user, slug("storage2"))).app;
    await refusal(store.releases.create(other, user, staticFiles(100), { actorType: "human" }));
  });

  test("storage: releases of unknown size (from before sizes were recorded) count 0", async () => {
    const [store] = backend().stores;
    const user = await account();
    const { app } = await store.apps.createOrGet(user, slug("legacy"));
    const release = await store.releases.create(app, user, staticFiles(100), { actorType: "human" });
    await store.db.run("UPDATE releases SET bytes = -1 WHERE id = ?", release.id);
    expect(await store.quotas.storageBytes(store.db, user.id)).toBe(0);
  });

  test("storage: concurrent releases at the boundary never exceed the limit", async () => {
    const { stores } = backend();
    const user = await account({ storage_bytes: 250 });
    const { app } = await stores[0].apps.createOrGet(user, slug("storage-race"));
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => stores[i % 2]!.releases.create(app, user, staticFiles(100), { actorType: "human" })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(await stores[0].quotas.storageBytes(stores[0].db, user.id)).toBe(200);
  });

  test("build minutes: a finished build counts its build time, a running one at least its 10-minute reservation", async () => {
    const [store] = backend().stores;
    const user = await account({ build_minutes_per_month: 25 });
    const { app } = await store.apps.createOrGet(user, slug("builds"));
    const now = Date.now();
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
    // A finished build of 3 minutes (image ready, then deployed).
    const done = await store.releases.create(app, user, serverFiles(), { actorType: "human" });
    await store.builds.create(app.id, done.id);
    await store.db.run(
      "UPDATE release_builds SET status = 'succeeded', created_at = ?, built_at = ?, finished_at = ? WHERE release_id = ?",
      iso(10 * 60_000),
      iso(7 * 60_000),
      iso(2 * 60_000),
      done.id,
    );
    expect(await store.quotas.buildMinutes(store.db, user.id, now)).toBe(3);
    // Building for 2 minutes: counts its 10-minute reservation.
    const running = await store.releases.create(app, user, serverFiles(), { actorType: "human" });
    await store.builds.create(app.id, running.id);
    await store.db.run("UPDATE release_builds SET status = 'building', created_at = ? WHERE release_id = ?", iso(2 * 60_000), running.id);
    expect(await store.quotas.buildMinutes(store.db, user.id, now)).toBe(13);

    // 13 used + 10 reserved for the next build ≤ 25: admitted; then 23 + 10 > 25: refused.
    await store.releases.create(app, user, serverFiles(), { actorType: "human" });
    const err = await refusal(store.releases.create(app, user, serverFiles(), { actorType: "human" }));
    expect(err.details).toMatchObject({ limit: "build_minutes_per_month", used: 23, max: 25, plan: "free", reservation: 10 });
    expect(err.status).toBe(402);
    expect(err.message).toContain("build minutes reset in");
    // Static deploys need no build minutes.
    await store.releases.create(app, user, staticFiles(), { actorType: "human" });
  });

  test("build minutes: concurrent server deploys reserve minutes, so together they stay within the month's", async () => {
    const { stores } = backend();
    const user = await account({ build_minutes_per_month: 25 });
    const { app } = await stores[0].apps.createOrGet(user, slug("builds-race"));
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => stores[i % 2]!.releases.create(app, user, serverFiles(), { actorType: "human" })),
    );
    // Each admitted one reserves 10 of the 25 minutes.
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    for (const r of results) if (r.status === "rejected") expect(isQuotaExceeded(r.reason)).toBe(true);
  });

  test("build minutes: a build running over midnight UTC on the 1st counts in each month for its part", async () => {
    const [store] = backend().stores;
    const user = await account();
    const { app } = await store.apps.createOrGet(user, slug("midnight"));
    const release = await store.releases.create(app, user, serverFiles(), { actorType: "human" });
    await store.builds.create(app.id, release.id);
    const start = Date.UTC(2026, 11, 31, 23, 55);
    await store.db.run("UPDATE releases SET created_at = ? WHERE id = ?", new Date(start).toISOString(), release.id);
    await store.db.run(
      "UPDATE release_builds SET status = 'succeeded', created_at = ?, built_at = ?, finished_at = ? WHERE release_id = ?",
      new Date(start).toISOString(),
      new Date(start + 7 * 60_000).toISOString(),
      new Date(start + 9 * 60_000).toISOString(),
      release.id,
    );
    expect(await store.quotas.buildMinutes(store.db, user.id, Date.UTC(2026, 11, 31, 23, 59, 59))).toBe(5);
    expect(await store.quotas.buildMinutes(store.db, user.id, Date.UTC(2027, 0, 1, 0, 30))).toBe(2);
    expect(await store.quotas.buildMinutes(store.db, user.id, Date.UTC(2027, 1, 1, 0, 30))).toBe(0);
  });

  test("build minutes: admission near midnight on the 1st splits its reservation between the two months", async () => {
    const [store] = backend().stores;
    // The setup's own server releases are admitted at today's time: a high limit until the checks.
    const user = await account({ build_minutes_per_month: 1_000 });
    const limit = () => store.quotas.setOverrides(user.id, { build_minutes_per_month: 20 }, "ops@easier.test", "test");
    const { app } = await store.apps.createOrGet(user, slug("split"));
    const build = async (start: number, minutes: number) => {
      const release = await store.releases.create(app, user, serverFiles(), { actorType: "human" });
      await store.builds.create(app.id, release.id);
      await store.db.run("UPDATE releases SET created_at = ? WHERE id = ?", new Date(start).toISOString(), release.id);
      await store.db.run(
        "UPDATE release_builds SET status = 'succeeded', created_at = ?, built_at = ?, finished_at = ? WHERE release_id = ?",
        new Date(start).toISOString(),
        new Date(start + minutes * 60_000).toISOString(),
        new Date(start + minutes * 60_000).toISOString(),
        release.id,
      );
    };
    // 11 of 20 minutes used in December; at 23:59 a build's 10-minute reservation is 1 minute in December, 9 in January.
    await build(Date.UTC(2026, 11, 31, 12, 0), 11);
    await limit();
    const at2359 = new Quotas(store.db, store.audit, () => Date.UTC(2026, 11, 31, 23, 59));
    await at2359.assertCanDeploy(store.db, user.id, { bytes: 1, needsBuild: true });
    // January already has 12 minutes (12 + 9 > 20): refused, about January.
    await store.quotas.setOverrides(user.id, { build_minutes_per_month: 1_000 }, "ops@easier.test", "test");
    await build(Date.UTC(2027, 0, 1, 0, 30), 12);
    await limit();
    const err = await refusal(at2359.assertCanDeploy(store.db, user.id, { bytes: 1, needsBuild: true }));
    expect(err.details).toMatchObject({ limit: "build_minutes_per_month", used: 12, max: 20, month: "2027-01" });
    expect(err.message).toContain("of next month (from 2027-01-01)");
    // Earlier in the day the whole reservation is in December: 11 + 10 > 20, refused about December.
    const at2300 = new Quotas(store.db, store.audit, () => Date.UTC(2026, 11, 31, 23, 0));
    const december = await refusal(at2300.assertCanDeploy(store.db, user.id, { bytes: 1, needsBuild: true }));
    expect(december.details).toMatchObject({ used: 11, max: 20, month: "2026-12" });
  });

  test("public apps: making one more public is refused; other visibilities don't count", async () => {
    const [store] = backend().stores;
    const user = await account({ public_apps: 1 });
    const a = (await store.apps.createOrGet(user, slug("pub-a"))).app;
    const b = (await store.apps.createOrGet(user, slug("pub-b"))).app;
    await store.apps.updateSharing(a.id, user, { visibility: "public" });
    // Already public: setting it again is no new public app.
    await store.apps.updateSharing(a.id, user, { visibility: "public" });
    await store.apps.updateSharing(b.id, user, { visibility: "org" });
    expectRefusal(await refusal(store.apps.updateSharing(b.id, user, { visibility: "public" })), "public_apps", 402, 1, 1);
    expect((await store.apps.getById(b.id))!.visibility).toBe("org");
    await store.apps.updateSharing(a.id, user, { visibility: "restricted" });
    await store.apps.updateSharing(b.id, user, { visibility: "public" });
  });

  test("public apps: a preview mirroring its public parent is free; one made public on its own before #24 counts", async () => {
    const [store] = backend().stores;
    const user = await account({ public_apps: 2 });
    const pub = (await store.apps.createOrGet(user, slug("pub-parent"))).app;
    await store.apps.updateSharing(pub.id, user, { visibility: "public" });
    const mirrored = await openPreview(store, user, pub);
    await store.apps.copyAclToPreview(pub.id, mirrored.app.id);
    expect((await store.apps.getById(mirrored.app.id))!.visibility).toBe("public");
    expect(await store.quotas.publicApps(store.db, user.id)).toBe(1);

    // A private parent's preview can't be made public on its own any more (preview_follows_parent); one made public
    // before that is a public app like any other.
    const priv = (await store.apps.createOrGet(user, slug("priv-parent"))).app;
    const own = await openPreview(store, user, priv);
    await expect(store.apps.updateSharing(own.app.id, user, { visibility: "public" })).rejects.toMatchObject({
      code: "preview_follows_parent",
    });
    await store.db.run("UPDATE apps SET visibility = 'public' WHERE id = ?", own.app.id);
    expect(await store.quotas.publicApps(store.db, user.id)).toBe(2);
  });

  test("public apps: concurrent changes at the boundary never exceed the limit", async () => {
    const { stores } = backend();
    const user = await account({ public_apps: 2 });
    const apps = [];
    for (let i = 0; i < 5; i++) apps.push((await stores[0].apps.createOrGet(user, slug(`pub-race${i}`))).app);
    const results = await Promise.allSettled(
      apps.map((app, i) => stores[i % 2]!.apps.updateSharing(app.id, user, { visibility: "public" })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(await stores[0].quotas.publicApps(stores[0].db, user.id)).toBe(2);
  });

  test("public apps: re-making an already public app public can't race a slot freed and reused meanwhile", async () => {
    const { stores } = backend();
    const user = await account({ public_apps: 1 });
    const a = (await stores[0].apps.createOrGet(user, slug("race-a"))).app;
    const b = (await stores[0].apps.createOrGet(user, slug("race-b"))).app;
    await stores[0].apps.updateSharing(a.id, user, { visibility: "public" });
    // Forced order: "a" (already public) is made public again and stops right before its write; meanwhile "a" is made
    // private and "b" public (each runs, or waits for the paused request's lock); then the paused write goes ahead.
    const pause = pauseBefore(stores[0], (sql) => sql.startsWith("UPDATE apps SET visibility = ? WHERE id = ?"));
    try {
      const again = stores[0].apps.updateSharing(a.id, user, { visibility: "public" });
      await pause.reached;
      const narrow = stores[1].apps.updateSharing(a.id, user, { visibility: "restricted" });
      await within(narrow);
      const other = stores[1].apps.updateSharing(b.id, user, { visibility: "public" });
      await within(other);
      pause.release();
      await Promise.allSettled([again, narrow, other]);
    } finally {
      pause.restore();
    }
    expect(await stores[0].quotas.publicApps(stores[0].db, user.id)).toBeLessThanOrEqual(1);
  });

  test("public apps: narrowing a public parent narrows its previews with it, so they never count over the cap", async () => {
    const [store] = backend().stores;
    const user = await account({ public_apps: 1 });
    const parent = (await store.apps.createOrGet(user, slug("narrow-parent"))).app;
    await store.apps.updateSharing(parent.id, user, { visibility: "public" });
    const preview = await openPreview(store, user, parent);
    await store.apps.copyAclToPreview(parent.id, preview.app.id);
    expect((await store.apps.getById(preview.app.id))!.visibility).toBe("public");

    await store.apps.updateSharing(parent.id, user, { visibility: "org" });
    expect((await store.apps.getById(preview.app.id))!.visibility).toBe("org");
    expect(await store.quotas.publicApps(store.db, user.id)).toBe(0);
    const audit = (await store.audit.listAppLogs(preview.app.id)).find((e) => e.message.includes("with its parent"));
    expect(audit?.message).toBe(`Narrowed to org with its parent app ${parent.slug}`);
    // The IAPs hear of it with the change.
    const events = await store.db.all<{ event_json: string }>("SELECT event_json FROM iap_events");
    expect(
      events.some((e) => {
        const event = JSON.parse(e.event_json) as { type: string; acl?: { app_id: string; visibility: string } };
        return event.type === "acl.upsert" && event.acl?.app_id === preview.app.id && event.acl.visibility === "org";
      }),
    ).toBe(true);
    // The slot is free for another app.
    const other = (await store.apps.createOrGet(user, slug("narrow-other"))).app;
    await store.apps.updateSharing(other.id, user, { visibility: "public" });
    expect(await store.quotas.publicApps(store.db, user.id)).toBe(1);

    // Deleting a public parent makes its previews private too.
    await store.apps.updateSharing(other.id, user, { visibility: "restricted" });
    await store.apps.updateSharing(parent.id, user, { visibility: "public" });
    await store.apps.copyAclToPreview(parent.id, preview.app.id);
    await store.apps.delete(parent.id, user);
    expect((await store.apps.getById(preview.app.id))!.visibility).toBe("restricted");
    expect(await store.quotas.publicApps(store.db, user.id)).toBe(0);
  });

  test("public apps: a reopened PR's preview comes back with its parent's sharing as it is now", async () => {
    const [store] = backend().stores;
    const user = await account({ public_apps: 1 });
    const parent = (await store.apps.createOrGet(user, slug("reopen-parent"))).app;
    await store.apps.updateSharing(parent.id, user, { visibility: "public" });
    const key = { parentAppId: parent.id, repo: `github:${++repo}`, prNumber: 9 };
    let at = 1_000;
    const opened = await store.prPreviews.record(key, user, { action: "opened", at: (at += 1000) });
    const claim = await store.prPreviews.claim(key, user, slug("pr-9"), opened.generation);
    if (claim.kind !== "ready") throw new Error(claim.kind);
    await store.apps.copyAclToPreview(parent.id, claim.app.id);
    expect((await store.apps.getById(claim.app.id))!.visibility).toBe("public");
    // The PR closes (its preview deleted while public), the parent goes private, another app takes the public slot.
    await store.prPreviews.record(key, user, { action: "closed", at: (at += 1000) });
    await store.apps.updateSharing(parent.id, user, { visibility: "restricted" });
    const other = (await store.apps.createOrGet(user, slug("reopen-other"))).app;
    await store.apps.updateSharing(other.id, user, { visibility: "public" });
    // Reopened: restored private, like its parent.
    const reopened = await store.prPreviews.record(key, user, { action: "reopened", at: (at += 1000) });
    const restored = await store.prPreviews.claim(key, user, "unused", reopened.generation);
    expect(restored.kind).toBe("ready");
    expect((await store.apps.getById(claim.app.id))!.visibility).toBe("restricted");
    expect(await store.quotas.publicApps(store.db, user.id)).toBe(1);
  });

  test("public apps: a preview copying its parent's visibility can't race the parent being narrowed", async () => {
    const { stores } = backend();
    const user = await account({ public_apps: 1 });
    const parent = (await stores[0].apps.createOrGet(user, slug("copy-parent"))).app;
    // The preview predates the parent going public (a widening reaches it at its next deploy's copy).
    const preview = await openPreview(stores[0], user, parent);
    await stores[0].apps.updateSharing(parent.id, user, { visibility: "public" });
    const other = (await stores[0].apps.createOrGet(user, slug("copy-other"))).app;
    // Forced order: the copy read the parent (public) and stops right before writing the preview's visibility;
    // meanwhile the parent goes private and another app public; then the copy writes.
    const pause = pauseBefore(stores[0], (sql) =>
      sql.startsWith("UPDATE apps SET visibility = ?, acl_epoch = acl_epoch + 1 WHERE id = ?"),
    );
    try {
      const copy = stores[0].apps.copyAclToPreview(parent.id, preview.app.id);
      await pause.reached;
      const narrow = stores[1].apps.updateSharing(parent.id, user, { visibility: "restricted" });
      await within(narrow);
      const widen = stores[1].apps.updateSharing(other.id, user, { visibility: "public" });
      await within(widen);
      pause.release();
      await Promise.allSettled([copy, narrow, widen]);
    } finally {
      pause.restore();
    }
    expect(await stores[0].quotas.publicApps(stores[0].db, user.id)).toBeLessThanOrEqual(1);
  });

  test("public apps: an approval refused for the limit stays pending, atomically with the check", async () => {
    const { stores } = backend();
    const user = await account({ public_apps: 1 });
    const apps = [
      (await stores[0].apps.createOrGet(user, slug("apr-a"))).app,
      (await stores[0].apps.createOrGet(user, slug("apr-b"))).app,
    ];
    const approvals = await Promise.all(apps.map((app) => stores[0].approvals.createShareWiden(app, user, "public")));
    const results = await Promise.allSettled(
      approvals.map((apr, i) => stores[i % 2]!.approvals.decide(apr.id, user, "approved")),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const statuses = await Promise.all(
      approvals.map((apr) =>
        stores[0].db.get<{ status: string }>("SELECT status FROM approval_requests WHERE id = ?", apr.id),
      ),
    );
    expect(statuses.map((s) => s?.status).sort()).toEqual(["approved", "pending"]);
    expect(await stores[0].quotas.publicApps(stores[0].db, user.id)).toBe(1);
  });

  test("awake database apps: the owner's cap comes from their plan, under the deployment's optional ceiling", async () => {
    const { stores } = backend();
    const [store] = stores;
    const user = await account({ awake_containers: 2 });
    const apps = [];
    for (let i = 0; i < 5; i++) apps.push((await store.apps.createOrGet(user, slug(`ctr${i}`))).app);
    const limits = { perEnvironment: 25 };
    const results = await Promise.all(
      apps.map((app, i) => stores[i % 2]!.containerServices.reserveCapacity(app.id, app.env_id, app.owner_email, limits, Date.now())),
    );
    expect(results.filter((r) => r.reserved)).toHaveLength(2);
    expect(results.find((r) => !r.reserved)).toEqual({ reserved: false, reason: "owner", used: 2, max: 2, plan: "free" });
    expect(await store.quotas.awakeContainers(store.db, user.email)).toBe(2);
    // The deployment-wide ceiling (EASIER_CONTAINER_CAP_PER_OWNER) applies on top of a larger plan cap.
    const ceiling = await account({ awake_containers: 10 });
    const capped = (await store.apps.createOrGet(ceiling, slug("ceil"))).app;
    const second = (await store.apps.createOrGet(ceiling, slug("ceil2"))).app;
    expect((await store.containerServices.reserveCapacity(capped.id, capped.env_id, ceiling.email, { perEnvironment: 25, perOwner: 1 }, Date.now())).reserved).toBe(true);
    expect(await store.containerServices.reserveCapacity(second.id, second.env_id, ceiling.email, { perEnvironment: 25, perOwner: 1 }, Date.now())).toMatchObject({ reserved: false, reason: "owner", max: 1 });
  });

  test("awake database apps: the owner's cap spans environments", async () => {
    const { stores } = backend();
    const user = await account({ awake_containers: 1 });
    const apps = [];
    for (const env of ["env-a", "env-b"]) {
      const { app } = await stores[0].apps.createOrGet(user, slug(env));
      await stores[0].db.run("UPDATE apps SET env_id = ? WHERE id = ?", `${env}-${label}-${n}`, app.id);
      apps.push((await stores[0].apps.getById(app.id))!);
    }
    const results = await Promise.all(
      apps.map((app, i) =>
        stores[i]!.containerServices.reserveCapacity(app.id, app.env_id, app.owner_email, { perEnvironment: 25 }, Date.now()),
      ),
    );
    expect(results.filter((r) => r.reserved)).toHaveLength(1);
    expect(await stores[0].quotas.awakeContainers(stores[0].db, user.email)).toBe(1);
  });

  test("previews: their own allowance, not active apps; a reopen restores one only within it", async () => {
    const [store] = backend().stores;
    const user = await account({ active_apps: 1, previews: 1 });
    const parent = (await store.apps.createOrGet(user, slug("parent"))).app;
    let at = 1_000;
    const key = (prNumber: number) => ({ parentAppId: parent.id, repo: `github:${++repo}`, prNumber });
    const k1 = key(1);
    const opened = await store.prPreviews.record(k1, user, { action: "opened", at: (at += 1000) });
    // The owner's only active app is the parent: a preview still fits (it isn't an active app).
    expect((await store.prPreviews.claim(k1, user, slug("pr-1"), opened.generation)).kind).toBe("ready");
    expect(await store.quotas.activeApps(store.db, user.id)).toBe(1);
    expect(await store.quotas.openPreviews(store.db, user.id)).toBe(1);
    const k2 = key(2);
    const second = await store.prPreviews.record(k2, user, { action: "opened", at: (at += 1000) });
    expectRefusal(await refusal(store.prPreviews.claim(k2, user, slug("pr-2"), second.generation)), "previews", 402, 1, 1);

    // PR 1 closes (its preview goes), PR 2's preview takes the slot, and PR 1 reopens: not restored.
    await store.prPreviews.record(k1, user, { action: "closed", at: (at += 1000) });
    const retry = await store.prPreviews.record(k2, user, { action: "synchronize", at: (at += 1000) });
    expect((await store.prPreviews.claim(k2, user, slug("pr-2"), retry.generation)).kind).toBe("ready");
    const reopened = await store.prPreviews.record(k1, user, { action: "reopened", at: (at += 1000) });
    expectRefusal(await refusal(store.prPreviews.claim(k1, user, "unused", reopened.generation)), "previews", 402, 1, 1);
  });

  test("previews: a deploy that isn't admitted never creates or restores the preview", async () => {
    const [store] = backend().stores;
    const sse = new IapSseHub(store.db);
    const user = await account({ deploys_per_day: 1 });
    const parent = (await store.apps.createOrGet(user, slug("hook-parent"))).app;
    await store.releases.create(parent, user, staticFiles(), { actorType: "human" });
    const key = { parentAppId: parent.id, repo: `github:${++repo}`, prNumber: 3 };
    const { generation } = await store.prPreviews.record(key, user, { action: "opened", at: 1_000 });
    const publish = async (app: AppRecord, owner: UserRecord) => {
      await store.releases.create(app, owner, staticFiles(), { actorType: "git" });
    };
    const before = (await store.apps.listForUser(user)).length;
    await refusal(deployPrPreview({ store, sse }, parent, key, generation, publish, { bytes: 10, needsBuild: false }));
    expect((await store.apps.listForUser(user)).length).toBe(before);
    expect(await store.quotas.openPreviews(store.db, user.id)).toBe(0);
  });

  test("previews: an older job's refused publish never undoes a preview a newer event's job published", async () => {
    const [store] = backend().stores;
    const sse = new IapSseHub(store.db);
    const user = await account({ deploys_per_day: 1 });
    const parent = (await store.apps.createOrGet(user, slug("gen-parent"))).app;
    const key = { parentAppId: parent.id, repo: `github:${++repo}`, prNumber: 5 };
    const first = await store.prPreviews.record(key, user, { action: "opened", at: 1_000 });
    // The first event's job creates the preview, then stops before publishing.
    let resume!: () => void;
    let stopped!: () => void;
    const paused = new Promise<void>((r) => (stopped = r));
    const gate = new Promise<void>((r) => (resume = r));
    const older = deployPrPreview(
      { store, sse },
      parent,
      key,
      first.generation,
      async (app, owner) => {
        stopped();
        await gate;
        await store.releases.create(app, owner, staticFiles(), { actorType: "git" });
      },
      { bytes: 10, needsBuild: false },
    );
    await paused;
    // A newer event's job publishes into it (the day's last deploy); then the older one is refused.
    const second = await store.prPreviews.record(key, user, { action: "synchronize", at: 2_000 });
    expect(
      await deployPrPreview({ store, sse }, parent, key, second.generation, async (app, owner) => {
        await store.releases.create(app, owner, staticFiles(), { actorType: "git" });
      }),
    ).toBe("published");
    resume();
    await refusal(older);
    const preview = (await store.apps.getBySlug(`pr-5-${parent.slug}`))!;
    expect(preview.state).toBe("active");
    expect(await store.releases.list(preview.id)).toHaveLength(1);
  });

  test("previews: a preview added for a deploy that is then refused anyway is deleted again, and can come back", async () => {
    const [store] = backend().stores;
    const sse = new IapSseHub(store.db);
    const user = await account({ deploys_per_day: 1 });
    const parent = (await store.apps.createOrGet(user, slug("undo-parent"))).app;
    const key = { parentAppId: parent.id, repo: `github:${++repo}`, prNumber: 4 };
    const { generation } = await store.prPreviews.record(key, user, { action: "opened", at: 1_000 });
    // Admitted, but a concurrent deploy takes the last daily deploy before this one publishes.
    const publish = async (app: AppRecord, owner: UserRecord) => {
      await store.releases.create(parent, owner, staticFiles(), { actorType: "human" });
      await store.releases.create(app, owner, staticFiles(), { actorType: "git" });
    };
    await refusal(deployPrPreview({ store, sse }, parent, key, generation, publish, { bytes: 10, needsBuild: false }));
    expect(await store.quotas.openPreviews(store.db, user.id)).toBe(0);
    const row = await store.db.get<{ deleted_by_close: number | string }>(
      "SELECT deleted_by_close FROM pr_previews WHERE parent_app_id = ? AND repo = ?",
      key.parentAppId,
      key.repo,
    );
    expect(Number(row?.deleted_by_close)).toBe(1);
  });

  test("the usage report has every limit's used and max", async () => {
    const [store] = backend().stores;
    const user = await account({ deploys_per_day: 7 }, { approvePublic: true });
    const { app } = await store.apps.createOrGet(user, slug("usage"));
    await store.releases.create(app, user, staticFiles(1234), { actorType: "human" });
    await store.apps.updateSharing(app.id, user, { visibility: "public" });
    const usage = await store.quotas.usage(user.id);
    expect(usage.plan).toEqual({ id: "free", name: "Free" });
    const by = Object.fromEntries(usage.limits.map((l) => [l.name, l]));
    expect(Object.keys(by)).toEqual([
      "active_apps",
      "deploys_per_day",
      "build_minutes_per_month",
      "storage_bytes",
      "public_apps",
      "awake_containers",
      "previews",
      "always_on_apps",
      "scheduled_crons",
    ]);
    expect(by["active_apps"]).toMatchObject({ used: 1, max: 10, overridden: false });
    expect(by["deploys_per_day"]).toMatchObject({ used: 1, max: 7, overridden: true, window: "rolling_24h" });
    expect(typeof by["deploys_per_day"]!.resets_at).toBe("string");
    expect(by["storage_bytes"]).toMatchObject({ used: 1234, unit: "bytes" });
    expect(by["public_apps"]).toMatchObject({ used: 1, max: 3 });
    expect(by["build_minutes_per_month"]).toMatchObject({ used: 0, max: 300, window: "calendar_month" });
    expect(by["awake_containers"]).toMatchObject({ used: 0, max: 3, label: "Database apps awake at once" });
    expect(by["previews"]).toMatchObject({ used: 0, max: 5 });
    expect(by["always_on_apps"]).toMatchObject({ used: 0, max: 0, label: "Always-on apps" });
    expect(usage.upgrade_url).toBe("https://github.com/Siemko/easier/issues/new?template=limit-increase.yml");
    // Billing off and never subscribed: no billing block, no upgrade to Pro.
    expect(usage.billing).toBeUndefined();
    expect(usage.upgrade_plan).toBeUndefined();
  });

  /** A live release of `app` with `count` crons (each every `everyMinutes`), as a deploy would check and activate it. */
  const deployCrons = async (store: ControlPlaneStore, user: UserRecord, app: AppRecord, count: number, everyMinutes = 60) => {
    const crons = Array.from({ length: count }, (_, i) => ({
      name: `job-${i}`,
      schedule: `rate(${everyMinutes} minutes)`,
      path: `/__cron/job-${i}`,
    }));
    const release = await store.releases.create(app, user, staticFiles(), {
      actorType: "human",
      manifest: { runtime: "auto", crons } as never,
      crons: { count, shortestMinutes: count ? everyMinutes : null },
    });
    return store.releases.activate(app, release, user, "human", "deployed");
  };

  test("scheduled crons: each runs at most every cron_min_interval_minutes (402, used = the interval asked for)", async () => {
    const [store] = backend().stores;
    const user = await account();
    const { app } = await store.apps.createOrGet(user, slug("often"));
    const err = await refusal(deployCrons(store, user, app, 1, 5));
    expectRefusal(err, "cron_min_interval_minutes", 402, 5, 15);
    expect(err.details).toMatchObject({ requested: 5 });
    expect(err.message).toContain("every 15 minutes");
    expect(await store.releases.list(app.id)).toHaveLength(0);
    await deployCrons(store, user, app, 1, 15);
  });

  test("scheduled crons: counted across the owner's live apps; a redeploy replaces its own; previews don't count", async () => {
    const [store] = backend().stores;
    const user = await account();
    const a = (await store.apps.createOrGet(user, slug("crons-a"))).app;
    const b = (await store.apps.createOrGet(user, slug("crons-b"))).app;
    await deployCrons(store, user, a, 3);
    // Redeploying a: its own 3 crons are replaced, not added.
    await deployCrons(store, user, a, 3);
    const err = await refusal(deployCrons(store, user, b, 3));
    expectRefusal(err, "scheduled_crons", 402, 3, 5);
    expect(err.details).toMatchObject({ requested: 3 });
    await deployCrons(store, user, b, 2);
    expect(await store.quotas.scheduledCrons(store.db, user.id)).toBe(5);
    const usage = await store.quotas.usage(user.id);
    expect(usage.limits.find((l) => l.name === "scheduled_crons")).toMatchObject({ used: 5, max: 5 });
    // The floor isn't usage.
    expect(usage.limits.some((l) => l.name === "cron_min_interval_minutes")).toBe(false);
    // A pull request's preview runs no crons on schedule: nothing is checked or counted for it.
    const { app: preview } = await openPreview(store, user, a);
    await deployCrons(store, user, preview, 4, 1);
    expect(await store.quotas.scheduledCrons(store.db, user.id)).toBe(5);
    // A deleted app's crons free their slots.
    await store.apps.delete(a.id, user);
    await deployCrons(store, user, b, 5);
  });

  test("scheduled crons: an operator override lowers the floor for one account", async () => {
    const [store] = backend().stores;
    const user = await account({ cron_min_interval_minutes: 1, scheduled_crons: 20 });
    const { app } = await store.apps.createOrGet(user, slug("ops-crons"));
    await deployCrons(store, user, app, 20, 1);
  });
}
