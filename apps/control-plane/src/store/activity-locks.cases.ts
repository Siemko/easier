/**
 * `withActivityLocks` (store/iap-activity.ts): the transaction behind an operator's quarantine of an app with its
 * previews and an account's suspension, which locks every environment the apps are in first. Cases shared by the SQLite
 * (activity-locks.test.ts) and Postgres (activity-locks.pg.test.ts) suites.
 */
import { expect, test } from "bun:test";
import { DomainError } from "../errors.ts";
import { pauseBefore } from "../testing/pause.ts";
import { ActivityLocksMissing, withActivityLocks } from "./iap-activity.ts";
import type { AppRecord, ControlPlaneStore, UserRecord } from "./index.ts";

export interface ActivityLocksBackend {
  /** Two stores on one database (the same one twice on SQLite, whose connection serializes transactions). */
  readonly stores: readonly [ControlPlaneStore, ControlPlaneStore];
}

export function activityLockCases(label: string, backend: () => ActivityLocksBackend): void {
  let n = 0;
  const unique = (name: string) => `${name}-${label}-${++n}-${Math.random().toString(36).slice(2, 6)}`;
  const OPERATOR = "operator@acme.com";

  const owner = (store: ControlPlaneStore): Promise<UserRecord> => store.users.upsert(`${unique("owner")}@acme.com`);

  const auditCount = async (store: ControlPlaneStore, appId: string, type: string): Promise<number> =>
    Number((await store.db.get<{ n: number | string }>(
      "SELECT COUNT(*) AS n FROM audit_events WHERE app_id = ? AND event_type = ?",
      appId,
      type,
    ))!.n);

  /** Pauses right after the transaction's environments were read (before it prepares their locks) until `act` is done. */
  async function afterPreRead<T>(store: ControlPlaneStore, act: () => Promise<void>, run: () => Promise<T>): Promise<T> {
    const pause = pauseBefore(store, (sql) => sql.includes("INSERT INTO runtime_capacity"));
    try {
      const running = run();
      await pause.reached;
      await act();
      pause.release();
      return await running;
    } finally {
      pause.restore();
    }
  }

  test("a suspension finds an app created in another environment after its pre-read: it retries with the full set, once", async () => {
    const { stores } = backend();
    const user = await owner(stores[0]);
    const first = (await stores[0].apps.createOrGet(user, unique("first"))).app;
    const second = (await stores[0].apps.createOrGet(user, unique("second"))).app;
    // The pre-read sees both in the default environment; the second then moves to another one.
    const other = unique("env-other");
    const suspension = afterPreRead(
      stores[0],
      async () => void (await stores[1].db.run("UPDATE apps SET env_id = ? WHERE id = ?", other, second.id)),
      () => stores[0].abuse.suspendAccount(user.id, OPERATOR, "abuse"),
    );
    const result = await suspension;

    expect(result.quarantined_apps.map((a) => a.id).sort()).toEqual([first.id, second.id].sort());
    for (const app of [first, second]) {
      expect((await stores[0].apps.getById(app.id))!.state).toBe("quarantined");
      expect(await auditCount(stores[0], app.id, "operator.app.quarantined")).toBe(1);
    }
    expect(await auditCount(stores[0], `account:${user.id}`, "operator.account.suspended")).toBe(1);
    // The retry locked both environments.
    for (const env of [first.env_id, other]) {
      expect(await stores[0].db.get("SELECT 1 AS x FROM runtime_capacity WHERE env_id = ?", `activity:${env}`)).not.toBeNull();
    }
  });

  test("a quarantine finds a preview that appeared in another environment after its pre-read: it retries with the full set, once", async () => {
    const { stores } = backend();
    const user = await owner(stores[0]);
    const parent = (await stores[0].apps.createOrGet(user, unique("parent"))).app;
    let preview!: AppRecord;
    const other = unique("env-other");
    await afterPreRead(
      stores[0],
      async () => {
        const key = { parentAppId: parent.id, repo: `github:${n}`, prNumber: 1 };
        const { generation } = await stores[1].prPreviews.record(key, user, { action: "opened", at: 1_000 });
        const claim = await stores[1].prPreviews.claim(key, user, unique("pr"), generation);
        if (claim.kind !== "ready") throw new Error(claim.kind);
        preview = claim.app;
        await stores[1].db.run("UPDATE apps SET env_id = ? WHERE id = ?", other, preview.id);
      },
      () => stores[0].abuse.operatorQuarantineApp(parent.id, OPERATOR, "abuse"),
    );

    for (const app of [parent, preview]) {
      expect((await stores[0].apps.getById(app.id))!.state).toBe("quarantined");
      expect(await auditCount(stores[0], app.id, "operator.app.quarantined")).toBe(1);
    }
    expect(await stores[0].db.get("SELECT 1 AS x FROM runtime_capacity WHERE env_id = ?", `activity:${other}`)).not.toBeNull();
  });

  test("environments that keep changing end in a 409, not a plain error", async () => {
    const { stores } = backend();
    let attempts = 0;
    const err = await withActivityLocks(
      stores[0].db,
      async () => ["env-x"],
      async () => {
        throw new ActivityLocksMissing([`env-y-${++attempts}`]);
      },
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DomainError);
    expect(err).toMatchObject({ status: 409, code: "activity_locks_contended" });
    expect(attempts).toBeGreaterThan(1);
  });
}
