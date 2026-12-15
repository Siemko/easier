/**
 * A deleted app gives up its name (issue #59): creating (or renaming to) the name of one of the owner's deleted apps
 * makes a new app. Cases shared by the SQLite (deleted-app-name.test.ts) and Postgres (deleted-app-name.pg.test.ts)
 * suites; on Postgres the race runs through two stores (two connection pools).
 */
import { expect, test } from "bun:test";
import { isValidHostname, isValidSlugLabel } from "./apps.ts";
import { MAX_SLUG_LENGTH, slugify } from "./records.ts";
import type { ControlPlaneStore, UserRecord } from "./index.ts";

export interface DeletedAppNameBackend {
  /** Two stores on one database (the same one twice on SQLite, whose connection serializes transactions). */
  readonly stores: readonly [ControlPlaneStore, ControlPlaneStore];
}

export function deletedAppNameCases(label: string, backend: () => DeletedAppNameBackend): void {
  let n = 0;
  const unique = (name: string) => `${name}-${label}-${++n}-${Math.random().toString(36).slice(2, 6)}`;
  const user = (store: ControlPlaneStore, name: string): Promise<UserRecord> => store.users.upsert(`${unique(name)}@acme.com`);

  test("the owner creates a new app under a deleted app's name; the deleted one keeps its id and moves off the name", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    const name = unique("site");
    const { app: old } = await store.apps.createOrGet(alice, name);
    await store.apps.delete(old.id, alice);

    const { app, created } = await store.apps.createOrGet(alice, name);
    expect(created).toBe(true);
    expect(app.id).not.toBe(old.id);
    expect(app.short_id).not.toBe(old.short_id);
    expect(app).toMatchObject({ slug: name, hostname: old.hostname, state: "active", owner_user_id: alice.id });
    expect(app.active_release_id).toBe("");
    expect((await store.apps.getBySlug(name))!.id).toBe(app.id);
    expect(await store.apps.grants(app.id)).toEqual([
      { principal_type: "invite_email", principal_id: alice.email, role: "owner" },
    ]);

    // The old row: still that app (id, short id, deleted, route version), now under a name no one can ask for.
    const gone = (await store.apps.getById(old.id))!;
    expect(gone).toMatchObject({ id: old.id, short_id: old.short_id, state: "deleted", route_version: old.route_version + 1 });
    expect(gone.slug).not.toBe(name);
    expect(gone.hostname).not.toBe(old.hostname);
    expect(gone.hostname).toBe(`${gone.slug}.${old.hostname.slice(name.length + 1)}`);
    expect(isValidSlugLabel(gone.slug)).toBe(true);
    expect(isValidHostname(gone.hostname)).toBe(true);
    expect(gone.slug.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(slugify(gone.slug)).not.toBe(gone.slug);
    expect((await store.audit.listAppLogs(old.id)).map((e) => e.event_type)).toContain("app.name.released");

    // Only the new app is listed and routed; the old one is a tombstone by id alone.
    expect((await store.apps.listForUser(alice)).map((a) => a.id)).toEqual([app.id]);
    const snapshot = await store.dataplane.snapshot(app.env_id);
    expect(snapshot.routes.map((r) => [r.app_id, r.hostname])).toContainEqual([app.id, app.hostname]);
    expect(snapshot.routes.some((r) => r.app_id === old.id)).toBe(false);
    expect(snapshot.acls.some((a) => a.app_id === old.id)).toBe(false);
    expect(snapshot.deleted_routes?.[old.id]).toBe(gone.route_version);
    expect(snapshot.deleted_routes?.[app.id]).toBeUndefined();
  });

  test("a name can be reused again and again: each deleted app keeps its own tombstone", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    const name = unique("again");
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { app, created } = await store.apps.createOrGet(alice, name);
      expect(created).toBe(true);
      ids.push(app.id);
      await store.apps.delete(app.id, alice);
    }
    expect(new Set(ids).size).toBe(3);
    const slugs = await Promise.all(ids.map(async (id) => (await store.apps.getById(id))!.slug));
    expect(new Set(slugs).size).toBe(3);
    // The latest deleted app holds the name until it is asked for again; the earlier ones are off it.
    expect(slugs.filter((slug) => slug === name)).toEqual([name]);
    expect(await store.apps.getBySlug(name)).toMatchObject({ id: ids[2], state: "deleted" });
    expect((await store.apps.createOrGet(alice, name)).created).toBe(true);
  });

  test("another owner's deleted app keeps its name, and is never handed back as a new app", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    const bob = await user(store, "bob");
    const name = unique("alices");
    const { app: old } = await store.apps.createOrGet(alice, name);
    await store.apps.delete(old.id, alice);

    const answer = await store.apps.createOrGet(bob, name);
    expect(answer.created).toBe(false);
    expect(answer.app).toMatchObject({ id: old.id, slug: name, state: "deleted", owner_user_id: alice.id });
    expect(await store.apps.getById(old.id)).toMatchObject({ slug: name, hostname: old.hostname });
    expect(await store.apps.listForUser(bob)).toEqual([]);
  });

  test("a deleted pull request preview keeps its name (a reopened PR restores it)", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    const { app: parent } = await store.apps.createOrGet(alice, unique("tool"));
    const key = { parentAppId: parent.id, repo: `github:${n}`, prNumber: 4 };
    const slug = unique("pr-4");
    const { generation } = await store.prPreviews.record(key, alice, { action: "opened", at: 1_000 });
    const claim = await store.prPreviews.claim(key, alice, slug, generation);
    if (claim.kind !== "ready") throw new Error(claim.kind);
    await store.prPreviews.record(key, alice, { action: "closed", at: 2_000 });
    expect((await store.apps.getById(claim.app.id))!.state).toBe("deleted");

    const answer = await store.apps.createOrGet(alice, slug);
    expect(answer.created).toBe(false);
    expect(answer.app).toMatchObject({ id: claim.app.id, slug, state: "deleted" });
    // Reopened, the preview comes back under its own name.
    const reopened = await store.prPreviews.record(key, alice, { action: "reopened", at: 3_000 });
    const restored = await store.prPreviews.claim(key, alice, slug, reopened.generation);
    expect(restored).toMatchObject({ kind: "ready", restored: true });
    expect((await store.apps.getById(claim.app.id))!).toMatchObject({ slug, state: "active" });
  });

  test("a create that is refused after the name was found frees nothing", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    const name = unique("refused");
    const { app: old } = await store.apps.createOrGet(alice, name);
    await store.apps.delete(old.id, alice);

    await expect(
      store.db.transaction((tx) =>
        store.apps.createOrGet(alice, name, tx, {
          admit: async () => {
            throw new Error("over a quota");
          },
        }),
      ),
    ).rejects.toThrow("over a quota");
    expect(await store.apps.getById(old.id)).toMatchObject({ slug: name, hostname: old.hostname, state: "deleted" });
    expect((await store.apps.getBySlug(name))!.id).toBe(old.id);
  });

  test("renaming an app to a deleted app's name of the same owner works; to another owner's it doesn't", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    const bob = await user(store, "bob");
    const name = unique("renamed");
    const { app: old } = await store.apps.createOrGet(alice, name);
    await store.apps.delete(old.id, alice);
    const { app: other } = await store.apps.createOrGet(alice, unique("other"));
    const { app: bobs } = await store.apps.createOrGet(bob, unique("bobs"));

    await expect(store.apps.rename(bobs.id, name, bob)).rejects.toMatchObject({ code: "slug_in_use" });
    expect((await store.apps.getById(old.id))!.slug).toBe(name);

    const renamed = await store.apps.rename(other.id, name, alice);
    expect(renamed).toMatchObject({ id: other.id, slug: name, hostname: old.hostname });
    expect(await store.apps.getById(old.id)).toMatchObject({ state: "deleted" });
    expect((await store.apps.getById(old.id))!.slug).not.toBe(name);
  });

  test("two creates of the deleted name at once make one app: the other is told it exists", async () => {
    const [first, second] = backend().stores;
    const alice = await user(first, "alice");
    const name = unique("raced");
    const { app: old } = await first.apps.createOrGet(alice, name);
    await first.apps.delete(old.id, alice);

    const results = await Promise.all([first.apps.createOrGet(alice, name), second.apps.createOrGet(alice, name)]);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    const [winner] = results.filter((r) => r.created);
    expect(results.every((r) => r.app.id === winner!.app.id)).toBe(true);
    expect(winner!.app.id).not.toBe(old.id);
    expect((await first.apps.getById(old.id))!.state).toBe("deleted");
  });

  test("an app an operator holds keeps its name when its owner deletes it: no fresh, unheld app at the same URL", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    const name = unique("phish");
    const { app: old } = await store.apps.createOrGet(alice, name);
    await store.abuse.operatorQuarantineApp(old.id, "ops@easier.test", "reported phishing");
    await store.apps.delete(old.id, alice);
    expect(await store.apps.nameHold((await store.apps.getById(old.id))!)).toBe("review");

    const again = await store.apps.createOrGet(alice, name);
    expect(again.created).toBe(false);
    expect(again.app).toMatchObject({ id: old.id, slug: name, hostname: old.hostname, state: "deleted" });
    expect(await store.apps.getById(old.id)).toMatchObject({ slug: name, operator_quarantined: true });
    expect((await store.audit.listAppLogs(old.id)).map((e) => e.event_type)).not.toContain("app.name.released");

    // Nor by renaming another app to it.
    const { app: other } = await store.apps.createOrGet(alice, unique("other"));
    await expect(store.apps.rename(other.id, name, alice)).rejects.toMatchObject({ code: "name_held_for_review", status: 409 });
    expect((await store.apps.getById(old.id))!.slug).toBe(name);
    expect((await store.apps.getById(other.id))!.slug).not.toBe(name);
  });

  test("an app a content scan flagged and nobody cleared keeps its name when deleted; a cleared flag frees it", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    const name = unique("flagged");
    const { app: old } = await store.apps.createOrGet(alice, name);
    await store.db.run(
      "UPDATE apps SET content_flagged_at = ?, content_flag_summary = ? WHERE id = ?",
      Date.now(),
      "looks like a sign-in page",
      old.id,
    );
    await store.apps.delete(old.id, alice);

    const held = await store.apps.createOrGet(alice, name);
    expect(held).toMatchObject({ created: false, app: { id: old.id, slug: name } });
    expect(await store.apps.nameHold(held.app)).toBe("review");

    await store.db.run("UPDATE apps SET content_flagged_at = 0, content_flag_summary = '' WHERE id = ?", old.id);
    const freed = await store.apps.createOrGet(alice, name);
    expect(freed.created).toBe(true);
    expect(freed.app.id).not.toBe(old.id);
  });

  test("an app with an open abuse report keeps its name when its owner deletes it; a resolved or dismissed report frees it", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    // Reported, and deleted before an operator acted: the quarantine can't be applied to a deleted app any more.
    const name = unique("reported");
    const { app: old } = await store.apps.createOrGet(alice, name);
    const report = await store.abuse.createReport({ app: old, source: "user", reason: "phishing", details: "fake sign-in" });
    await store.apps.delete(old.id, alice);
    await expect(store.abuse.operatorQuarantineApp(old.id, "ops@easier.test", "late")).rejects.toMatchObject({ code: "app_not_found" });
    expect(await store.apps.nameHold((await store.apps.getById(old.id))!)).toBe("review");

    const held = await store.apps.createOrGet(alice, name);
    expect(held).toMatchObject({ created: false, app: { id: old.id, slug: name, state: "deleted" } });
    expect((await store.audit.listAppLogs(old.id)).map((e) => e.event_type)).not.toContain("app.name.released");
    const { app: other } = await store.apps.createOrGet(alice, unique("other"));
    await expect(store.apps.rename(other.id, name, alice)).rejects.toMatchObject({ code: "name_held_for_review", status: 409 });
    expect((await store.apps.getById(old.id))!.slug).toBe(name);

    // The operator closes the report: the name is free.
    await store.abuse.resolveReport(report.id, "resolved", "ops@easier.test", "app deleted by its owner");
    expect(await store.apps.nameHold((await store.apps.getById(old.id))!)).toBeNull();
    const freed = await store.apps.createOrGet(alice, name);
    expect(freed.created).toBe(true);
    expect(freed.app.id).not.toBe(old.id);

    // A dismissed report doesn't hold it either; a report of another app doesn't hold this one.
    const dismissedName = unique("dismissed");
    const { app: noisy } = await store.apps.createOrGet(alice, dismissedName);
    const dismissed = await store.abuse.createReport({ app: noisy, source: "scanner", reason: "content_scan", details: "" });
    await store.abuse.resolveReport(dismissed.id, "dismissed", "ops@easier.test");
    await store.abuse.createReport({ app: freed.app, source: "user", reason: "spam", details: "" });
    await store.apps.delete(noisy.id, alice);
    expect(await store.apps.nameHold((await store.apps.getById(noisy.id))!)).toBeNull();
    expect((await store.apps.createOrGet(alice, dismissedName)).created).toBe(true);
  });

  test("renaming to the owner's held deleted app's name: the owner is told it is held, anyone else just that it is taken", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    const bob = await user(store, "bob");
    const name = unique("held-private");
    const { app: old } = await store.apps.createOrGet(alice, name);
    await store.abuse.operatorQuarantineApp(old.id, "ops@easier.test", "reported phishing");
    await store.apps.delete(old.id, alice);
    const { app: live } = await store.apps.createOrGet(alice, unique("live"));
    await store.db.run(
      "INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at) VALUES (?, 'user', ?, 'editor', ?, ?)",
      live.id,
      bob.id,
      alice.id,
      new Date().toISOString(),
    );

    // An editor of the live app isn't the owner of the deleted one: nothing says it is held, or under review.
    const asEditor = await store.apps.rename(live.id, name, bob).then(
      () => null,
      (e: unknown) => e as { code: string; status: number; message: string },
    );
    expect(asEditor).toMatchObject({ code: "slug_in_use", status: 409 });
    expect(asEditor!.message).not.toMatch(/deleted|review/i);
    expect((await store.apps.getById(live.id))!.slug).not.toBe(name);

    await expect(store.apps.rename(live.id, name, alice)).rejects.toMatchObject({ code: "name_held_for_review", status: 409 });
    expect((await store.apps.getById(old.id))!.slug).toBe(name);
  });

  // Issue #62: renaming a LIVE app that is held for review would free its URL for a fresh, unheld app to serve the same
  // content, so the rename is refused for as long as the hold lasts.
  const refusedRename = { code: "held_for_review", status: 409 };

  test("an app an operator holds can't be renamed away from its URL; resumed, it can", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    const name = unique("held-live");
    const { app } = await store.apps.createOrGet(alice, name);
    await store.abuse.operatorQuarantineApp(app.id, "ops@easier.test", "reported phishing");

    const refused = await store.apps.rename(app.id, unique("escape"), alice).then(
      () => null,
      (e: unknown) => e as { code: string; status: number; message: string },
    );
    expect(refused).toMatchObject(refusedRename);
    // Accurate for a live app: it is the app that is under review, not a deleted app's name.
    expect(refused!.message).toMatch(/under review/);
    expect(refused!.message).not.toMatch(/deleted/i);
    expect(await store.apps.getById(app.id)).toMatchObject({ slug: name, hostname: app.hostname, route_version: app.route_version });
    expect((await store.audit.listAppLogs(app.id)).map((e) => e.event_type)).not.toContain("app.renamed");
    // The name is still taken: nobody can create a second app at the held URL.
    expect((await store.apps.createOrGet(alice, name)).created).toBe(false);

    await store.abuse.operatorResumeApp(app.id, "ops@easier.test", "verified");
    const to = unique("moved");
    expect((await store.apps.rename(app.id, to, alice)).slug).toBe(to);
  });

  test("an app a content scan flagged can't be renamed until the flag is cleared", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    const name = unique("flagged-live");
    const { app } = await store.apps.createOrGet(alice, name);
    await store.db.run(
      "UPDATE apps SET content_flagged_at = ?, content_flag_summary = ? WHERE id = ?",
      Date.now(),
      "looks like a sign-in page",
      app.id,
    );
    await expect(store.apps.rename(app.id, unique("escape"), alice)).rejects.toMatchObject(refusedRename);
    expect((await store.apps.getById(app.id))!.slug).toBe(name);

    await store.abuse.clearAppContentFlag(app.id, "ops@easier.test", "verified false positive");
    const to = unique("moved");
    expect((await store.apps.rename(app.id, to, alice)).slug).toBe(to);
  });

  test("an app with an open abuse report can't be renamed until the report is closed (resolved or dismissed)", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    const name = unique("reported-live");
    const { app } = await store.apps.createOrGet(alice, name);
    const report = await store.abuse.createReport({ app, source: "user", reason: "phishing", details: "fake sign-in" });
    // A report of another app doesn't hold this one; a report of this one does, whatever the app's state.
    const { app: bystander } = await store.apps.createOrGet(alice, unique("bystander"));
    const bystanderTo = unique("bystander-moved");
    expect((await store.apps.rename(bystander.id, bystanderTo, alice)).slug).toBe(bystanderTo);

    await expect(store.apps.rename(app.id, unique("escape"), alice)).rejects.toMatchObject(refusedRename);
    expect((await store.apps.getById(app.id))!.slug).toBe(name);

    await store.abuse.resolveReport(report.id, "resolved", "ops@easier.test", "looked at it");
    const to = unique("moved");
    expect((await store.apps.rename(app.id, to, alice)).slug).toBe(to);

    const second = await store.abuse.createReport({ app: (await store.apps.getById(app.id))!, source: "scanner", reason: "content_scan", details: "" });
    await expect(store.apps.rename(app.id, unique("escape"), alice)).rejects.toMatchObject(refusedRename);
    await store.abuse.resolveReport(second.id, "dismissed", "ops@easier.test");
    const again = unique("moved-again");
    expect((await store.apps.rename(app.id, again, alice)).slug).toBe(again);
  });

  test("a held app's rename is refused before anything else: its hold shows even when the new name is taken or held", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    const taken = unique("taken");
    await store.apps.createOrGet(alice, taken);
    const { app } = await store.apps.createOrGet(alice, unique("held-first"));
    await store.abuse.operatorQuarantineApp(app.id, "ops@easier.test", "reported phishing");
    await expect(store.apps.rename(app.id, taken, alice)).rejects.toMatchObject(refusedRename);
  });

  test("a preview its owner deleted by hand is never restored by a claim, so its name is free; a claim doesn't revive it", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    const { app: parent } = await store.apps.createOrGet(alice, unique("tool"));
    const key = { parentAppId: parent.id, repo: `github:${n}`, prNumber: 8 };
    const slug = unique("pr-8");
    const { generation } = await store.prPreviews.record(key, alice, { action: "opened", at: 1_000 });
    const claim = await store.prPreviews.claim(key, alice, slug, generation);
    if (claim.kind !== "ready") throw new Error(claim.kind);
    await store.apps.delete(claim.app.id, alice);
    expect(await store.apps.nameHold((await store.apps.getById(claim.app.id))!)).toBeNull();

    const { app, created } = await store.apps.createOrGet(alice, slug);
    expect(created).toBe(true);
    expect(app.id).not.toBe(claim.app.id);
    expect((await store.apps.getById(claim.app.id))!.slug).not.toBe(slug);

    // The PR's next event still finds its preview deleted (the claim never restores it), and takes nothing of the new app.
    const next = await store.prPreviews.record(key, alice, { action: "synchronize", at: 2_000 });
    expect((await store.prPreviews.claim(key, alice, slug, next.generation)).kind).toBe("deleted");
    expect((await store.apps.getBySlug(slug))!.id).toBe(app.id);
  });

  test("a released app's placeholder name can't be asked for: create and rename never make it", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    const name = unique("placeholder");
    const { app: old } = await store.apps.createOrGet(alice, name);
    await store.apps.delete(old.id, alice);
    const { app: fresh } = await store.apps.createOrGet(alice, name);
    const placeholder = (await store.apps.getById(old.id))!.slug;

    expect(placeholder.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(isValidSlugLabel(placeholder)).toBe(true);
    expect(slugify(placeholder)).not.toBe(placeholder);
    expect(slugify(placeholder.toUpperCase())).not.toBe(placeholder);
    expect(slugify(` ${placeholder}!`)).not.toBe(placeholder);

    const asked = await store.apps.createOrGet(alice, placeholder);
    expect(asked.created).toBe(true);
    expect(asked.app.id).not.toBe(old.id);
    expect(asked.app.slug).toBe(slugify(placeholder));
    await store.apps.delete(asked.app.id, alice);
    const renamed = await store.apps.rename(fresh.id, placeholder, alice);
    expect(renamed.slug).toBe(slugify(placeholder));
    expect((await store.apps.getById(old.id))!.slug).toBe(placeholder);
  });

  test("with room for one app, two creates of the only (deleted) app's name make one app and refuse nobody", async () => {
    const [first, second] = backend().stores;
    const alice = await user(first, "alice");
    await first.quotas.setOverrides(alice.id, { active_apps: 1 }, "ops@easier.test", "test");
    const name = unique("only");
    const { app: old } = await first.apps.createOrGet(alice, name);
    await first.apps.delete(old.id, alice);

    // The loser checks nothing against the quota the winner just used: the name is the winner's app by then.
    const results = await Promise.all([first.apps.createOrGet(alice, name), second.apps.createOrGet(alice, name)]);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(results[0]!.app.id).toBe(results[1]!.app.id);
    expect(results[0]!.app.id).not.toBe(old.id);
    expect(await first.quotas.activeApps(first.db, alice.id)).toBe(1);
    // A name that is really over the quota is still refused, and frees nothing of the deleted app's.
    await first.apps.delete(results[0]!.app.id, alice);
    const { app: another } = await first.apps.createOrGet(alice, unique("another"));
    const refused = await first.apps.createOrGet(alice, name).then(
      () => null,
      (e: unknown) => e as { code?: string },
    );
    expect(refused?.code).toBe("quota_exceeded");
    expect((await first.apps.getBySlug(name))!.state).toBe("deleted");
    expect(another.state).toBe("active");
  });

  test("the audit of a released name records who asked: a person, their agent, or a pull request's event", async () => {
    const [store] = backend().stores;
    const alice = await user(store, "alice");
    for (const actorType of ["human", "agent", "git"] as const) {
      const name = unique(`audited-${actorType}`);
      const { app: old } = await store.apps.createOrGet(alice, name);
      await store.apps.delete(old.id, alice);
      await store.db.transaction((tx) => store.apps.createOrGet(alice, name, tx, { actorType }));
      const released = (await store.audit.listAppLogs(old.id)).find((e) => e.event_type === "app.name.released");
      expect([actorType, released?.actor_type]).toEqual([actorType, actorType]);
    }
  });
}
