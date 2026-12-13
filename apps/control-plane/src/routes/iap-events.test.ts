/**
 * IAP sync events of the API's route, ACL and state changes commit with the change, through the outbox (issues #19 and
 * #22): nothing is broadcast after the commit, so a crash after it can't lose an event, a forced outbox failure rolls
 * the change back, and every ACL event carries the `acl_epoch` its change committed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IapSyncEvent } from "@easier/schema";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore, type AppRecord } from "../store/index.ts";
import { failInTransactions, outboxInsert } from "../testing/pause.ts";

let dir: string;
let store: ControlPlaneStore;
let sse: IapSseHub;
let handle: (req: Request) => Promise<Response>;
let token: string;
let n = 0;

beforeAll(async () => {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  dir = mkdtempSync(join(tmpdir(), "easier-iap-events-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  sse = new IapSseHub(store.db);
  // The request's process "crashes" right after its commit: anything broadcast after it would be lost.
  sse.broadcast = ((event: { type: string }) => {
    if (event.type !== "app.secrets") throw new Error(`${event.type} must commit with its change, not be broadcast`);
    return Promise.resolve();
  }) as typeof sse.broadcast;
  handle = createControlPlaneHandler(store, sse, { iapPort: 8080, webOrigin: "http://localhost:3000" });
  const login = await handle(
    new Request("http://localhost:4000/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@acme.com" }),
    }),
  );
  token = ((await login.json()) as { token: string }).token;
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function api(method: string, path: string, body?: unknown): Request {
  return new Request(`http://localhost:4000${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const outbox = async (): Promise<Array<{ seq: number; event: IapSyncEvent }>> =>
  (await store.db.all<{ seq: number; event_json: string }>("SELECT seq, event_json FROM iap_events ORDER BY seq")).map(
    (r) => ({ seq: Number(r.seq), event: JSON.parse(r.event_json) as IapSyncEvent }),
  );

/** The outbox events about `appId` after seq `after`. */
const eventsOf = async (appId: string, after = 0): Promise<IapSyncEvent[]> =>
  (await outbox())
    .filter(({ seq }) => seq > after)
    .map(({ event }) => event)
    .filter((e) => ("app_id" in e ? e.app_id : "route" in e ? e.route.app_id : "acl" in e ? e.acl.app_id : "") === appId);

const lastSeq = async () => (await outbox()).at(-1)?.seq ?? 0;

async function createApp(): Promise<AppRecord> {
  const res = await handle(api("POST", "/v1/apps", { name: `iap-events-${++n}` }));
  expect(res.status).toBe(201);
  const { app } = (await res.json()) as { app: { id: string } };
  return (await store.apps.getById(app.id))!;
}

/** Runs `fn` with every outbox insert inside a transaction failing. */
async function withOutboxDown<T>(fn: () => Promise<T>): Promise<T> {
  const failing = failInTransactions(store, outboxInsert);
  try {
    return await fn();
  } finally {
    failing.restore();
  }
}

describe("route changes and deletes commit their IAP events", () => {
  test("creating an app commits its route and ACL; with the outbox down nothing is created", async () => {
    const app = await createApp();
    const types = (await eventsOf(app.id)).map((e) => e.type);
    // The ACL first: a route is never served with an ACL older than it.
    expect(types).toEqual(["acl.upsert", "route.upsert"]);

    const res = await withOutboxDown(() => handle(api("POST", "/v1/apps", { name: "never-created" })));
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(await store.apps.getBySlug("never-created")).toBeNull();
  });

  test("a delete's route.delete commits with it and is delivered even though the request's process stops at the commit", async () => {
    const app = await createApp();
    // Another control-plane process, with an IAP stream of the app's environment open.
    const other = new IapSseHub(store.db, { pollIntervalMs: 10 });
    await other.start();
    try {
      const res = other.subscribe(app.env_id, async () => ({ env_id: app.env_id, routes: [], acls: [], revoked_users: {} }));
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      const until = async (needle: string) => {
        const deadline = Date.now() + 3_000;
        while (!text.includes(needle)) {
          if (Date.now() > deadline) throw new Error(`no ${needle} in ${text}`);
          const { value } = await reader.read();
          text += decoder.decode(value);
        }
      };
      await until("event: snapshot");

      const deleted = await handle(api("DELETE", `/v1/apps/${app.id}`));
      expect(deleted.status).toBe(200);
      const after = (await store.apps.getById(app.id))!;
      expect(after.state).toBe("deleted");
      await until("event: route.delete");
      expect(text).toContain(JSON.stringify({ type: "route.delete", app_id: app.id, route_version: after.route_version }));
      await reader.cancel();
    } finally {
      await other.stop();
    }
  });

  test("with the outbox down a delete is rolled back: the app stays live, no event", async () => {
    const app = await createApp();
    const seq = await lastSeq();
    const res = await withOutboxDown(() => handle(api("DELETE", `/v1/apps/${app.id}`)));
    expect(res.status).toBeGreaterThanOrEqual(500);
    const after = (await store.apps.getById(app.id))!;
    expect([after.state, after.route_version]).toEqual([app.state, app.route_version]);
    expect(await eventsOf(app.id, seq)).toEqual([]);
  });

  test("quarantine and resume commit their app.state; with the outbox down the state stays", async () => {
    const app = await createApp();
    let seq = await lastSeq();
    expect((await handle(api("POST", `/v1/apps/${app.id}/quarantine`))).status).toBe(200);
    expect(await eventsOf(app.id, seq)).toEqual([{ type: "app.state", app_id: app.id, state: "quarantined" }]);

    seq = await lastSeq();
    const refused = await withOutboxDown(() => handle(api("POST", `/v1/apps/${app.id}/resume`)));
    expect(refused.status).toBeGreaterThanOrEqual(500);
    expect((await store.apps.getById(app.id))!.state).toBe("quarantined");
    expect(await eventsOf(app.id, seq)).toEqual([]);

    expect((await handle(api("POST", `/v1/apps/${app.id}/resume`))).status).toBe(200);
    expect(await eventsOf(app.id, seq)).toEqual([{ type: "app.state", app_id: app.id, state: "active" }]);
  });

  test("a rename commits its new route; with the outbox down the old hostname stays", async () => {
    const app = await createApp();
    const seq = await lastSeq();
    const refused = await withOutboxDown(() => handle(api("PATCH", `/v1/apps/${app.id}`, { slug: `renamed-${n}` })));
    expect(refused.status).toBeGreaterThanOrEqual(500);
    expect((await store.apps.getById(app.id))!.hostname).toBe(app.hostname);

    expect((await handle(api("PATCH", `/v1/apps/${app.id}`, { slug: `renamed-${n}` }))).status).toBe(200);
    const renamed = (await store.apps.getById(app.id))!;
    const events = await eventsOf(app.id, seq);
    expect(events).toEqual([{ type: "route.upsert", route: store.dataplane.routeRecord(renamed) }]);
    expect(renamed.route_version).toBe(app.route_version + 1);
  });

  test("a static deploy commits its route and ACL with the activation; with the outbox down nothing goes live", async () => {
    const app = await createApp();
    let seq = await lastSeq();
    const refused = await withOutboxDown(() =>
      handle(api("POST", `/v1/apps/${app.id}/deploy`, { files: { "index.html": "never live" } })),
    );
    expect(refused.status).toBeGreaterThanOrEqual(500);
    expect((await store.apps.getById(app.id))!.active_release_id).toBe("");
    expect(await eventsOf(app.id, seq)).toEqual([]);

    seq = await lastSeq();
    const res = await handle(api("POST", `/v1/apps/${app.id}/deploy`, { files: { "index.html": "live" } }));
    expect(res.status).toBe(200);
    const live = (await store.apps.getById(app.id))!;
    expect(live.active_release_id).not.toBe("");
    expect(await eventsOf(app.id, seq)).toEqual([
      { type: "acl.upsert", acl: await store.dataplane.aclRecord(live) },
      { type: "route.upsert", route: store.dataplane.routeRecord(live) },
    ]);
  });
});

describe("ACL changes commit their acl.upsert, with the epoch they committed", () => {
  const aclEvents = async (appId: string, after = 0) =>
    (await eventsOf(appId, after)).flatMap((e) => (e.type === "acl.upsert" ? [e.acl] : []));

  test("a sharing change; with the outbox down it is rolled back", async () => {
    const app = await createApp();
    let seq = await lastSeq();
    const refused = await withOutboxDown(() =>
      handle(api("PUT", `/v1/apps/${app.id}/shares`, { grant: { email: "bob@acme.com", role: "user" } })),
    );
    expect(refused.status).toBeGreaterThanOrEqual(500);
    expect((await store.apps.getById(app.id))!.acl_epoch).toBe(app.acl_epoch);
    expect((await store.apps.grants(app.id)).map((g) => g.principal_id)).not.toContain("bob@acme.com");
    expect(await aclEvents(app.id, seq)).toEqual([]);

    seq = await lastSeq();
    const granted = await handle(api("PUT", `/v1/apps/${app.id}/shares`, { grant: { email: "bob@acme.com", role: "user" } }));
    expect(granted.status).toBe(200);
    const revoked = await handle(api("PUT", `/v1/apps/${app.id}/shares`, { remove_email: "bob@acme.com" }));
    expect(revoked.status).toBe(200);
    const events = await aclEvents(app.id, seq);
    expect(events.map((a) => a.acl_epoch)).toEqual([app.acl_epoch + 1, app.acl_epoch + 2]);
    expect(events.map((a) => a.grants.some((g) => g.principal_id === "bob@acme.com"))).toEqual([true, false]);
    expect((await store.apps.getById(app.id))!.acl_epoch).toBe(app.acl_epoch + 2);
  });

  test("an approval's decision; with the outbox down the approval stays pending", async () => {
    const app = await createApp();
    const alice = (await store.users.getById(app.owner_user_id))!;
    const approval = await store.approvals.createShareWiden(app, alice, "org");
    const seq = await lastSeq();
    const decide = () => handle(api("POST", `/v1/approvals/${approval.id}/decide`, { decision: "approved" }));

    expect((await withOutboxDown(decide)).status).toBeGreaterThanOrEqual(500);
    const pending = await store.db.get<{ status: string }>("SELECT status FROM approval_requests WHERE id = ?", approval.id);
    expect(pending?.status).toBe("pending");
    expect((await store.apps.getById(app.id))!.visibility).toBe("restricted");

    expect((await decide()).status).toBe(200);
    const after = (await store.apps.getById(app.id))!;
    expect(after.visibility).toBe("org");
    expect(await aclEvents(app.id, seq)).toEqual([await store.dataplane.aclRecord(after)]);
  });
});
