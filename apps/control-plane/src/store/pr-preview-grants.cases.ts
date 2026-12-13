/**
 * PR previews mirror their parent's grants (issue #22). Cases shared by the SQLite (pr-preview-grants.test.ts) and
 * Postgres (pr-preview-grants.pg.test.ts) suites; on Postgres the races run through two stores (two connection pools).
 */
import { expect, test } from "bun:test";
import { deployPrPreview } from "../routes/github-webhook.ts";
import { IapSseHub } from "../sse.ts";
import { pauseBefore, within } from "../testing/pause.ts";
import type { AppRecord, ControlPlaneStore, UserRecord } from "./index.ts";

export interface PreviewGrantsBackend {
  /** Two stores on one database (the same one twice on SQLite, whose connection serializes transactions). */
  readonly stores: readonly [ControlPlaneStore, ControlPlaneStore];
}

export function previewGrantCases(label: string, backend: () => PreviewGrantsBackend): void {
  let n = 0;
  let repo = 5000;
  const unique = (name: string) => `${name}-${label}-${++n}-${Math.random().toString(36).slice(2, 6)}`;
  const email = (name: string) => `${unique(name)}@acme.com`;
  const owner = (store: ControlPlaneStore): Promise<UserRecord> => store.users.upsert(email("owner"));

  /** A PR's preview of `parent`, created and given its parent's sharing by its claim, as a deploy does. */
  const openPreview = async (store: ControlPlaneStore, user: UserRecord, parent: AppRecord, at = 1_000) => {
    const key = { parentAppId: parent.id, repo: `github:${++repo}`, prNumber: 1 };
    const { generation } = await store.prPreviews.record(key, user, { action: "opened", at });
    const claim = await store.prPreviews.claim(key, user, unique("pr"), generation);
    if (claim.kind !== "ready") throw new Error(claim.kind);
    return { key, app: claim.app };
  };

  const grantsOf = async (store: ControlPlaneStore, appId: string) =>
    (await store.apps.grants(appId)).map((g) => `${g.principal_id}:${g.role}`).sort();

  /** The grants of the latest ACL event of `appId` in the IAPs' outbox. */
  const lastAclEvent = async (store: ControlPlaneStore, appId: string) => {
    const rows = await store.db.all<{ event_json: string }>("SELECT event_json FROM iap_events ORDER BY seq DESC");
    for (const row of rows) {
      const event = JSON.parse(row.event_json) as {
        type: string;
        acl?: { app_id: string; grants: { principal_id: string; role: string }[] };
      };
      if (event.type === "acl.upsert" && event.acl?.app_id === appId) {
        return event.acl.grants.map((g) => `${g.principal_id}:${g.role}`).sort();
      }
    }
    return null;
  };

  /** How many ACL events of `appId` the IAPs' outbox holds. */
  const aclEventCount = async (store: ControlPlaneStore, appId: string) =>
    (await store.db.all<{ event_json: string }>("SELECT event_json FROM iap_events")).filter((row) => {
      const event = JSON.parse(row.event_json) as { type: string; acl?: { app_id: string } };
      return event.type === "acl.upsert" && event.acl?.app_id === appId;
    }).length;

  test("a grant revoked on the parent is revoked on its live previews in the same commit, audited, with ACL events", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const bob = email("bob");
    const carol = email("carol");
    const parent = (await store.apps.createOrGet(user, unique("parent"))).app;
    await store.apps.updateSharing(parent.id, user, { upsertGrant: { email: bob, role: "user" } });
    await store.apps.updateSharing(parent.id, user, { upsertGrant: { email: carol, role: "editor" } });
    const preview = await openPreview(store, user, parent);
    expect(await grantsOf(store, preview.app.id)).toEqual([`${bob}:user`, `${carol}:editor`, `${user.email}:owner`].sort());

    // Rolled back with the parent's change: the preview's revocation is part of the same transaction.
    await expect(
      store.db.transaction(async (tx) => {
        await store.apps.updateSharing(parent.id, user, { removeEmail: bob }, "human", tx);
        expect((await store.apps.grants(preview.app.id, tx)).some((g) => g.principal_id === bob)).toBe(false);
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(await grantsOf(store, preview.app.id)).toContain(`${bob}:user`);

    const epoch = (await store.apps.getById(preview.app.id))!.acl_epoch;
    await store.apps.updateSharing(parent.id, user, { removeEmail: bob });
    expect(await grantsOf(store, parent.id)).toEqual([`${carol}:editor`, `${user.email}:owner`].sort());
    expect(await grantsOf(store, preview.app.id)).toEqual([`${carol}:editor`, `${user.email}:owner`].sort());
    expect((await store.apps.getById(preview.app.id))!.acl_epoch).toBeGreaterThan(epoch);
    expect(await lastAclEvent(store, preview.app.id)).toEqual([`${carol}:editor`, `${user.email}:owner`].sort());
    // Found by its content: audit entries written within one millisecond have no order.
    const audit = (await store.audit.listAppLogs(preview.app.id)).find(
      (e) => e.message.startsWith("Grants synced") && (JSON.parse(e.metadata_json) as { removed?: string[] }).removed?.length,
    );
    expect(audit?.event_type).toBe("app.share.updated");
    expect(audit?.actor_email).toBe(user.email);
    expect(audit?.message).toBe(`Grants synced with its parent app ${parent.slug}`);
    expect(JSON.parse(audit!.metadata_json)).toMatchObject({ removed: [bob], upserted: [], parent_app_id: parent.id });

    // A change that leaves the preview as it is audits nothing on it.
    const audits = (await store.audit.listAppLogs(preview.app.id)).length;
    await store.apps.updateSharing(parent.id, user, { removeEmail: bob });
    expect((await store.audit.listAppLogs(preview.app.id)).length).toBe(audits);

    // The owner's grant is never removed, from the parent or its previews.
    await store.apps.updateSharing(parent.id, user, { removeEmail: user.email });
    expect(await grantsOf(store, preview.app.id)).toContain(`${user.email}:owner`);
  });

  test("role changes on the parent follow on its previews, both ways", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const bob = email("bob");
    const parent = (await store.apps.createOrGet(user, unique("roles"))).app;
    await store.apps.updateSharing(parent.id, user, { upsertGrant: { email: bob, role: "user" } });
    const preview = await openPreview(store, user, parent);
    expect(await grantsOf(store, preview.app.id)).toContain(`${bob}:user`);

    await store.apps.updateSharing(parent.id, user, { upsertGrant: { email: bob, role: "editor" } });
    expect(await grantsOf(store, preview.app.id)).toContain(`${bob}:editor`);
    expect(await lastAclEvent(store, preview.app.id)).toContain(`${bob}:editor`);
    await store.apps.updateSharing(parent.id, user, { upsertGrant: { email: bob, role: "user" } });
    expect(await grantsOf(store, preview.app.id)).toContain(`${bob}:user`);

    // A preview of another app isn't touched.
    const other = (await store.apps.createOrGet(user, unique("other"))).app;
    await store.apps.updateSharing(other.id, user, { upsertGrant: { email: bob, role: "editor" } });
    const otherPreview = await openPreview(store, user, other);
    await store.apps.updateSharing(parent.id, user, { removeEmail: bob });
    expect(await grantsOf(store, otherPreview.app.id)).toContain(`${bob}:editor`);
  });

  test("the deploy-time copy is a full sync: stale and preview-only grants go, roles follow", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const bob = email("bob");
    const carol = email("carol");
    const dave = email("dave");
    const parent = (await store.apps.createOrGet(user, unique("copy"))).app;
    await store.apps.updateSharing(parent.id, user, { upsertGrant: { email: carol, role: "user" } });
    const preview = await openPreview(store, user, parent);
    // Grants the parent doesn't have (left by a copy before this fix, or added on the preview directly before that was
    // refused), and a role the parent has changed since.
    for (const [who, role] of [
      [bob, "editor"],
      [dave, "user"],
    ] as const) {
      await store.db.run(
        `INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at)
         VALUES (?, 'invite_email', ?, ?, ?, ?)`,
        preview.app.id,
        who,
        role,
        user.id,
        new Date().toISOString(),
      );
    }
    await store.db.run("UPDATE app_acl_grants SET role = 'editor' WHERE app_id = ? AND principal_id = ?", parent.id, carol);
    expect(await grantsOf(store, preview.app.id)).toEqual(
      [`${bob}:editor`, `${carol}:user`, `${dave}:user`, `${user.email}:owner`].sort(),
    );

    await store.apps.copyAclToPreview(parent.id, preview.app.id);
    expect(await grantsOf(store, preview.app.id)).toEqual([`${carol}:editor`, `${user.email}:owner`].sort());
    expect(await lastAclEvent(store, preview.app.id)).toEqual([`${carol}:editor`, `${user.email}:owner`].sort());
    const synced = (await store.audit.listAppLogs(preview.app.id))
      .filter((e) => e.event_type === "app.share.updated" && e.message === `Grants synced with its parent app ${parent.slug}`)
      .map((e) => JSON.parse(e.metadata_json) as { removed: string[]; upserted: unknown[] })
      .find((m) => m.removed.length > 0);
    expect(synced?.removed.sort()).toEqual([bob, dave].sort());
    expect(synced?.upserted).toEqual([{ principal: carol, role: "editor" }]);
  });

  test("a reopened PR's preview comes back with its parent's current grants", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const bob = email("bob");
    const carol = email("carol");
    const parent = (await store.apps.createOrGet(user, unique("reopen"))).app;
    await store.apps.updateSharing(parent.id, user, { upsertGrant: { email: bob, role: "editor" } });
    let at = 1_000;
    const preview = await openPreview(store, user, parent, (at += 1000));
    expect(await grantsOf(store, preview.app.id)).toContain(`${bob}:editor`);

    // Closed (the preview deleted with bob's grant), then bob removed from the parent and carol added.
    await store.prPreviews.record(preview.key, user, { action: "closed", at: (at += 1000) });
    await store.apps.updateSharing(parent.id, user, { removeEmail: bob });
    await store.apps.updateSharing(parent.id, user, { upsertGrant: { email: carol, role: "user" } });

    const reopened = await store.prPreviews.record(preview.key, user, { action: "reopened", at: (at += 1000) });
    const restored = await store.prPreviews.claim(preview.key, user, "unused", reopened.generation);
    expect(restored).toMatchObject({ kind: "ready", restored: true });
    expect(await grantsOf(store, preview.app.id)).toEqual([`${carol}:user`, `${user.email}:owner`].sort());
  });

  test("a preview copying its parent's grants can't race a grant being revoked on the parent", async () => {
    const { stores } = backend();
    const user = await owner(stores[0]);
    const bob = email("bob");
    const parent = (await stores[0].apps.createOrGet(user, unique("race"))).app;
    await stores[0].apps.updateSharing(parent.id, user, { upsertGrant: { email: bob, role: "user" } });
    const key = { parentAppId: parent.id, repo: `github:${++repo}`, prNumber: 1 };
    const { generation } = await stores[0].prPreviews.record(key, user, { action: "opened", at: 1_000 });
    // Forced order: the deploy's claim created the preview, its copy read the parent's grants (bob's included) and
    // stops right before writing bob's to the preview; meanwhile bob is removed from the parent; then the copy writes.
    const pause = pauseBefore(
      stores[0],
      (sql) => sql.trimStart().startsWith("INSERT INTO app_acl_grants") && sql.includes("VALUES (?, ?, ?, ?, ?, ?)"),
    );
    const slug = unique("pr");
    try {
      const copy = stores[0].prPreviews.claim(key, user, slug, generation);
      await pause.reached;
      const revoke = stores[1].apps.updateSharing(parent.id, user, { removeEmail: bob });
      // It waits for the copy (the owner's account lock on Postgres; SQLite serializes transactions).
      expect(await within(revoke)).toBe("waiting");
      pause.release();
      await Promise.all([copy, revoke]);
    } finally {
      pause.restore();
    }
    const preview = (await stores[0].apps.getBySlug(slug))!;
    expect(await grantsOf(stores[0], parent.id)).toEqual([`${user.email}:owner`]);
    expect(await grantsOf(stores[0], preview.id)).toEqual([`${user.email}:owner`]);
    expect(await lastAclEvent(stores[0], preview.id)).toEqual([`${user.email}:owner`]);
  });

  test("the deploy-time copy queues exactly one ACL event for a real change, and none (no epoch bump) otherwise", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const bob = email("bob");
    const parent = (await store.apps.createOrGet(user, unique("once"))).app;
    await store.apps.updateSharing(parent.id, user, { upsertGrant: { email: bob, role: "user" } });
    const preview = await openPreview(store, user, parent);

    // Unchanged: nothing to tell the IAPs, and the epoch stays.
    let before = await aclEventCount(store, preview.app.id);
    const epoch = (await store.apps.getById(preview.app.id))!.acl_epoch;
    await store.apps.copyAclToPreview(parent.id, preview.app.id);
    expect(await aclEventCount(store, preview.app.id)).toBe(before);
    expect((await store.apps.getById(preview.app.id))!.acl_epoch).toBe(epoch);

    // A real change (a grant gone stale on the preview): one event, one epoch bump.
    await store.db.run("DELETE FROM app_acl_grants WHERE app_id = ? AND principal_id = ?", preview.app.id, bob);
    before = await aclEventCount(store, preview.app.id);
    await store.apps.copyAclToPreview(parent.id, preview.app.id);
    expect(await aclEventCount(store, preview.app.id)).toBe(before + 1);
    expect((await store.apps.getById(preview.app.id))!.acl_epoch).toBe(epoch + 1);
    expect(await lastAclEvent(store, preview.app.id)).toEqual([`${bob}:user`, `${user.email}:owner`].sort());
  });

  test("a reopen that changes the preview's grants queues one ACL event with them", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const bob = email("bob");
    const carol = email("carol");
    const parent = (await store.apps.createOrGet(user, unique("reopen-event"))).app;
    await store.apps.updateSharing(parent.id, user, { upsertGrant: { email: bob, role: "user" } });
    let at = 1_000;
    const preview = await openPreview(store, user, parent, (at += 1000));
    await store.prPreviews.record(preview.key, user, { action: "closed", at: (at += 1000) });
    await store.apps.updateSharing(parent.id, user, { removeEmail: bob });
    await store.apps.updateSharing(parent.id, user, { upsertGrant: { email: carol, role: "editor" } });

    const before = await aclEventCount(store, preview.app.id);
    const reopened = await store.prPreviews.record(preview.key, user, { action: "reopened", at: (at += 1000) });
    expect(await store.prPreviews.claim(preview.key, user, "unused", reopened.generation)).toMatchObject({ restored: true });
    expect(await aclEventCount(store, preview.app.id)).toBe(before + 1);
    expect(await lastAclEvent(store, preview.app.id)).toEqual([`${carol}:editor`, `${user.email}:owner`].sort());
  });

  test("an approver whose edit access is revoked before the decision commits can't approve", async () => {
    const { stores } = backend();
    const user = await owner(stores[0]);
    const eve = await stores[0].users.upsert(email("eve"));
    const frank = email("frank");
    const parent = (await stores[0].apps.createOrGet(user, unique("approve"))).app;
    await stores[0].apps.updateSharing(parent.id, user, { upsertGrant: { email: eve.email, role: "editor" } });
    const preview = await openPreview(stores[0], user, parent);
    const approval = await stores[0].approvals.createShareWiden(parent, user, "restricted", { email: frank, role: "user" });
    // Forced order: eve's decision passed its permission check and stops at its transaction's first statement;
    // meanwhile eve is removed from the app; then the decision goes ahead.
    const pause = pauseBefore(stores[0], (sql) =>
      /^\s*UPDATE (users SET quota_seq|approval_requests SET status)/.test(sql),
    );
    let revokedFirst = false;
    let decided: unknown;
    try {
      const decide = stores[0].approvals.decide(approval.id, eve, "approved").then(
        (r) => r,
        (e: unknown) => e,
      );
      await pause.reached;
      const revoke = stores[1].apps.updateSharing(parent.id, user, { removeEmail: eve.email });
      // On Postgres the revoke commits now; SQLite serializes it after the decision (a legitimate order).
      revokedFirst = (await within(revoke)) === "done";
      if (label === "pg") expect(revokedFirst).toBe(true);
      pause.release();
      [decided] = await Promise.all([decide, revoke]);
    } finally {
      pause.restore();
    }
    if (revokedFirst) {
      expect(decided).toMatchObject({ code: "forbidden", status: 403 });
      expect(await grantsOf(stores[0], parent.id)).not.toContain(`${frank}:user`);
      expect(await grantsOf(stores[0], preview.app.id)).not.toContain(`${frank}:user`);
      const status = await stores[0].db.get<{ status: string }>("SELECT status FROM approval_requests WHERE id = ?", approval.id);
      expect(status?.status).toBe("pending");
    } else {
      expect(decided).toMatchObject({ approval: { status: "approved" } });
    }
  });

  test("an agent's sharing change that widens the app as it is under the lock is refused", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const app = (await store.apps.createOrGet(user, unique("agent"))).app;
    // The route saw "org" (no widening) and let the agent's change through; the owner narrowed it since.
    await expect(store.apps.updateSharing(app.id, user, { visibility: "org" }, "agent")).rejects.toMatchObject({
      code: "approval_required",
      status: 409,
    });
    expect((await store.apps.getById(app.id))!.visibility).toBe("restricted");
    await store.apps.updateSharing(app.id, user, { visibility: "org" });
    await store.apps.updateSharing(app.id, user, { visibility: "org" }, "agent");
    await store.apps.updateSharing(app.id, user, { visibility: "restricted" }, "agent");
    await expect(
      store.apps.updateSharing(app.id, user, { upsertGrant: { email: email("x"), role: "user" } }, "agent"),
    ).rejects.toMatchObject({ code: "approval_required" });
  });

  test("a non-editor's sharing change is refused under the lock", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const viewer = await store.users.upsert(email("viewer"));
    const app = (await store.apps.createOrGet(user, unique("viewer"))).app;
    await store.apps.updateSharing(app.id, user, { upsertGrant: { email: viewer.email, role: "user" } });
    await expect(store.apps.updateSharing(app.id, viewer, { visibility: "org" })).rejects.toMatchObject({
      code: "forbidden",
      status: 403,
    });
  });

  test("the one-time reconcile syncs each live preview's grants once, with an ACL event only for a real change", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const bob = email("bob");
    const parent = (await store.apps.createOrGet(user, unique("reconcile"))).app;
    const stale = await openPreview(store, user, parent);
    const clean = await openPreview(store, user, parent);
    // As before this release: a grant revoked on the parent left on a preview, and previews never reconciled.
    await store.db.run(
      `INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at)
       VALUES (?, 'invite_email', ?, 'user', ?, ?)`,
      stale.app.id,
      bob,
      user.id,
      new Date().toISOString(),
    );
    await store.db.run("UPDATE pr_previews SET grants_synced = 0 WHERE preview_app_id IN (?, ?)", stale.app.id, clean.app.id);
    const events = { stale: await aclEventCount(store, stale.app.id), clean: await aclEventCount(store, clean.app.id) };

    expect(await store.prPreviews.reconcileGrants()).toBeGreaterThanOrEqual(2);
    expect(await grantsOf(store, stale.app.id)).toEqual([`${user.email}:owner`]);
    expect(await aclEventCount(store, stale.app.id)).toBe(events.stale + 1);
    expect(await aclEventCount(store, clean.app.id)).toBe(events.clean);
    const audit = (await store.audit.listAppLogs(stale.app.id)).find((e) => e.actor_type === "admin");
    expect(audit?.event_type).toBe("app.share.updated");

    // Once per preview: a grant left behind now (by hand) isn't touched by another pass.
    await store.db.run(
      `INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at)
       VALUES (?, 'invite_email', ?, 'user', ?, ?)`,
      stale.app.id,
      bob,
      user.id,
      new Date().toISOString(),
    );
    expect(await store.prPreviews.reconcileGrants()).toBe(0);
    expect(await grantsOf(store, stale.app.id)).toContain(`${bob}:user`);
  });

  /** The first statement of a sharing change's transaction (the owner's account lock, or the approval's update). */
  const firstSharingStatement = (sql: string) =>
    /^\s*UPDATE (users SET quota_seq|approval_requests SET status)/.test(sql);

  test("a sharing change that passed its checks before its app was deleted is refused, and reaches no preview", async () => {
    const { stores } = backend();
    const user = await owner(stores[0]);
    const bob = email("bob");
    const parent = (await stores[0].apps.createOrGet(user, unique("deleted"))).app;
    const preview = await openPreview(stores[0], user, parent);
    // Forced order: the change (the route checked the app is live and the user may edit it) stops at its transaction's
    // first statement; meanwhile the parent is deleted; then the change goes ahead.
    const pause = pauseBefore(stores[0], firstSharingStatement);
    let deletedFirst = false;
    let result: unknown;
    try {
      const change = stores[0].apps.updateSharing(parent.id, user, { upsertGrant: { email: bob, role: "user" } }).then(
        (r) => r,
        (e: unknown) => e,
      );
      await pause.reached;
      const del = stores[1].apps.delete(parent.id, user);
      // On Postgres the delete commits now; SQLite serializes it after the change (a legitimate order).
      deletedFirst = (await within(del)) === "done";
      if (label === "pg") expect(deletedFirst).toBe(true);
      pause.release();
      [result] = await Promise.all([change, del]);
    } finally {
      pause.restore();
    }
    if (deletedFirst) {
      expect(result).toMatchObject({ code: "app_not_found", status: 404 });
      expect(await grantsOf(stores[0], parent.id)).not.toContain(`${bob}:user`);
      expect(await grantsOf(stores[0], preview.app.id)).not.toContain(`${bob}:user`);
    }
    // Either way the deleted parent's preview is private (narrowed with it).
    expect((await stores[0].apps.getById(preview.app.id))!.visibility).toBe("restricted");
  });

  test("an approval whose app is deleted before the decision commits can't be approved; it expires", async () => {
    const { stores } = backend();
    const user = await owner(stores[0]);
    const frank = email("frank");
    const parent = (await stores[0].apps.createOrGet(user, unique("apr-deleted"))).app;
    const preview = await openPreview(stores[0], user, parent);
    const approval = await stores[0].approvals.createShareWiden(parent, user, "restricted", { email: frank, role: "user" });
    const pause = pauseBefore(stores[0], firstSharingStatement);
    let deletedFirst = false;
    let decided: unknown;
    try {
      const decide = stores[0].approvals.decide(approval.id, user, "approved").then(
        (r) => r,
        (e: unknown) => e,
      );
      await pause.reached;
      const del = stores[1].apps.delete(parent.id, user);
      deletedFirst = (await within(del)) === "done";
      if (label === "pg") expect(deletedFirst).toBe(true);
      pause.release();
      [decided] = await Promise.all([decide, del]);
    } finally {
      pause.restore();
    }
    if (deletedFirst) {
      expect(decided).toMatchObject({ code: "app_not_found", status: 404 });
      expect(await grantsOf(stores[0], preview.app.id)).not.toContain(`${frank}:user`);
      const row = await stores[0].db.get<{ status: string }>("SELECT status FROM approval_requests WHERE id = ?", approval.id);
      expect(row?.status).toBe("expired");
      const audit = (await stores[0].audit.listAppLogs(parent.id)).find((e) => e.event_type === "approval.expired");
      expect(audit?.message).toContain("deleted");
    }

    // Decided after the delete (no race): refused the same way.
    const george = email("george");
    const late = await stores[0].approvals.createShareWiden(parent, user, "restricted", { email: george, role: "user" });
    await expect(stores[0].approvals.decide(late.id, user, "approved")).rejects.toMatchObject({ code: "app_not_found" });
    const lateRow = await stores[0].db.get<{ status: string }>("SELECT status FROM approval_requests WHERE id = ?", late.id);
    expect(lateRow?.status).toBe("expired");
    expect(await grantsOf(stores[0], preview.app.id)).not.toContain(`${george}:user`);
    // Denying one is still recorded.
    const denied = await stores[0].approvals.createShareWiden(parent, user, "restricted", { email: george, role: "user" });
    expect((await stores[0].approvals.decide(denied.id, user, "denied")).approval.status).toBe("denied");
  });

  test("a deleted app's (or preview's) sharing can't be changed", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const parent = (await store.apps.createOrGet(user, unique("gone"))).app;
    const preview = await openPreview(store, user, parent);
    await store.prPreviews.record(preview.key, user, { action: "closed", at: 5_000 });
    await expect(
      store.apps.updateSharing(preview.app.id, user, { upsertGrant: { email: email("x"), role: "user" } }),
    ).rejects.toMatchObject({ code: "app_not_found", status: 404 });
    await store.apps.delete(parent.id, user);
    await expect(store.apps.updateSharing(parent.id, user, { removeEmail: email("y") })).rejects.toMatchObject({
      code: "app_not_found",
    });
  });

  test("a copy that only changes the preview's visibility is audited too", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const parent = (await store.apps.createOrGet(user, unique("vis"))).app;
    const preview = await openPreview(store, user, parent);
    await store.apps.updateSharing(parent.id, user, { visibility: "org" });
    const events = await aclEventCount(store, preview.app.id);
    expect(await store.apps.copyAclToPreview(parent.id, preview.app.id)).toBe(true);
    expect(await aclEventCount(store, preview.app.id)).toBe(events + 1);
    const audit = (await store.audit.listAppLogs(preview.app.id)).find((e) => e.message.startsWith("Visibility"));
    expect(audit).toMatchObject({
      event_type: "app.share.updated",
      message: `Visibility set to org from its parent app ${parent.slug}`,
    });
    expect(JSON.parse(audit!.metadata_json)).toMatchObject({ visibility: "org", parent_app_id: parent.id });
  });

  /** The owner's account lock: a deploy's ACL copy takes it first (an existing preview's claim takes no other). */
  const ownerLock = (sql: string) => /^\s*UPDATE users SET quota_seq/.test(sql);

  /** A PR of `parent` opened and deployed once (its preview created). */
  const deployedPr = async (store: ControlPlaneStore, user: UserRecord, parent: AppRecord) => {
    const key = { parentAppId: parent.id, repo: `github:${++repo}`, prNumber: 7 };
    let at = 1_000;
    const job = (s: ControlPlaneStore, generation: number) =>
      deployPrPreview({ store: s, sse: new IapSseHub(s.db) }, parent, key, generation, async () => {});
    const event = (s: ControlPlaneStore, action: "opened" | "synchronize" | "reopened" | "closed") =>
      s.prPreviews.record(key, user, { action, at: (at += 1000) });
    const opened = await event(store, "opened");
    expect(await job(store, opened.generation)).toBe("published");
    const preview = (await store.apps.getBySlug(`pr-${key.prNumber}-${parent.slug}`))!;
    return { key, preview, job, event };
  };

  test("a deploy job whose PR closes while it copies the ACL never touches the deleted preview", async () => {
    const { stores } = backend();
    const user = await owner(stores[0]);
    const parent = (await stores[0].apps.createOrGet(user, unique("stale-close"))).app;
    const pr = await deployedPr(stores[0], user, parent);
    // The parent widens (reaching the preview at its next deploy), and the PR is pushed to.
    await stores[0].apps.updateSharing(parent.id, user, { visibility: "org" });
    const pushed = await pr.event(stores[0], "synchronize");
    // Forced order: the push's job stops at its ACL copy's first write; meanwhile the PR closes; then the job goes on.
    const pause = pauseBefore(stores[0], ownerLock);
    let epochAtClose = -1;
    try {
      const job = pr.job(stores[0], pushed.generation);
      await pause.reached;
      const close = pr.event(stores[1], "closed").then(async (r) => {
        epochAtClose = (await stores[1].apps.getById(pr.preview.id))!.acl_epoch;
        return r;
      });
      // The copy runs under the PR's row lock with the generation check: the close waits for it (SQLite serializes).
      expect(await within(close)).toBe("waiting");
      pause.release();
      await Promise.all([job, close]);
    } finally {
      pause.restore();
    }
    const after = (await stores[0].apps.getById(pr.preview.id))!;
    expect(after.state).toBe("deleted");
    // Nothing changed the deleted preview after its close: no ACL epoch bump, no audit.
    expect(after.acl_epoch).toBe(epochAtClose);
    const logs = await stores[0].audit.listAppLogs(pr.preview.id, 200);
    const deletedAt = logs.find((e) => e.event_type === "app.deleted")!.created_at;
    expect(logs.filter((e) => e.event_type === "app.share.updated" && e.created_at > deletedAt)).toEqual([]);
  });

  test("a stale deploy job never changes the ACL of the preview a newer event restored", async () => {
    const { stores } = backend();
    const user = await owner(stores[0]);
    const parent = (await stores[0].apps.createOrGet(user, unique("stale-reopen"))).app;
    const pr = await deployedPr(stores[0], user, parent);
    const pushed = await pr.event(stores[0], "synchronize");
    // Forced order: the push's job stops at its ACL copy; meanwhile the PR closes and reopens, the reopen's job
    // restores and publishes the preview, and the parent widens (reaching the preview at its next deploy); then the
    // push's job goes on.
    const pause = pauseBefore(stores[0], ownerLock);
    try {
      const stale = pr.job(stores[0], pushed.generation);
      await pause.reached;
      const others = (async () => {
        await pr.event(stores[1], "closed");
        const reopened = await pr.event(stores[1], "reopened");
        expect(await pr.job(stores[1], reopened.generation)).toBe("published");
        await stores[1].apps.updateSharing(parent.id, user, { visibility: "org" });
      })();
      expect(await within(others)).toBe("waiting");
      pause.release();
      await Promise.all([stale, others]);
    } finally {
      pause.restore();
    }
    const after = (await stores[0].apps.getById(pr.preview.id))!;
    expect(after.state).toBe("active");
    // Still its parent's visibility as the reopen's deploy copied it: the stale job widened nothing.
    expect(after.visibility).toBe("restricted");
    const events = (await stores[0].db.all<{ event_json: string }>("SELECT event_json FROM iap_events ORDER BY seq DESC"))
      .map((r) => JSON.parse(r.event_json) as { type: string; acl?: { app_id: string; visibility: string } })
      .filter((e) => e.type === "acl.upsert" && e.acl?.app_id === pr.preview.id);
    expect(events.filter((e) => e.acl?.visibility !== "restricted")).toEqual([]);
  });

  test("a copy into a deleted preview writes nothing", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const parent = (await store.apps.createOrGet(user, unique("copy-deleted"))).app;
    await store.apps.updateSharing(parent.id, user, { upsertGrant: { email: email("bob"), role: "user" } });
    const preview = await openPreview(store, user, parent);
    await store.prPreviews.record(preview.key, user, { action: "closed", at: 9_000 });
    await store.apps.updateSharing(parent.id, user, { visibility: "org", upsertGrant: { email: email("carol"), role: "user" } });
    const before = (await store.apps.getById(preview.app.id))!;
    const grants = await grantsOf(store, preview.app.id);
    const audits = (await store.audit.listAppLogs(preview.app.id, 200)).length;
    expect(await store.apps.copyAclToPreview(parent.id, preview.app.id)).toBe(false);
    const after = (await store.apps.getById(preview.app.id))!;
    expect([after.visibility, after.acl_epoch]).toEqual([before.visibility, before.acl_epoch]);
    expect(await grantsOf(store, preview.app.id)).toEqual(grants);
    expect((await store.audit.listAppLogs(preview.app.id, 200)).length).toBe(audits);
  });

  test("a preview's sharing can't be changed on its own (issue #24): 409 with its parent, nothing written", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const parent = (await store.apps.createOrGet(user, unique("follows"))).app;
    const preview = await openPreview(store, user, parent);
    const before = (await store.apps.getById(preview.app.id))!;
    const events = await aclEventCount(store, preview.app.id);
    for (const patch of [
      { upsertGrant: { email: email("x"), role: "user" as const } },
      { removeEmail: user.email },
      { visibility: "org" as const },
      { visibility: "restricted" as const },
    ]) {
      for (const actorType of ["human", "agent"] as const) {
        await expect(store.apps.updateSharing(preview.app.id, user, patch, actorType)).rejects.toMatchObject({
          code: "preview_follows_parent",
          status: 409,
          details: { parent: { id: parent.id, slug: parent.slug } },
        });
      }
    }
    const after = (await store.apps.getById(preview.app.id))!;
    expect([after.visibility, after.acl_epoch]).toEqual([before.visibility, before.acl_epoch]);
    expect(await aclEventCount(store, preview.app.id)).toBe(events);
    // The parent's own sharing still changes, and its preview follows.
    await store.apps.updateSharing(parent.id, user, { upsertGrant: { email: email("y"), role: "user" } });
    expect((await grantsOf(store, preview.app.id)).length).toBe(2);
  });

  test("preview_of: set on a preview (listed or looked up), null on other apps", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const parent = (await store.apps.createOrGet(user, unique("parent-of"))).app;
    const preview = await openPreview(store, user, parent);
    expect(await store.apps.previewOf(preview.app.id)).toEqual({ id: parent.id, slug: parent.slug });
    expect(await store.apps.previewOf(parent.id)).toBeNull();
    const listed = new Map((await store.apps.listForUser(user)).map((a) => [a.id, a.preview_of]));
    expect(listed.get(preview.app.id)).toEqual({ id: parent.id, slug: parent.slug });
    expect(listed.get(parent.id)).toBeNull();
  });

  test("an access request on a preview is filed against its parent; approving it opens both", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const parent = (await store.apps.createOrGet(user, unique("knock"))).app;
    const preview = await openPreview(store, user, parent);
    const visitor = await store.users.upsert(email("visitor"));
    const request = await store.approvals.createAccessRequest(preview.app, visitor);
    expect([request.app_id, request.app_slug]).toEqual([parent.id, parent.slug]);
    expect(JSON.parse(request.payload_json)).toMatchObject({ via_preview: { id: preview.app.id, slug: preview.app.slug } });
    // Asked again from the parent or the preview: the same request.
    expect((await store.approvals.createAccessRequest(parent, visitor)).id).toBe(request.id);
    expect((await store.approvals.createAccessRequest(preview.app, visitor)).id).toBe(request.id);
    await store.approvals.decide(request.id, user, "approved");
    expect(await grantsOf(store, parent.id)).toContain(`${visitor.email}:user`);
    expect(await grantsOf(store, preview.app.id)).toContain(`${visitor.email}:user`);
  });

  /** A grant written straight into `app_acl_grants`, as sharing a preview directly could before #24. */
  const legacyGrant = (store: ControlPlaneStore, appId: string, who: string, role: "user" | "editor", by: UserRecord) =>
    store.db.run(
      `INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at)
       VALUES (?, 'invite_email', ?, ?, ?, ?)`,
      appId,
      who,
      role,
      by.id,
      new Date().toISOString(),
    );

  test("the parent is named only to people who can see it (a preview widened or shared before #24)", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const parent = (await store.apps.createOrGet(user, unique("hidden-parent"))).app;
    const preview = await openPreview(store, user, parent);
    await store.db.run("UPDATE apps SET visibility = 'public' WHERE id = ?", preview.app.id);
    const stranger = await store.users.upsert(email("stranger"));
    const reviewer = await store.users.upsert(email("reviewer"));
    await legacyGrant(store, preview.app.id, reviewer.email, "editor", user);

    for (const viewer of [stranger, reviewer]) {
      // Still known to be a preview (its sharing can't change), without its parent.
      expect(await store.apps.previewInfoFor(preview.app.id, viewer)).toEqual({ is_preview: true, preview_of: null });
      const listed = (await store.apps.listForUser(viewer)).find((a) => a.id === preview.app.id);
      expect([listed?.is_preview, listed?.preview_of]).toEqual([true, null]);
    }
    expect(await store.apps.previewOfFor(preview.app.id, user)).toEqual({ id: parent.id, slug: parent.slug });
    // Still refused for the reviewer, without naming the parent.
    const refused = store.apps.updateSharing(preview.app.id, reviewer, { removeEmail: user.email });
    await expect(refused).rejects.toMatchObject({ code: "preview_follows_parent", details: { parent: null } });
    await expect(refused).rejects.not.toThrow(parent.slug);
  });

  test("a preview whose parent is deleted follows nothing: shared, and asked for access, like any other app", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const parent = (await store.apps.createOrGet(user, unique("orphan"))).app;
    const bob = email("bob");
    await store.apps.updateSharing(parent.id, user, { upsertGrant: { email: bob, role: "editor" } });
    const preview = await openPreview(store, user, parent);
    await store.apps.delete(parent.id, user);
    expect(await store.apps.previewOf(preview.app.id)).toBeNull();
    const listed = (await store.apps.listForUser(user)).find((a) => a.id === preview.app.id);
    expect([listed?.is_preview, listed?.preview_of]).toEqual([false, null]);
    const x = email("x");
    await store.apps.updateSharing(preview.app.id, user, { upsertGrant: { email: x, role: "user" } });
    // A deploy's copy still queued when the parent was deleted keeps the preview private, and its grants.
    await store.db.run("UPDATE apps SET visibility = 'org' WHERE id = ?", preview.app.id);
    await store.apps.copyAclToPreview(parent.id, preview.app.id);
    expect((await store.apps.getById(preview.app.id))!.visibility).toBe("restricted");
    expect(await grantsOf(store, preview.app.id)).toContain(`${x}:user`);
    const copied = (await store.audit.listAppLogs(preview.app.id)).find((e) => e.message.includes("parent app was deleted"));
    expect(copied?.metadata_json).not.toContain(parent.id);
    expect(copied?.message).not.toContain(parent.slug);
    // Nor does the one-time reconcile of previews made before #22 copy a deleted parent's grants back.
    await store.apps.updateSharing(preview.app.id, user, { removeEmail: bob });
    expect(await store.db.transaction((tx) => store.apps.reconcilePreviewGrants(tx, parent.id, preview.app.id))).toBe(false);
    expect(await grantsOf(store, preview.app.id)).not.toContain(`${bob}:editor`);

    const visitor = await store.users.upsert(email("visitor"));
    const request = await store.approvals.createAccessRequest(preview.app, visitor);
    expect(request.app_id).toBe(preview.app.id);
    expect(JSON.parse(request.payload_json).via_preview).toBeUndefined();
    await store.approvals.decide(request.id, user, "approved");
    expect(await grantsOf(store, preview.app.id)).toContain(`${visitor.email}:user`);
  });

  test("approving a sharing change filed on a preview before #24 expires it, saying why", async () => {
    const [store] = backend().stores;
    const user = await owner(store);
    const parent = (await store.apps.createOrGet(user, unique("legacy-req"))).app;
    const preview = await openPreview(store, user, parent);
    const visitor = await store.users.upsert(email("visitor"));
    // As createAccessRequest filed it on the preview itself before #24.
    const id = `apr_legacy_${unique("r")}`;
    await store.db.run(
      `INSERT INTO approval_requests (id, app_id, app_slug, requested_by, requested_by_email, actor_type, action_kind,
         payload_json, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'human', 'access_request', '{}', 'pending', ?, ?)`,
      id,
      preview.app.id,
      preview.app.slug,
      visitor.id,
      visitor.email,
      new Date(Date.now() + 3_600_000).toISOString(),
      new Date().toISOString(),
    );
    await expect(store.approvals.decide(id, user, "approved")).rejects.toMatchObject({
      code: "preview_follows_parent",
      status: 409,
      details: { parent: { id: parent.id, slug: parent.slug } },
    });
    const row = await store.db.get<{ status: string }>("SELECT status FROM approval_requests WHERE id = ?", id);
    expect(row?.status).toBe("expired");
    expect(await grantsOf(store, preview.app.id)).not.toContain(`${visitor.email}:user`);
    const audit = (await store.audit.listAppLogs(preview.app.id)).find((e) => e.event_type === "approval.expired");
    expect(audit?.message).toContain("pull request's preview");
    expect(audit?.message).not.toContain(parent.slug);
    expect(await store.approvals.listPendingForOwner(user)).not.toContainEqual(expect.objectContaining({ id }));
  });
}
