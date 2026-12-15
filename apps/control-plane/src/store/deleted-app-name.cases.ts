/**
 * A deleted app gives up its name (issue #59): creating (or renaming to) the name of one of the owner's deleted apps
 * makes a new app. Cases shared by the SQLite (deleted-app-name.test.ts) and Postgres (deleted-app-name.pg.test.ts)
 * suites; on Postgres the race runs through two stores (two connection pools).
 */
import { expect, test } from "bun:test";
import { isValidHostname, isValidSlugLabel } from "./apps.ts";
import { MAX_SLUG_LENGTH } from "./records.ts";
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
    expect(gone.slug.length).toBeGreaterThan(MAX_SLUG_LENGTH);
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
}
