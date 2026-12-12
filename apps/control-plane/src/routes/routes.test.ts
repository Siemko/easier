import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS } from "../limits.ts";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore } from "../store/index.ts";

const BASE = "http://localhost:4000";
let dir: string;
let handle: (req: Request) => Promise<Response>;
let token: string;
let appId: string;

beforeAll(async () => {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  dir = mkdtempSync(join(tmpdir(), "easier-routes-test-"));
  const store = await ControlPlaneStore.open({
    dbPath: ":memory:",
    storageDir: join(dir, "storage"),
    appDomain: "localhost",
  });
  handle = createControlPlaneHandler(store, new IapSseHub(store.db), {
    iapPort: 8080,
    webOrigin: "http://localhost:3000",
  });
  const login = await handle(
    new Request(`${BASE}/v1/auth/login`, { method: "POST", body: JSON.stringify({ email: "alice@acme.com" }) }),
  );
  token = ((await login.json()) as { token: string }).token;
  const created = await handle(api("POST", "/v1/apps", { name: "limits" }));
  appId = ((await created.json()) as { app: { id: string } }).app.id;
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function api(method: string, path: string, body?: unknown): Request {
  return new Request(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: string }).error;
}

describe("review regressions", () => {
  test("HEAD never reaches GET handlers with side effects (SSE stream, auth code minting)", async () => {
    const stream = await handle(new Request(`${BASE}/v1/dataplane/environments/local/stream`, { method: "HEAD" }));
    expect(stream.status).toBe(405);
    const authorize = await handle(new Request(`${BASE}/auth/authorize?app=${appId}`, { method: "HEAD" }));
    expect(authorize.status).toBe(405);
  });

  test("oversized HTML form posts are rejected with 413", async () => {
    const res = await handle(
      new Request(`${BASE}/auth/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: BASE },
        body: `email=a%40b.c&app=${appId}&return_to=${"x".repeat(LIMITS.formBodyBytes)}`,
      }),
    );
    expect(res.status).toBe(413);
  });

  test("an encoded slash in a path parameter stays inside that parameter", async () => {
    const res = await handle(api("GET", `/v1/apps/${encodeURIComponent(`${appId}/x`)}/status`));
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe("app_not_found");
  });

  test("non-string JSON fields are rejected with 400 instead of crashing", async () => {
    const cases: Array<[string, string, unknown, boolean]> = [
      ["POST", "/v1/apps", { slug: 42 }, true],
      ["POST", "/v1/connectors", { name: ["x"], target_base_url: "https://example.com" }, true],
      ["POST", "/v1/environments", { slug: {}, app_domain: "x.example.com" }, true],
      ["POST", "/v1/integration-requests", { name: "Stripe", category: 5, notes: [] }, false],
    ];
    for (const [method, path, body, expect400] of cases) {
      const res = await handle(api(method, path, body));
      expect(res.status).toBe(expect400 ? 400 : 201);
    }
    const magic = await handle(
      new Request(`${BASE}/v1/auth/magic-link/request`, {
        method: "POST",
        body: JSON.stringify({ email: "bob@acme.com", app_id: 7, return_to: { a: 1 } }),
      }),
    );
    expect(magic.status).toBe(200);
  });
});

describe("routing and auth", () => {
  test("unknown paths are 404 even without credentials", async () => {
    const res = await handle(new Request(`${BASE}/v1/nope`));
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe("not_found");
  });

  test("a known path with the wrong method is 405 with an Allow header", async () => {
    const res = await handle(new Request(`${BASE}/v1/apps/x`, { method: "PUT" }));
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("PATCH, DELETE");
    expect(await errorCode(res)).toBe("method_not_allowed");
  });

  test("session routes require credentials", async () => {
    const res = await handle(new Request(`${BASE}/v1/apps`));
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("unauthorized");
  });

  test("cookie-authenticated mutations must come from an allowed Origin", async () => {
    const post = (origin?: string) =>
      handle(
        new Request(`${BASE}/v1/apps`, {
          method: "POST",
          headers: { Cookie: `easier_cp_sess=${token}`, ...(origin ? { Origin: origin } : {}) },
          body: JSON.stringify({ name: "csrf-check" }),
        }),
      );
    // An app's page (any app origin, today's or the old domain's) is never an allowed origin.
    const appOrigins = ["https://evil.easierapps.online", "https://evil.apps.easier.sh"];
    for (const res of [await post(), ...(await Promise.all(appOrigins.map((o) => post(o))))]) {
      expect(res.status).toBe(403);
      expect(await errorCode(res)).toBe("csrf_origin_mismatch");
    }
    const allowed = await post("http://localhost:3000");
    expect(allowed.status).toBe(201);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
  });

  test("data-plane routes require the data-plane bearer when configured", async () => {
    const prev = process.env["EASIER_DATAPLANE_TOKEN"];
    process.env["EASIER_DATAPLANE_TOKEN"] = "dp-secret";
    try {
      const stream = await handle(new Request(`${BASE}/v1/dataplane/environments/local/stream?oneshot=1`));
      expect(stream.status).toBe(401);
      expect(await errorCode(stream)).toBe("unauthorized_dataplane");
      const exchange = await handle(api("POST", "/v1/auth/exchange", { code: "x", app_id: appId }));
      expect(exchange.status).toBe(401);
      expect(await errorCode(exchange)).toBe("unauthorized_dataplane");

      const ok = await handle(
        new Request(`${BASE}/v1/dataplane/environments/local/stream?oneshot=1`, {
          headers: { Authorization: "Bearer dp-secret" },
        }),
      );
      expect(ok.status).toBe(200);
      expect(await ok.text()).toContain("event: snapshot");
    } finally {
      if (prev === undefined) delete process.env["EASIER_DATAPLANE_TOKEN"];
      else process.env["EASIER_DATAPLANE_TOKEN"] = prev;
    }
  });
});

describe("body limits", () => {
  test("a chunked deploy body over the limit is rejected with 413", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= LIMITS.deployBodyBytes + chunk.byteLength) return controller.close();
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const res = await handle(
      new Request(`${BASE}/v1/apps/${appId}/deploy`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body,
        duplex: "half",
      } as RequestInit),
    );
    expect(res.status).toBe(413);
    expect(await errorCode(res)).toBe("payload_too_large");
    expect(sent).toBeGreaterThan(LIMITS.deployBodyBytes);
  });

  test.skipIf(!Bun.which("zip"))("a zip bomb is rejected before extraction and creates no release", async () => {
    const work = mkdtempSync(join(tmpdir(), "easier-zipbomb-"));
    try {
      writeFileSync(join(work, "zeros.bin"), new Uint8Array(LIMITS.releaseBytes + 1024 * 1024));
      const zip = Bun.spawnSync(["zip", "-q", "-9", "bomb.zip", "zeros.bin"], { cwd: work });
      expect(zip.exitCode).toBe(0);
      const bytes = await Bun.file(join(work, "bomb.zip")).arrayBuffer();
      expect(bytes.byteLength).toBeLessThan(LIMITS.zipBytes);

      const res = await handle(
        new Request(`${BASE}/v1/apps/${appId}/deploy-zip`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/zip" },
          body: bytes,
        }),
      );
      expect(res.status).toBe(413);
      expect(await errorCode(res)).toBe("release_too_large");

      const status = await handle(api("GET", `/v1/apps/${appId}/status`));
      expect(((await status.json()) as { releases: unknown[] }).releases).toHaveLength(0);

      writeFileSync(join(work, "index.html"), "<h1>ok</h1>");
      expect(Bun.spawnSync(["zip", "-q", "site.zip", "index.html"], { cwd: work }).exitCode).toBe(0);
      const ok = await handle(
        new Request(`${BASE}/v1/apps/${appId}/deploy-zip`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/zip" },
          body: await Bun.file(join(work, "site.zip")).arrayBuffer(),
        }),
      );
      expect(ok.status).toBe(200);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
