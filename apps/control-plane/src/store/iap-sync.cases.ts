/**
 * IAP sync consistency (issues #19 and #22). Cases shared by the SQLite (iap-sync.test.ts) and Postgres
 * (iap-sync.pg.test.ts) suites; on Postgres the races run through two stores (two connection pools).
 */
import { expect, test } from "bun:test";
import type { IapSyncEvent } from "@easier/schema";
import { failInTransactions, outboxInsert, pauseBefore, within } from "../testing/pause.ts";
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
}
