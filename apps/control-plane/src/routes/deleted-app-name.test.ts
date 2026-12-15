import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore, type UserRecord } from "../store/index.ts";

const BASE = "http://localhost:4000";
let dir: string;
let store: ControlPlaneStore;
let handle: (req: Request) => Promise<Response>;
let alice: UserRecord;
let aliceToken: string;
let bobToken: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-deleted-name-routes-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  handle = createControlPlaneHandler(store, new IapSseHub(store.db), { iapPort: 8080, webOrigin: "http://localhost:3000" });
  alice = await store.users.upsert("alice@acme.com");
  const bob = await store.users.upsert("bob@acme.com");
  aliceToken = (await store.sessions.createToken(alice.id, "session")).token;
  bobToken = (await store.sessions.createToken(bob.id, "session")).token;
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const api = (token: string, method: string, path: string, body?: unknown) =>
  handle(
    new Request(`${BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

type Created = { app: { id: string; slug: string; state: string; url: string }; created: boolean };

describe("POST /v1/apps with the name of a deleted app", () => {
  test("the owner gets a new app (201); the deleted one stays deleted and unreachable by its id", async () => {
    const first = await api(aliceToken, "POST", "/v1/apps", { name: "reborn" });
    expect(first.status).toBe(201);
    const old = ((await first.json()) as Created).app;
    expect((await api(aliceToken, "DELETE", `/v1/apps/${old.id}`)).status).toBe(200);

    const again = await api(aliceToken, "POST", "/v1/apps", { name: "reborn" });
    expect(again.status).toBe(201);
    const body = (await again.json()) as Created;
    expect(body.created).toBe(true);
    expect(body.app).toMatchObject({ slug: "reborn", state: "active", url: old.url });
    expect(body.app.id).not.toBe(old.id);

    // Everything on the old id is still gone, whatever the name now means.
    for (const [method, path] of [
      ["GET", `/v1/apps/${old.id}/status`],
      ["DELETE", `/v1/apps/${old.id}`],
      ["PATCH", `/v1/apps/${old.id}`],
    ] as const) {
      const res = await api(aliceToken, method, path, method === "PATCH" ? { slug: "x" } : undefined);
      expect([path, res.status, ((await res.json()) as { error: string }).error]).toEqual([path, 404, "app_not_found"]);
    }
    expect(((await (await api(aliceToken, "GET", "/v1/apps")).json()) as { apps: Array<{ id: string }> }).apps.map((a) => a.id)).toEqual([
      body.app.id,
    ]);
    // By its name, the new app answers; asked to create it again, the same one answers (200, not created).
    expect((await api(aliceToken, "GET", "/v1/apps/reborn/status")).status).toBe(200);
    const third = await api(aliceToken, "POST", "/v1/apps", { name: "reborn" });
    expect(third.status).toBe(200);
    expect(((await third.json()) as Created).app.id).toBe(body.app.id);
  });

  test("the IAPs hear the old route deleted, then the new one under the same hostname, as a different app", async () => {
    const old = ((await (await api(aliceToken, "POST", "/v1/apps", { name: "events" })).json()) as Created).app;
    await api(aliceToken, "DELETE", `/v1/apps/${old.id}`);
    const fresh = ((await (await api(aliceToken, "POST", "/v1/apps", { name: "events" })).json()) as Created).app;
    const events = (await store.db.all<{ event_json: string }>("SELECT event_json FROM iap_events ORDER BY seq ASC")).map(
      (row) => JSON.parse(row.event_json) as { type: string; app_id?: string; route?: { app_id: string; hostname: string; route_version: number } },
    );
    const at = (match: (e: (typeof events)[number]) => boolean) => events.findIndex(match);
    const deleted = at((e) => e.type === "route.delete" && e.app_id === old.id);
    const upserted = at((e) => e.type === "route.upsert" && e.route?.app_id === fresh.id);
    expect(deleted).toBeGreaterThanOrEqual(0);
    expect(upserted).toBeGreaterThan(deleted);
    // No route event of the old app names the hostname after its delete.
    expect(events.slice(deleted + 1).some((e) => e.route?.app_id === old.id)).toBe(false);
    expect(events[upserted]!.route!.hostname).toBe(new URL(old.url).hostname);
  });

  test("another owner's deleted app is never handed back: still 403, and the name stays held", async () => {
    const mine = ((await (await api(aliceToken, "POST", "/v1/apps", { name: "alices-gone" })).json()) as Created).app;
    await api(aliceToken, "DELETE", `/v1/apps/${mine.id}`);
    const res = await api(bobToken, "POST", "/v1/apps", { name: "alices-gone" });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("app_slug_taken_or_forbidden");
    expect((await store.apps.getById(mine.id))!.slug).toBe("alices-gone");
  });

  test("a deleted pull request preview holds its name: 409 name_held_by_deleted_app, not the deleted app", async () => {
    const parent = ((await (await api(aliceToken, "POST", "/v1/apps", { name: "previewed" })).json()) as Created).app;
    const key = { parentAppId: parent.id, repo: "github:77", prNumber: 3 };
    const { generation } = await store.prPreviews.record(key, alice, { action: "opened", at: 1_000 });
    const claim = await store.prPreviews.claim(key, alice, "pr-3-previewed", generation);
    if (claim.kind !== "ready") throw new Error(claim.kind);
    await store.prPreviews.record(key, alice, { action: "closed", at: 2_000 });

    const res = await api(aliceToken, "POST", "/v1/apps", { name: "pr-3-previewed" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; message: string; app?: unknown };
    expect(body.error).toBe("name_held_by_deleted_app");
    expect(body.message).toContain("pr-3-previewed");
    expect(body.app).toBeUndefined();
  });

  test("an editor of another owner's deleted app gets the 403 of any taken name, not a 409 that says what it was", async () => {
    const mine = ((await (await api(aliceToken, "POST", "/v1/apps", { name: "shared-gone" })).json()) as Created).app;
    const bob = await store.users.upsert("bob@acme.com");
    // Grants survive an app's delete.
    await store.db.run(
      "INSERT INTO app_acl_grants (app_id, principal_type, principal_id, role, granted_by, created_at) VALUES (?, 'user', ?, 'editor', ?, ?)",
      mine.id,
      bob.id,
      alice.id,
      new Date().toISOString(),
    );
    await api(aliceToken, "DELETE", `/v1/apps/${mine.id}`);
    expect(await store.apps.canEdit((await store.apps.getById(mine.id))!, bob)).toBe(true);

    const res = await api(bobToken, "POST", "/v1/apps", { name: "shared-gone" });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("app_slug_taken_or_forbidden");
    expect((await store.apps.getById(mine.id))!.slug).toBe("shared-gone");
  });

  test("an app an operator holds keeps its name when the owner deletes it: 409 name_held_for_review, no new app", async () => {
    const phish = ((await (await api(aliceToken, "POST", "/v1/apps", { name: "reported-site" })).json()) as Created).app;
    await store.abuse.operatorQuarantineApp(phish.id, "ops@easier.test", "reported phishing");
    expect((await api(aliceToken, "DELETE", `/v1/apps/${phish.id}`)).status).toBe(200);

    const res = await api(aliceToken, "POST", "/v1/apps", { name: "reported-site" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; message: string; app?: unknown };
    expect(body.error).toBe("name_held_for_review");
    expect(body.message).toContain("reported-site");
    expect(body.message).not.toContain("pull request");
    expect(body.app).toBeUndefined();
    expect((await store.apps.getBySlug("reported-site"))!.id).toBe(phish.id);

    // Another owner still can't tell: the plain 403.
    const bobs = await api(bobToken, "POST", "/v1/apps", { name: "reported-site" });
    expect([bobs.status, ((await bobs.json()) as { error: string }).error]).toEqual([403, "app_slug_taken_or_forbidden"]);

    // Nor does a rename take it.
    const live = ((await (await api(aliceToken, "POST", "/v1/apps", { name: "wants-it" })).json()) as Created).app;
    const renamed = await api(aliceToken, "PATCH", `/v1/apps/${live.id}`, { slug: "reported-site" });
    expect(renamed.status).toBe(409);
    expect(((await renamed.json()) as { error: string }).error).toBe("name_held_for_review");
  });

  test("a preview the owner deleted by hand gives its name up (a claim never restores it)", async () => {
    const parent = ((await (await api(aliceToken, "POST", "/v1/apps", { name: "hand-parent" })).json()) as Created).app;
    const key = { parentAppId: parent.id, repo: "github:78", prNumber: 6 };
    const { generation } = await store.prPreviews.record(key, alice, { action: "opened", at: 1_000 });
    const claim = await store.prPreviews.claim(key, alice, "pr-6-hand", generation);
    if (claim.kind !== "ready") throw new Error(claim.kind);
    await store.apps.delete(claim.app.id, alice);

    const res = await api(aliceToken, "POST", "/v1/apps", { name: "pr-6-hand" });
    expect(res.status).toBe(201);
    expect(((await res.json()) as Created).app.id).not.toBe(claim.app.id);
  });

  test("renaming an app that is held for review is refused with 409 held_for_review, until the hold is lifted (PATCH)", async () => {
    const held = ((await (await api(aliceToken, "POST", "/v1/apps", { name: "held-live-site" })).json()) as Created).app;
    await store.abuse.operatorQuarantineApp(held.id, "ops@easier.test", "reported phishing");

    const res = await api(aliceToken, "PATCH", `/v1/apps/${held.id}`, { slug: "escaped-site" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("held_for_review");
    expect(body.message).toBe("This app is under review, so it can't be renamed until the review is done. Its current name stays with it until then.");
    expect(body.message).not.toMatch(/deleted/i);
    expect((await store.apps.getById(held.id))!.slug).toBe("held-live-site");
    // The URL stays taken: it can't be created again either.
    expect(((await (await api(aliceToken, "POST", "/v1/apps", { name: "held-live-site" })).json()) as Created).created).toBe(false);

    await store.abuse.operatorResumeApp(held.id, "ops@easier.test", "verified");
    const ok = await api(aliceToken, "PATCH", `/v1/apps/${held.id}`, { slug: "escaped-site" });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { app: { slug: string } }).app.slug).toBe("escaped-site");
  });

  test("renaming an app with an open abuse report is refused too (PATCH)", async () => {
    const app = ((await (await api(aliceToken, "POST", "/v1/apps", { name: "reported-live-site" })).json()) as Created).app;
    const report = await store.abuse.createReport({
      app: (await store.apps.getById(app.id))!,
      source: "user",
      reason: "phishing",
      details: "fake sign-in",
    });
    const res = await api(aliceToken, "PATCH", `/v1/apps/${app.id}`, { slug: "unreported-site" });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([409, "held_for_review"]);

    await store.abuse.resolveReport(report.id, "resolved", "ops@easier.test", "looked at it");
    expect((await api(aliceToken, "PATCH", `/v1/apps/${app.id}`, { slug: "unreported-site" })).status).toBe(200);
  });

  test("renaming an app to the name of the owner's deleted app works (PATCH)", async () => {
    const gone = ((await (await api(aliceToken, "POST", "/v1/apps", { name: "old-name" })).json()) as Created).app;
    await api(aliceToken, "DELETE", `/v1/apps/${gone.id}`);
    const live = ((await (await api(aliceToken, "POST", "/v1/apps", { name: "other-name" })).json()) as Created).app;
    const res = await api(aliceToken, "PATCH", `/v1/apps/${live.id}`, { slug: "old-name" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { app: { id: string; slug: string } }).app).toMatchObject({ id: live.id, slug: "old-name" });
  });
});
