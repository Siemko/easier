import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import type { IapSyncEvent } from "@easier/schema";
import { createControlPlaneHandler, ControlPlaneStore, IapSseHub } from "./index.ts";
import { ControlDocs } from "./store/index.ts";

async function makeTestHarness() {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  const dir = mkdtempSync(join(tmpdir(), "easier-cp-test-"));
  const store = await ControlPlaneStore.open({
    dbPath: ":memory:",
    storageDir: join(dir, "storage"),
    appDomain: "localhost",
  });
  const sse = new IapSseHub(store.db);
  const handle = createControlPlaneHandler(store, sse, {
    iapPort: 8080,
    webOrigin: "http://localhost:3000",
  });
  return {
    store,
    sse,
    handle,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function loginAs(handle: (req: Request) => Promise<Response>, email: string): Promise<string> {
  const res = await handle(
    new Request("http://localhost:4000/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    }),
  );
  return ((await res.json()) as { token: string }).token;
}

function api(token: string, method: string, path: string, body?: unknown): Request {
  return new Request(`http://localhost:4000${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);

describe("@easier/control-plane", () => {
  test("full deploy -> share -> auth exchange -> quarantine lifecycle", async () => {
    const { handle, cleanup } = await makeTestHarness();
    try {
      // 1. Alice logs in
      const loginRes = await handle(
        new Request("http://localhost:4000/v1/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "alice@acme.com", display_name: "Alice" }),
        }),
      );
      expect(loginRes.status).toBe(200);
      const { token: aliceToken } = (await loginRes.json()) as { token: string };

      // 2. Alice creates an app (defaults to restricted)
      const createRes = await handle(
        new Request("http://localhost:4000/v1/apps", {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "sprint-board" }),
        }),
      );
      expect(createRes.status).toBe(201);
      const { app } = (await createRes.json()) as { app: { id: string; slug: string; visibility: string } };
      expect(app.slug).toBe("sprint-board");
      expect(app.visibility).toBe("restricted");

      // 3. Varlock scan blocks hardcoded AWS secret on deploy
      const badDeploy = await handle(
        new Request(`http://localhost:4000/v1/apps/${app.id}/deploy-static`, {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ files: { "index.html": "<script>const k='AKIAIOSFODNN7EXAMPLE'</script>" } }),
        }),
      );
      expect(badDeploy.status).toBe(422);

      // 4. Clean static deploy succeeds
      const goodDeploy = await handle(
        new Request(`http://localhost:4000/v1/apps/${app.id}/deploy-static`, {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ files: { "index.html": "<h1>Hello Sprint Board</h1>" } }),
        }),
      );
      expect(goodDeploy.status).toBe(200);

      // 5. Alice shares with bob@acme.com
      const shareRes = await handle(
        new Request(`http://localhost:4000/v1/apps/${app.id}/shares`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ grant: { email: "bob@acme.com", role: "user" } }),
        }),
      );
      expect(shareRes.status).toBe(200);
      const shareBody = (await shareRes.json()) as { acl_epoch: number; grants: Array<{ principal_id: string }> };
      expect(shareBody.acl_epoch).toBe(2);
      expect(shareBody.grants.some((g) => g.principal_id === "bob@acme.com")).toBe(true);

      // 6. SSE snapshot includes the app route + updated ACL
      const sseRes = await handle(
        new Request("http://localhost:4000/v1/dataplane/environments/local/stream?oneshot=1"),
      );
      expect(sseRes.headers.get("Content-Type")).toBe("text/event-stream");
      const sseText = await sseRes.text();
      expect(sseText).toContain("event: snapshot");
      expect(sseText).toContain("sprint-board.localhost");
      expect(sseText).toContain("bob@acme.com");

      // 7. Quarantine flips app state
      const qRes = await handle(
        new Request(`http://localhost:4000/v1/apps/${app.id}/quarantine`, {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}` },
        }),
      );
      expect(qRes.status).toBe(200);
      const qBody = (await qRes.json()) as { app: { state: string } };
      expect(qBody.app.state).toBe("quarantined");
    } finally {
      cleanup();
    }
  });

  test("agents cannot self-approve access requests", async () => {
    const { store, handle, cleanup } = await makeTestHarness();
    try {
      const alice = await store.users.upsert("alice@acme.com");
      const bob = await store.users.upsert("bob@acme.com");
      const { app } = await store.apps.createOrGet(alice, "finance-tool");
      const apr = await store.approvals.createAccessRequest(app, bob);
      const agentToken = (await store.sessions.createToken(alice.id, "agent")).token;

      const res = await handle(
        new Request(`http://localhost:4000/v1/approvals/${apr.id}/decide`, {
          method: "POST",
          headers: { Authorization: `Bearer ${agentToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approved" }),
        }),
      );
      expect(res.status).toBe(403);
    } finally {
      cleanup();
    }
  });

  test("hardened magic link: SHA-256 hashed, Safe-Links GET does not consume, single-use POST, rate-limited", async () => {
    const { store, handle, cleanup } = await makeTestHarness();
    try {
      // 1. Request magic link
      const reqRes = await handle(
        new Request("http://localhost:4000/v1/auth/magic-link/request", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "alice@acme.com" }),
        }),
      );
      expect(reqRes.status).toBe(200);
      const { dev_preview_url } = (await reqRes.json()) as { dev_preview_url: string };
      const rawToken = new URL(dev_preview_url).searchParams.get("token")!;
      expect(rawToken.length).toBeGreaterThan(20);

      // 2. Raw token must NEVER be stored in SQLite (only SHA-256 hash)
      const rawRow = await store.db.get("SELECT * FROM magic_links WHERE token_hash = ?", rawToken);
      expect(rawRow).toBeNull();

      // 3. GET /auth/magic (Safe-Links scanner prefetch) does NOT consume the token
      const get1 = await handle(new Request(dev_preview_url));
      expect(get1.status).toBe(200);
      const get2 = await handle(new Request(dev_preview_url));
      expect(get2.status).toBe(200);
      // Browsers apply form-action to the redirect after the POST: the web app must be allowed, or the redirect is
      // blocked after the token was already consumed and every retry reports the link as expired.
      expect(get1.headers.get("content-security-policy")).toContain("form-action 'self' http://localhost:3000");

      // 4. POST /auth/magic/verify consumes once and redirects with session cookie
      const form1 = new FormData();
      form1.set("token", rawToken);
      const verify1 = await handle(
        new Request("http://localhost:4000/auth/magic/verify", {
          method: "POST",
          body: form1,
          headers: { Origin: "http://localhost:4000" },
        }),
      );
      expect(verify1.status).toBe(302);
      expect(verify1.headers.get("set-cookie")).toContain("easier_cp_sess=");

      // 5. Replay attempt with same token is rejected with 401
      const form2 = new FormData();
      form2.set("token", rawToken);
      const verify2 = await handle(
        new Request("http://localhost:4000/auth/magic/verify", {
          method: "POST",
          body: form2,
          headers: { Origin: "http://localhost:4000" },
        }),
      );
      expect(verify2.status).toBe(401);

      // 6. Rate limiting kicks in after 5 requests in 10 minutes
      for (let i = 0; i < 4; i++) {
        const r = await handle(
          new Request("http://localhost:4000/v1/auth/magic-link/request", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: "alice@acme.com" }),
          }),
        );
        expect(r.status).toBe(200);
      }
      const rateLimited = await handle(
        new Request("http://localhost:4000/v1/auth/magic-link/request", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "alice@acme.com" }),
        }),
      );
      expect(rateLimited.status).toBe(429);
    } finally {
      cleanup();
    }
  });

  test("binary files survive deploy byte-for-byte", async () => {
    const { store, handle, cleanup } = await makeTestHarness();
    try {
      const token = await loginAs(handle, "alice@acme.com");
      const created = await handle(api(token, "POST", "/v1/apps", { name: "pics" }));
      const { app } = (await created.json()) as { app: { id: string } };
      const res = await handle(
        api(token, "POST", `/v1/apps/${app.id}/deploy`, {
          files: {
            "index.html": "<img src=logo.png>",
            "logo.png": { encoding: "base64", content: Buffer.from(PNG_BYTES).toString("base64") },
          },
        }),
      );
      expect(res.status).toBe(200);
      const { release } = (await res.json()) as { release: { id: string; runtime_tier: string } };
      expect(release.runtime_tier).toBe("static");
      const onDisk = readFileSync(join(store.storageDir, "apps", app.id, "static", release.id, "logo.png"));
      expect(new Uint8Array(onDisk)).toEqual(PNG_BYTES);

      const bad = await handle(
        api(token, "POST", `/v1/apps/${app.id}/deploy`, { files: { "a.bin": { encoding: "hex", content: "00" } } }),
      );
      expect(bad.status).toBe(400);
    } finally {
      cleanup();
    }
  });

  test("rollback steps back one release at a time and restores the release's runtime tier", async () => {
    const { handle, cleanup } = await makeTestHarness();
    try {
      const token = await loginAs(handle, "alice@acme.com");
      const created = await handle(api(token, "POST", "/v1/apps", { name: "tiers" }));
      const { app } = (await created.json()) as { app: { id: string } };
      const deploy = async (files: Record<string, string>) => {
        const res = await handle(api(token, "POST", `/v1/apps/${app.id}/deploy`, { files }));
        expect(res.status).toBe(200);
        return ((await res.json()) as { release: { id: string } }).release.id;
      };
      const r1 = await deploy({ "index.html": "v1" });
      const r2 = await deploy({ "server.ts": "Bun.serve({ port: Number(process.env.PORT), fetch: () => new Response('v2') })" });
      await deploy({ "index.html": "v3" });

      const rb1 = await handle(api(token, "POST", `/v1/apps/${app.id}/rollback`, {}));
      const body1 = (await rb1.json()) as { app: { active_release_id: string; runtime_tier: string } };
      expect(body1.app.active_release_id).toBe(r2);
      expect(body1.app.runtime_tier).toBe("serverless");

      const rb2 = await handle(api(token, "POST", `/v1/apps/${app.id}/rollback`, {}));
      const body2 = (await rb2.json()) as { app: { active_release_id: string; runtime_tier: string } };
      expect(body2.app.active_release_id).toBe(r1);
      expect(body2.app.runtime_tier).toBe("static");

      const rb3 = await handle(api(token, "POST", `/v1/apps/${app.id}/rollback`, {}));
      expect(rb3.status).toBe(400);
      expect(((await rb3.json()) as { error: string }).error).toBe("no_previous_release");
    } finally {
      cleanup();
    }
  });

  test("invalid easier.toml is rejected before anything is published", async () => {
    const { handle, cleanup } = await makeTestHarness();
    try {
      const token = await loginAs(handle, "alice@acme.com");
      const created = await handle(api(token, "POST", "/v1/apps", { name: "manifest" }));
      const { app } = (await created.json()) as { app: { id: string } };
      const res = await handle(
        api(token, "POST", `/v1/apps/${app.id}/deploy`, {
          files: { "index.html": "x", "easier.toml": 'runtime = "quantum"' },
        }),
      );
      expect(res.status).toBe(422);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_manifest");
      const status = await handle(api(token, "GET", `/v1/apps/${app.id}/status`));
      expect(((await status.json()) as { releases: unknown[] }).releases).toHaveLength(0);
    } finally {
      cleanup();
    }
  });

  test("dynamic releases are refused in production when no server runtime is configured", async () => {
    const { store, sse, handle, cleanup } = await makeTestHarness();
    const prev = process.env["NODE_ENV"];
    try {
      const token = await loginAs(handle, "alice@acme.com");
      const created = await handle(api(token, "POST", "/v1/apps", { name: "dyn" }));
      const { app } = (await created.json()) as { app: { id: string } };
      process.env["NODE_ENV"] = "production";
      const prodHandle = createControlPlaneHandler(store, sse, { iapPort: 8080, webOrigin: "http://localhost:3000" });
      const res = await prodHandle(api(token, "POST", `/v1/apps/${app.id}/deploy`, { files: { "server.ts": "x" } }));
      expect(res.status).toBe(422);
      expect(((await res.json()) as { error: string }).error).toBe("dynamic_runtime_unavailable");
    } finally {
      process.env["NODE_ENV"] = prev;
      cleanup();
    }
  });

  test("auth codes and approvals are single-use under concurrency", async () => {
    const { store, handle, cleanup } = await makeTestHarness();
    try {
      const alice = await store.users.upsert("alice@acme.com");
      const bob = await store.users.upsert("bob@acme.com");
      const { app } = await store.apps.createOrGet(alice, "single-use");

      const code = await store.sessions.createAuthCode(app.id, alice.id, alice.session_ver);
      const results = await Promise.all([store.sessions.consumeAuthCode(code, app.id), store.sessions.consumeAuthCode(code, app.id)]);
      expect(results.filter(Boolean)).toHaveLength(1);

      const apr = await store.approvals.createAccessRequest(app, bob);
      const token = (await store.sessions.createToken(alice.id, "cli")).token;
      const decide = () => handle(api(token, "POST", `/v1/approvals/${apr.id}/decide`, { decision: "approved" }));
      const statuses = (await Promise.all([decide(), decide()])).map((r) => r.status).sort();
      expect(statuses).toEqual([200, 409]);

      const bogus = await handle(api(token, "POST", `/v1/approvals/${apr.id}/decide`, { decision: "maybe" }));
      expect(bogus.status).toBe(400);
    } finally {
      cleanup();
    }
  });

  test("CLI tokens are human-typed; agent tokens cannot mint either kind", async () => {
    const { handle, cleanup } = await makeTestHarness();
    try {
      const human = await loginAs(handle, "alice@acme.com");
      const cli = await handle(api(human, "POST", "/v1/auth/cli-tokens"));
      expect(cli.status).toBe(201);
      const { token: cliToken } = (await cli.json()) as { token: string };
      const me = (await (await handle(api(cliToken, "GET", "/v1/me"))).json()) as { actor_type: string };
      expect(me.actor_type).toBe("human");

      const agent = (await (await handle(api(human, "POST", "/v1/auth/agent-tokens"))).json()) as { token: string };
      expect((await handle(api(agent.token, "POST", "/v1/auth/cli-tokens"))).status).toBe(403);
      expect((await handle(api(agent.token, "POST", "/v1/auth/agent-tokens"))).status).toBe(403);
    } finally {
      cleanup();
    }
  });

  test("discarded releases are removed and never become rollback targets", async () => {
    const { store, cleanup } = await makeTestHarness();
    try {
      const alice = await store.users.upsert("alice@acme.com");
      const { app } = await store.apps.createOrGet(alice, "discard");
      const files = { "index.html": new TextEncoder().encode("v") };
      const r1 = await store.releases.create(app, alice, files, { actorType: "human" });
      const active = await store.releases.activate(app, r1, alice, "human", "deployed");
      const broken = await store.releases.create(active, alice, files, { actorType: "human" });
      await store.releases.discard(broken);
      expect(await store.releases.get(app.id, broken.id)).toBeNull();
      await store.releases.discard(r1); // active releases are never discarded
      expect(await store.releases.get(app.id, r1.id)).not.toBeNull();
    } finally {
      cleanup();
    }
  });

  test("rollback skips unpublished releases and resolves legacy release tiers from artifacts", async () => {
    const { store, cleanup } = await makeTestHarness();
    try {
      const alice = await store.users.upsert("alice@acme.com");
      const { app } = await store.apps.createOrGet(alice, "legacy-rb");
      const html = { "index.html": new TextEncoder().encode("v") };
      const r1 = await store.releases.create(app, alice, html, { actorType: "human" });
      let current = await store.releases.activate(app, r1, alice, "human", "deployed");
      const unpublished = await store.releases.create(current, alice, html, { actorType: "human" }); // e.g. crash mid-upload
      const r3 = await store.releases.create(current, alice, html, { actorType: "human" });
      current = await store.releases.activate(current, r3, alice, "human", "deployed");

      const back = await store.releases.rollback(current, alice, "human");
      expect(back.release.id).toBe(r1.id);
      await expect(store.releases.rollback(back.app, alice, "human", unpublished.id)).rejects.toMatchObject({
        code: "release_not_published",
      });

      // Simulate a pre-metadata release: tier unknown in the DB, artifacts under static/.
      await store.db.run("UPDATE releases SET runtime_tier = NULL, db_engine = NULL WHERE id = ?", r3.id);
      const legacy = await store.releases.rollback(back.app, alice, "human", r3.id);
      expect(legacy.app.runtime_tier).toBe("static");
      expect(legacy.app.active_release_id).toBe(r3.id);
    } finally {
      cleanup();
    }
  });

  test("index.html + index.js is a static site, not a server", async () => {
    const { isDynamicRelease } = await import("./store/index.ts");
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(isDynamicRelease({ "index.html": enc("<script src=index.js>"), "index.js": enc("1") })).toBe(false);
    expect(isDynamicRelease({ "index.js": enc("Bun.serve({})") })).toBe(true);
    expect(isDynamicRelease({ "index.html": enc("x"), "server.ts": enc("x") })).toBe(true);
  });

  test("malformed input yields 4xx JSON instead of crashing", async () => {
    const { handle, cleanup } = await makeTestHarness();
    try {
      const res = await handle(
        new Request("http://localhost:4000/v1/me", { headers: { cookie: "easier_cp_sess=%E0%A4%A" } }),
      );
      expect(res.status).toBe(401);
      const form = await handle(
        new Request("http://localhost:4000/auth/authorize", {
          method: "POST",
          headers: { "Content-Type": "multipart/form-data; boundary=nope", Origin: "http://localhost:4000" },
          body: "garbage",
        }),
      );
      expect(form.status).toBe(400);
    } finally {
      cleanup();
    }
  });

  test("secrets and config writes reach the control documents and notify the app's environment", async () => {
    const { store, sse, handle, cleanup } = await makeTestHarness();
    const events: Array<{ event: IapSyncEvent; envId: string }> = [];
    const broadcast = sse.broadcast.bind(sse);
    sse.broadcast = (event, envId) => {
      events.push({ event, envId });
      return broadcast(event, envId);
    };
    try {
      const token = await loginAs(handle, "alice@acme.com");
      const created = await handle(api(token, "POST", "/v1/apps", { name: "secretive" }));
      const { app } = (await created.json()) as { app: { id: string } };
      const envId = (await store.apps.getById(app.id))!.env_id;

      const res = await handle(api(token, "POST", `/v1/apps/${app.id}/secrets`, { secrets: { GITHUB_SECRET: "s1" } }));
      expect(res.status).toBe(200);
      expect(await store.documents.read(ControlDocs.appSecrets(app.id))).toEqual({ GITHUB_SECRET: "s1" });
      expect(events).toContainEqual({ event: { type: "app.secrets", app_id: app.id }, envId });

      events.length = 0;
      const refused = await handle(api(token, "PUT", `/v1/apps/${app.id}/config`, { vars: { GREETING: "hi" } }));
      expect(refused.status).toBe(403); // no schema: keys default to sensitive
      expect(events).toEqual([]);

      const greeting = { key: "GREETING", type: "string", sensitive: false, required: false, buildArg: false };
      const schema = { defaultSensitive: true, defaultRequired: false, entries: [greeting] };
      await store.db.run("UPDATE apps SET env_schema_json = ? WHERE id = ?", JSON.stringify(schema), app.id);
      const cfg = await handle(api(token, "PUT", `/v1/apps/${app.id}/config`, { vars: { GREETING: "hi" } }));
      expect(cfg.status).toBe(200);
      expect(await store.documents.read(ControlDocs.appConfig(app.id))).toEqual({ GREETING: "hi" });
      expect(events).toEqual([{ event: { type: "app.secrets", app_id: app.id }, envId }]);
      events.length = 0;

      const conn = await handle(
        api(token, "POST", "/v1/connectors", { name: "corp", target_base_url: "https://api.example.com", secret_value: "t" }),
      );
      expect(conn.status).toBe(201);
      expect(await store.documents.read(ControlDocs.connectorSecrets())).toEqual({ corp: "t" });
      expect(events.map((e) => e.event.type)).toEqual(["connector.upsert"]);
    } finally {
      cleanup();
    }
  });

  test("with an S3 bucket configured, control documents go to S3 under control/", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cp-s3-test-"));
    const objects = new Map<string, string>();
    const s3Client = {
      async send(command: GetObjectCommand | PutObjectCommand): Promise<unknown> {
        const key = `${command.input.Bucket}/${command.input.Key}`;
        if (command instanceof PutObjectCommand) {
          objects.set(key, String(command.input.Body));
          return {};
        }
        const body = objects.get(key);
        if (body === undefined) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
        return { ETag: '"1"', Body: { transformToString: async () => body } };
      },
    };
    try {
      const store = await ControlPlaneStore.open({
        dbPath: ":memory:",
        storageDir: join(dir, "storage"),
        s3Bucket: "env-data",
        s3Client,
      });
      const alice = await store.users.upsert("alice@acme.com");
      const { app } = await store.apps.createOrGet(alice, "s3-secrets");
      await store.appConfig.setSecrets(app, alice, { TOKEN: "x" });
      expect(JSON.parse(objects.get(`env-data/control/apps/${app.id}/secrets.json`)!)).toEqual({ TOKEN: "x" });
      expect(existsSync(join(dir, "storage", "apps", app.id, "secrets.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SSE subscribers registered during snapshot load still receive concurrent broadcasts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-cp-sse-test-"));
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
    const sse = new IapSseHub(store.db);
    await sse.poll();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const res = sse.subscribe("env-a", async () => {
      await gate;
      return { env_id: "env-a", routes: [], acls: [], revoked_users: {} };
    });
    const reader = res.body!.getReader();
    await Bun.sleep(0);
    await sse.broadcast({ type: "route.delete", app_id: "app_1" }, "env-a");
    await sse.broadcast({ type: "route.delete", app_id: "app_other" }, "env-b");
    await sse.poll();
    release();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("route.delete")) {
      const { value } = await reader.read();
      text += decoder.decode(value);
    }
    await reader.cancel();
    expect(text.indexOf("event: snapshot")).toBeLessThan(text.indexOf("event: route.delete"));
    expect(text).toContain("app_1");
    expect(text).not.toContain("app_other");
    expect(text).toMatch(/id: \d+\nevent: route.delete/);
    rmSync(dir, { recursive: true, force: true });
  });
});
