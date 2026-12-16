import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore } from "./index.ts";

let dir: string;
let store: ControlPlaneStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-store-test-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const grant = (appId: string, principalType: string, principalId: string, role: string, createdAt: string) =>
  store.db.run(
    `INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at)
     VALUES (?, ?, ?, ?, 'test', ?)`,
    appId,
    principalType,
    principalId,
    role,
    createdAt,
  );

describe("Apps.listForUser", () => {
  test("returns exactly the apps the user can see, with their role and grants", async () => {
    const owner = await store.users.upsert("owner@acme.com");
    const viewer = await store.users.upsert("viewer@acme.com");

    const { app: own } = await store.apps.createOrGet(viewer, "own");
    const { app: invited } = await store.apps.createOrGet(owner, "invited");
    await grant(invited.id, "invite_email", "Viewer@ACME.com", "editor", "2030-01-01T00:00:00.000Z");
    const { app: byUserId } = await store.apps.createOrGet(owner, "by-user-id");
    await grant(byUserId.id, "user", viewer.id, "user", "2030-01-01T00:00:00.000Z");
    const { app: sameOrg } = await store.apps.createOrGet(owner, "same-org");
    await store.apps.updateSharing(sameOrg.id, owner, { visibility: "org" });
    const outsider = await store.users.upsert("someone@other.org");
    await store.abuse.approvePublicSharing(outsider.id, "ops@easier.test", "test");
    const { app: otherOrg } = await store.apps.createOrGet(outsider, "other-org");
    await store.apps.updateSharing(otherOrg.id, outsider, { visibility: "org" });
    const { app: publicApp } = await store.apps.createOrGet(outsider, "public");
    await store.apps.updateSharing(publicApp.id, outsider, { visibility: "public" });
    await store.apps.createOrGet(owner, "restricted");
    const { app: deleted } = await store.apps.createOrGet(viewer, "deleted");
    await store.apps.delete(deleted.id, viewer);

    const listed = await store.apps.listForUser(viewer);
    const roles = Object.fromEntries(listed.map((a) => [a.slug, a.role]));
    expect(roles).toEqual({
      own: "owner",
      invited: "editor",
      "by-user-id": "user",
      "same-org": "user",
      public: "user",
    });
    expect(listed.map((a) => a.id)).not.toContain(otherOrg.id);
    expect(listed.map((a) => a.id)).not.toContain(deleted.id);

    for (const app of listed) {
      expect(app.grants).toEqual(await store.apps.grants(app.id));
      expect(app.role).toBe((await store.apps.roleOf(app, viewer))!);
    }
    expect(listed.find((a) => a.id === own.id)!.grants).toEqual([
      { principal_type: "invite_email", principal_id: "viewer@acme.com", role: "owner" },
    ]);

    // Newest first, like before.
    const createdAt = listed.map((a) => a.created_at);
    expect(createdAt).toEqual([...createdAt].sort().reverse());
  });

  test("says when each app was last deployed: its newest release that went live, whatever it serves now", async () => {
    const owner = await store.users.upsert("owner@acme.com");
    const files = { "index.html": new TextEncoder().encode("<h1>hi</h1>") };
    const { app: fresh } = await store.apps.createOrGet(owner, "fresh");
    const { app } = await store.apps.createOrGet(owner, "deployed");
    const first = await store.releases.create(app, owner, files, { actorType: "human" });
    const afterFirst = await store.releases.activate(app, first, owner, "human", "deployed");
    const second = await store.releases.create(afterFirst, owner, files, { actorType: "human" });
    const afterSecond = await store.releases.activate(afterFirst, second, owner, "human", "deployed");
    // Staged and never activated (a build that failed): not a deploy that happened.
    const failed = await store.releases.create(afterSecond, owner, files, { actorType: "human" });
    // Distinct times (the releases above may share a millisecond): only the second's is the answer.
    const at = (id: string, iso: string) => store.db.run("UPDATE releases SET created_at = ? WHERE id = ?", iso, id);
    await at(first.id, "2030-01-01T00:00:00.000Z");
    await at(second.id, "2030-01-02T00:00:00.000Z");
    await at(failed.id, "2030-01-03T00:00:00.000Z");
    // A rollback serves the first release again; the app was still last deployed with the second.
    await store.releases.activate(afterSecond, first, owner, "human", "rolled_back");

    const listed = await store.apps.listForUser(owner);
    expect(listed.find((a) => a.id === fresh.id)!.last_deployed_at).toBeNull();
    expect(listed.find((a) => a.id === app.id)!.last_deployed_at).toBe("2030-01-02T00:00:00.000Z");
  });

  test("a user who sees nothing gets an empty list", async () => {
    const owner = await store.users.upsert("owner@acme.com");
    await store.apps.createOrGet(owner, "restricted");
    expect(await store.apps.listForUser(await store.users.upsert("nobody@else.io"))).toEqual([]);
  });
});

describe("DataPlane.snapshot", () => {
  test("groups grants per app in creation order and only includes the requested env", async () => {
    const owner = await store.users.upsert("owner@acme.com");
    const { app: a } = await store.apps.createOrGet(owner, "app-a");
    const { app: b } = await store.apps.createOrGet(owner, "app-b");
    const { app: elsewhere } = await store.apps.createOrGet(owner, "elsewhere");
    const { app: gone } = await store.apps.createOrGet(owner, "gone");
    await store.db.run("UPDATE apps SET env_id = 'other-env' WHERE id = ?", elsewhere.id);
    await store.apps.delete(gone.id, owner);

    await grant(a.id, "invite_email", "zed@acme.com", "user", "2030-01-02T00:00:00.000Z");
    await grant(b.id, "invite_email", "amy@acme.com", "editor", "2030-01-03T00:00:00.000Z");
    await grant(a.id, "invite_email", "amy@acme.com", "editor", "2030-01-01T00:00:00.000Z");
    await grant(elsewhere.id, "invite_email", "spy@acme.com", "user", "2030-01-01T00:00:00.000Z");

    const snap = await store.dataplane.snapshot("local");
    expect(snap.routes.map((r) => r.app_id).sort()).toEqual([a.id, b.id].sort());
    const acls = Object.fromEntries(snap.acls.map((acl) => [acl.app_id, acl.grants.map((g) => g.principal_id)]));
    expect(acls).toEqual({
      [a.id]: ["owner@acme.com", "amy@acme.com", "zed@acme.com"],
      [b.id]: ["owner@acme.com", "amy@acme.com"],
    });
    for (const acl of snap.acls) {
      expect(acl).toEqual(await store.dataplane.aclRecord((await store.apps.getById(acl.app_id))!));
    }

    const other = await store.dataplane.snapshot("other-env");
    expect(other.routes.map((r) => r.app_id)).toEqual([elsewhere.id]);
    expect(other.acls[0]!.grants.map((g) => g.principal_id)).toEqual(["owner@acme.com", "spy@acme.com"]);
  });
});
