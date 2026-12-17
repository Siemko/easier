/**
 * IAP sync consistency (issues #19 and #22). Cases shared by the SQLite (iap-sync.test.ts) and Postgres
 * (iap-sync.pg.test.ts) suites; on Postgres the races run through two stores (two connection pools).
 */
import { expect, test } from "bun:test";
import type { IapSyncEvent } from "@easier/schema";
import { syncSmokeAccount, SMOKE_APP_SLUG } from "../smoke-account.ts";
import { appendOutboxEvent, IapSseHub } from "../sse.ts";
import { failInTransactions, outboxEvent, outboxInsert, pauseBefore, within } from "../testing/pause.ts";
import type { ControlPlaneStore, UserRecord } from "./index.ts";

export interface IapSyncBackend {
  /** Two stores on one database (the same one twice on SQLite, whose connection serializes transactions). */
  readonly stores: readonly [ControlPlaneStore, ControlPlaneStore];
}

export function iapSyncCases(label: string, backend: () => IapSyncBackend): void {
  let n = 0;
  const unique = (name: string) => `${name}-${label}-${++n}-${Math.random().toString(36).slice(2, 6)}`;
  const email = (name: string) => `${unique(name)}@acme.com`;
  const owner = (store: ControlPlaneStore): Promise<UserRecord> => store.users.upsert(email("owner"));

  /** The snapshot's statement reading the environment's grants (after the apps). */
  const snapshotGrants = (sql: string) => sql.includes("FROM app_acl_grants g");

  const aclEvents = async (store: ControlPlaneStore, appId: string) =>
    (await store.db.all<{ event_json: string }>("SELECT event_json FROM iap_events ORDER BY seq"))
      .map((r) => JSON.parse(r.event_json) as IapSyncEvent)
      .flatMap((e) => (e.type === "acl.upsert" && e.acl.app_id === appId ? [e.acl] : []));

  test("a snapshot pairs each app's ACL epoch with its grants of the same moment, whatever commits meanwhile", async () => {
    const { stores } = backend();
    const user = await owner(stores[0]);
    const bob = email("bob");
    const app = (await stores[0].apps.createOrGet(user, unique("snap"))).app;
    const gone = (await stores[0].apps.createOrGet(user, unique("snap-gone"))).app;
    // Forced order: the snapshot read the apps and stops right before reading their grants; meanwhile bob is granted
    // the app and the other app is deleted; then the snapshot reads on.
    const pause = pauseBefore(stores[0], snapshotGrants);
    let changedFirst = false;
    let snapshot!: Awaited<ReturnType<ControlPlaneStore["dataplane"]["snapshot"]>>;
    try {
      const reading = stores[0].dataplane.snapshot(app.env_id);
      await pause.reached;
      const changes = (async () => {
        await stores[1].apps.updateSharing(app.id, user, { upsertGrant: { email: bob, role: "user" } });
        await stores[1].apps.delete(gone.id, user);
      })();
      // Postgres commits them now (the snapshot holds no locks); SQLite serializes them after the snapshot.
      changedFirst = (await within(changes)) === "done";
      expect(changedFirst).toBe(label === "pg");
      pause.release();
      [snapshot] = await Promise.all([reading, changes]);
    } finally {
      pause.restore();
    }
    // Either way the snapshot is the moment before the changes: its epoch with its grants, its live route with them.
    const acl = snapshot.acls.find((a) => a.app_id === app.id)!;
    expect(acl.acl_epoch).toBe(app.acl_epoch);
    expect(acl.grants.map((g) => g.principal_id)).not.toContain(bob);
    expect(snapshot.routes.some((r) => r.app_id === gone.id)).toBe(true);
    expect(snapshot.acls.find((a) => a.app_id === gone.id)?.grants.map((g) => g.principal_id)).toEqual([user.email]);
    expect(snapshot.deleted_routes?.[gone.id]).toBeUndefined();

    // The next snapshot has both changes.
    const next = await stores[0].dataplane.snapshot(app.env_id);
    const nextAcl = next.acls.find((a) => a.app_id === app.id)!;
    expect(nextAcl.acl_epoch).toBe(app.acl_epoch + 1);
    expect(nextAcl.grants.map((g) => g.principal_id)).toContain(bob);
    expect(next.routes.some((r) => r.app_id === gone.id)).toBe(false);
    expect(next.deleted_routes?.[gone.id]).toBe((await stores[0].apps.getById(gone.id))!.route_version);
  });

  test("a sharing change commits its acl.upsert with the epoch it committed; an outbox failure rolls it back", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const bob = email("bob");
    const app = (await store.apps.createOrGet(user, unique("acl"))).app;

    const failing = failInTransactions(store, outboxInsert);
    try {
      await expect(store.apps.updateSharing(app.id, user, { upsertGrant: { email: bob, role: "user" } })).rejects.toThrow(
        "forced failure",
      );
    } finally {
      failing.restore();
    }
    expect((await store.apps.getById(app.id))!.acl_epoch).toBe(app.acl_epoch);
    expect((await store.apps.grants(app.id)).map((g) => g.principal_id)).not.toContain(bob);
    expect(await aclEvents(store, app.id)).toEqual([]);

    await store.apps.updateSharing(app.id, user, { upsertGrant: { email: bob, role: "user" } });
    await store.apps.updateSharing(app.id, user, { removeEmail: bob });
    const events = await aclEvents(store, app.id);
    expect(events.map((a) => a.acl_epoch)).toEqual([app.acl_epoch + 1, app.acl_epoch + 2]);
    expect(events.map((a) => a.grants.some((g) => g.principal_id === bob))).toEqual([true, false]);
  });

  test("concurrent sharing changes commit their ACL events in epoch order", async () => {
    const { stores } = backend();
    const user = await owner(stores[0]);
    const app = (await stores[0].apps.createOrGet(user, unique("order"))).app;
    const people = Array.from({ length: 6 }, () => email("p"));
    await Promise.all(
      people.map((p, i) => stores[i % 2]!.apps.updateSharing(app.id, user, { upsertGrant: { email: p, role: "user" } })),
    );
    const epochs = (await aclEvents(stores[0], app.id)).map((a) => a.acl_epoch);
    expect(epochs).toEqual(people.map((_, i) => app.acl_epoch + i + 1));
    const last = (await aclEvents(stores[0], app.id)).at(-1)!;
    expect(last.grants.map((g) => g.principal_id).sort()).toEqual([user.email, ...people].sort());
  });

  /** The outbox's events about `appId`, in seq order (the order IAPs apply them). */
  const appEvents = async (store: ControlPlaneStore, appId: string) =>
    (await store.db.all<{ event_json: string }>("SELECT event_json FROM iap_events ORDER BY seq"))
      .map((r) => JSON.parse(r.event_json) as IapSyncEvent)
      .filter((e) => ("app_id" in e ? e.app_id : "route" in e ? e.route.app_id : "acl" in e ? e.acl.app_id : "") === appId);

  const smoke = { token: `eas_${"ef".repeat(24)}`, generation: 1 };

  test("smoke provisioning commits the app, its public ACL and its route together (ACL first)", async () => {
    const [store] = backend().stores;
    const sse = new IapSseHub(store.db);
    const failing = failInTransactions(store, outboxEvent("route.upsert"));
    try {
      await expect(syncSmokeAccount(store, sse, smoke)).rejects.toThrow("forced failure");
    } finally {
      failing.restore();
    }
    expect(await store.apps.getBySlug(SMOKE_APP_SLUG)).toBeNull();

    expect(await syncSmokeAccount(store, sse, smoke)).toEqual({ enabled: true, appReady: true });
    const app = (await store.apps.getBySlug(SMOKE_APP_SLUG))!;
    expect(app.visibility).toBe("public");
    const events = await appEvents(store, app.id);
    expect(events.map((e) => e.type)).toEqual(["acl.upsert", "route.upsert"]);
    expect(events[0]).toEqual({ type: "acl.upsert", acl: await store.dataplane.aclRecord(app) });
    expect(events[1]).toEqual({ type: "route.upsert", route: store.dataplane.routeRecord(app) });
  });

  test("a smoke republish is serialized with app writes: a quarantine committing meanwhile is never overtaken", async () => {
    const { stores } = backend();
    const sse = new IapSseHub(stores[0].db);
    await syncSmokeAccount(stores[0], sse, smoke);
    const app = (await stores[0].apps.getBySlug(SMOKE_APP_SLUG))!;
    expect([app.state, app.active_release_id]).toEqual(["active", ""]); // republished at each sync until deployed
    // Forced order: the republish stops right before queuing the route; meanwhile the app is quarantined (as the API
    // does it); then the republish goes on.
    const pause = pauseBefore(stores[0], outboxEvent("route.upsert", app.id));
    try {
      const republish = syncSmokeAccount(stores[0], sse, smoke);
      await pause.reached;
      const quarantine = stores[1].db.transaction(async (tx) => {
        await stores[1].quotas.lock(tx, app.owner_user_id);
        const next = await stores[1].apps.setState(app.id, "quarantined", "ops@acme.com", "human", tx, ["active"]);
        await appendOutboxEvent(tx, { type: "app.state", app_id: next.id, state: next.state }, next.env_id);
      });
      // The republish holds the app's row: the quarantine waits for it (SQLite serializes them anyway).
      expect(await within(quarantine)).toBe("waiting");
      pause.release();
      await Promise.all([republish, quarantine]);
    } finally {
      pause.restore();
    }
    // Applied in seq order, as an IAP does: the app ends quarantined.
    const states = (await appEvents(stores[0], app.id)).flatMap((e) =>
      e.type === "route.upsert" ? [e.route.state] : e.type === "app.state" ? [e.state] : [],
    );
    expect(states.at(-1)).toBe("quarantined");
    await stores[0].apps.setState(app.id, "active", "ops@acme.com", "human", undefined, ["quarantined"]);
  });

  test("a preview's claim (created, or restored by a reopen) commits its ACL, then its route", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const parent = (await store.apps.createOrGet(user, unique("claim"))).app;
    const key = { parentAppId: parent.id, repo: `github:${unique("repo")}`, prNumber: 3 };
    const claim = async (action: "opened" | "reopened", at: number) => {
      const { generation } = await store.prPreviews.record(key, user, { action, at });
      const claimed = await store.prPreviews.claim(key, user, unique("pr"), generation);
      if (claimed.kind !== "ready") throw new Error(claimed.kind);
      return claimed.app;
    };
    const created = await claim("opened", 1_000);
    let events = await appEvents(store, created.id);
    expect(events.slice(-2)).toEqual([
      { type: "acl.upsert", acl: await store.dataplane.aclRecord(created) },
      { type: "route.upsert", route: store.dataplane.routeRecord(created) },
    ]);

    await store.prPreviews.record(key, user, { action: "closed", at: 2_000 });
    const restored = await claim("reopened", 3_000);
    expect(restored.id).toBe(created.id);
    events = await appEvents(store, created.id);
    expect(events.slice(-2)).toEqual([
      { type: "acl.upsert", acl: await store.dataplane.aclRecord(restored) },
      { type: "route.upsert", route: store.dataplane.routeRecord(restored) },
    ]);
    expect(restored.route_version).toBeGreaterThan(created.route_version);
    expect(restored.host_claim).toBeGreaterThan(created.host_claim);
  });

  test("each claim of a hostname is numbered above every earlier claim, so IAPs can order apps' claims (#67)", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const name = unique("claimed");
    const a = (await store.apps.createOrGet(user, name)).app;
    const b = (await store.apps.createOrGet(user, unique("other"))).app;
    expect(b.host_claim).toBeGreaterThan(a.host_claim);

    // A moves away; B takes the name: B's claim of it is above A's.
    const movedA = await store.apps.rename(a.id, unique("moved"), user);
    expect(movedA.host_claim).toBeGreaterThan(b.host_claim);
    const renamedB = await store.apps.rename(b.id, name, user);
    expect(renamedB.hostname).toBe(a.hostname);
    expect(renamedB.host_claim).toBeGreaterThan(movedA.host_claim);

    // B is deleted, and a new app takes the name: the deleted app's released name, then the new app's claim, each higher.
    await store.apps.delete(b.id, user);
    const c = (await store.apps.createOrGet(user, name)).app;
    const released = (await store.apps.getById(b.id))!;
    expect(released.hostname).not.toBe(c.hostname);
    expect(released.host_claim).toBeGreaterThan(renamedB.host_claim);
    expect(c.host_claim).toBeGreaterThan(released.host_claim);

    // Routes carry it, in events (built by routeRecord) and snapshots.
    expect(store.dataplane.routeRecord(c).host_claim).toBe(c.host_claim);
    const route = (await store.dataplane.snapshot(c.env_id)).routes.find((r) => r.app_id === c.id)!;
    expect(route.host_claim).toBe(c.host_claim);
  });

  test("a name is only claimed once its move away committed, and the claim is numbered above it (#67)", async () => {
    const { stores } = backend();
    const [alice, bob] = [await owner(stores[0]), await owner(stores[0])];
    const name = unique("handoff");
    const a = (await stores[0].apps.createOrGet(alice, name)).app;
    const b = (await stores[0].apps.createOrGet(bob, unique("taker"))).app;
    // A's rename away stops right before it writes its new hostname; meanwhile bob renames B onto A's name.
    const pause = pauseBefore(stores[0], (sql) => sql.includes("UPDATE apps SET slug = ?, hostname = ?, acl_epoch"));
    let moved!: Awaited<ReturnType<ControlPlaneStore["apps"]["rename"]>>;
    let attempt: unknown;
    try {
      const moving = stores[0].apps.rename(a.id, unique("away"), alice);
      await pause.reached;
      const taking = stores[1].apps.rename(b.id, name, bob).catch((err: unknown) => err);
      // Postgres answers bob at once (below); SQLite serializes the two transactions, so bob's waits for A's.
      expect(await within(taking, label === "pg" ? 10_000 : 1_000)).toBe(label === "pg" ? "done" : "waiting");
      pause.release();
      [moved, attempt] = await Promise.all([moving, taking]);
    } finally {
      pause.restore();
    }
    // Postgres: the name was still A's when bob's rename looked (A's move hadn't committed), so it was refused rather
    // than claimed from a read that didn't see the move. SQLite: bob's ran after A's committed.
    if (label === "pg") expect(attempt).toMatchObject({ code: "slug_in_use" });
    const taken = label === "pg" ? await stores[1].apps.rename(b.id, name, bob) : (attempt as typeof moved);
    expect(taken.hostname).toBe(a.hostname);
    expect(taken.host_claim).toBeGreaterThan(a.host_claim);
    expect(taken.host_claim).toBeGreaterThan(moved.host_claim);
  });
}
