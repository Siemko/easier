import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlPlaneHandler, ControlPlaneStore, IapSseHub } from "./index.ts";

function makeTestHarness() {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  const dir = mkdtempSync(join(tmpdir(), "easier-cp-test-"));
  const store = new ControlPlaneStore({
    dbPath: ":memory:",
    storageDir: join(dir, "storage"),
    appDomain: "localhost",
  });
  const sse = new IapSseHub();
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

describe("@easier/control-plane", () => {
  test("full deploy -> share -> auth exchange -> quarantine lifecycle", async () => {
    const { handle, cleanup } = makeTestHarness();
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
    const { store, handle, cleanup } = makeTestHarness();
    try {
      const alice = await store.upsertUser("alice@acme.com");
      const bob = await store.upsertUser("bob@acme.com");
      const { app } = await store.createOrGetApp(alice, "finance-tool");
      const apr = await store.createAccessRequest(app, bob);
      const agentToken = await store.createToken(alice.id, "agent");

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
    const { store, handle, cleanup } = makeTestHarness();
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

      // 4. POST /auth/magic/verify consumes once and redirects with session cookie
      const form1 = new FormData();
      form1.set("token", rawToken);
      const verify1 = await handle(
        new Request("http://localhost:4000/auth/magic/verify", { method: "POST", body: form1 }),
      );
      expect(verify1.status).toBe(302);
      expect(verify1.headers.get("set-cookie")).toContain("easier_cp_sess=");

      // 5. Replay attempt with same token is rejected with 401
      const form2 = new FormData();
      form2.set("token", rawToken);
      const verify2 = await handle(
        new Request("http://localhost:4000/auth/magic/verify", { method: "POST", body: form2 }),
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
});
