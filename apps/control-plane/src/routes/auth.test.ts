import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore } from "../store/index.ts";
import { hashSecret } from "../store/tokens.ts";

const BASE = "http://localhost:4000";
const WEB = "http://localhost:3000";
let dir: string;
let store: ControlPlaneStore;
let handle: (req: Request) => Promise<Response>;

beforeEach(async () => {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  dir = mkdtempSync(join(tmpdir(), "easier-auth-routes-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  handle = createControlPlaneHandler(store, new IapSseHub(store.db), { iapPort: 8080, webOrigin: WEB });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const bearer = (token: string, method: string, path: string, body?: unknown) =>
  handle(
    new Request(`${BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

/** A browser request from the dashboard: the session cookie only, with the dashboard's Origin. */
const browser = (cookie: string, method: string, path: string, body?: unknown) =>
  handle(
    new Request(`${BASE}${path}`, {
      method,
      headers: { Cookie: cookie, Origin: WEB, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

/** The `name=value` part of a Set-Cookie header. */
const cookiePair = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0]!;

async function magicLinkSignIn(email: string): Promise<Response> {
  const requested = await handle(
    new Request(`${BASE}/v1/auth/magic-link/request`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    }),
  );
  const { dev_preview_url } = (await requested.json()) as { dev_preview_url: string };
  const form = new FormData();
  form.set("token", new URL(dev_preview_url).searchParams.get("token")!);
  // A browser posts the confirmation form from the page itself (this origin).
  return handle(new Request(`${BASE}/auth/magic/verify`, { method: "POST", body: form, headers: { Origin: BASE } }));
}

describe("magic link handoff", () => {
  test("the session goes into an HttpOnly cookie, never into the dashboard URL", async () => {
    const verified = await magicLinkSignIn("alice@acme.com");
    expect(verified.status).toBe(302);
    expect(verified.headers.get("location")).toBe(`${WEB}/`);
    const setCookie = verified.headers.get("set-cookie")!;
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toMatch(/Max-Age=2592000/);
    const raw = decodeURIComponent(cookiePair(verified).split("=")[1]!);
    expect(verified.headers.get("location")).not.toContain(raw);

    const me = await browser(cookiePair(verified), "GET", "/v1/me");
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ user: { email: "alice@acme.com" }, token_kind: "session" });
  });

  test("the confirmation page is never cached nor leaks its URL as a Referer", async () => {
    const requested = await handle(
      new Request(`${BASE}/v1/auth/magic-link/request`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alice@acme.com" }),
      }),
    );
    const { dev_preview_url } = (await requested.json()) as { dev_preview_url: string };
    const page = await handle(new Request(dev_preview_url));
    // Not `no-referrer`: that would blank the Origin of the page's own form post (checked by the server).
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    expect(page.headers.get("cache-control")).toBe("no-store");
  });

  test("a dashboard holding a legacy bearer token moves onto a cookie session and the old token is revoked", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const legacy = await store.sessions.createToken(alice.id, "cli");
    const moved = await handle(
      new Request(`${BASE}/v1/auth/session`, {
        method: "POST",
        headers: { Authorization: `Bearer ${legacy.token}`, Origin: WEB },
      }),
    );
    expect(moved.status).toBe(200);
    expect(await store.sessions.resolveToken(legacy.token)).toBeNull();
    expect((await browser(cookiePair(moved), "GET", "/v1/me")).status).toBe(200);

    const agent = await store.sessions.createToken(alice.id, "agent");
    expect((await bearer(agent.token, "POST", "/v1/auth/session")).status).toBe(403);
  });
});

describe("browser forms", () => {
  test("cookie-changing form posts must come from our pages (login CSRF, forced sign-out)", async () => {
    const requested = await handle(
      new Request(`${BASE}/v1/auth/magic-link/request`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "mallory@evil.example" }),
      }),
    );
    const { dev_preview_url } = (await requested.json()) as { dev_preview_url: string };
    const post = (path: string, origin: string | null, fields: Record<string, string>, cookie?: string) => {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.set(k, v);
      const headers: Record<string, string> = {};
      if (origin) headers["Origin"] = origin;
      if (cookie) headers["Cookie"] = cookie;
      return handle(new Request(`${BASE}${path}`, { method: "POST", body: form, headers }));
    };
    const token = new URL(dev_preview_url).searchParams.get("token")!;
    // An attacker's page can't sign the victim into the attacker's account (the link stays unused)…
    for (const origin of ["https://evil.example", "null", null]) {
      expect((await post("/auth/magic/verify", origin, { token })).status).toBe(403);
    }
    expect((await post("/auth/magic/verify", BASE, { token })).status).toBe(302);

    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "forms");
    const cookie = cookiePair(await magicLinkSignIn("bob@acme.com"));
    for (const [path, fields] of [
      ["/auth/authorize", { email: "bob@acme.com", app: app.id }],
      ["/auth/request-access", { app: app.id }],
      ["/auth/logout", {}],
    ] as const) {
      expect((await post(path, "https://evil.example", fields, cookie)).status).toBe(403);
    }
    expect(await store.db.all("SELECT id FROM approval_requests")).toEqual([]);
    expect((await browser(cookie, "GET", "/v1/me")).status).toBe(200);

    // GET /auth/logout only asks; the form's POST signs out.
    const page = await handle(new Request(`${BASE}/auth/logout`, { headers: { Cookie: cookie } }));
    expect(page.status).toBe(200);
    expect(page.headers.get("set-cookie")).toBeNull();
    expect(await page.text()).toContain('method="POST" action="/auth/logout"');
    // Browsers apply form-action to the redirect after the POST, so the web app must be allowed.
    expect(page.headers.get("content-security-policy")).toContain(`form-action 'self' ${WEB}`);
    expect((await browser(cookie, "GET", "/v1/me")).status).toBe(200);
    const out = await post("/auth/logout", BASE, {}, cookie);
    expect(out.status).toBe(302);
    expect(out.headers.get("location")).toBe(`${WEB}/`);
    expect((await browser(cookie, "GET", "/v1/me")).status).toBe(401);
  });
});

describe("token lifetimes", () => {
  test("expired tokens get a 401 that says so", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const agent = await store.sessions.createToken(alice.id, "agent", { agentDays: 1 });
    await store.db.run("UPDATE tokens SET expires_at = ? WHERE token_hash = ?", Date.now() - 1, hashSecret(agent.token));
    const res = await bearer(agent.token, "GET", "/v1/apps");
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("token_expired");
    expect(body.message).toContain("agent token expired");
    expect(body.message).not.toContain(agent.token);

    const unknown = await bearer(`eas_${"00".repeat(24)}`, "GET", "/v1/apps");
    expect(await unknown.json()).toMatchObject({ error: "unauthorized" });
  });

  test("agent tokens: chosen expiry (default 90 days, at most 365)", async () => {
    const cli = (await (await handle(
      new Request(`${BASE}/v1/auth/login`, {
        method: "POST",
        body: JSON.stringify({ email: "alice@acme.com", client: "cli" }),
      }),
    )).json()) as { token: string; kind: string };
    expect(cli.kind).toBe("cli");

    const day = 24 * 60 * 60 * 1000;
    const def = (await (await bearer(cli.token, "POST", "/v1/auth/agent-tokens")).json()) as {
      token: string;
      prefix: string;
      expires_at: string;
    };
    expect(Date.parse(def.expires_at) - Date.now()).toBeGreaterThan(89 * day);
    expect(Date.parse(def.expires_at) - Date.now()).toBeLessThanOrEqual(90 * day);
    expect(def.prefix).toBe(def.token.slice(0, 12));

    const week = (await (await bearer(cli.token, "POST", "/v1/auth/agent-tokens", { expires_in_days: 7 })).json()) as {
      expires_at: string;
    };
    expect(Date.parse(week.expires_at) - Date.now()).toBeLessThanOrEqual(7 * day);
    const tooLong = await bearer(cli.token, "POST", "/v1/auth/agent-tokens", { expires_in_days: 366 });
    expect(tooLong.status).toBe(400);
    expect(await tooLong.json()).toMatchObject({ error: "invalid_expiry" });

    // Agents can't enumerate tokens.
    expect((await bearer(def.token, "GET", "/v1/auth/tokens")).status).toBe(403);

    // Listed by prefix; revoked by prefix.
    const listed = (await (await bearer(cli.token, "GET", "/v1/auth/tokens")).json()) as {
      tokens: Array<{ prefix: string; kind: string }>;
    };
    expect(listed.tokens.map((t) => t.kind).sort()).toEqual(["agent", "agent", "cli"]);
    expect(JSON.stringify(listed)).not.toContain(def.token);
    expect((await bearer(cli.token, "DELETE", `/v1/auth/tokens/${def.prefix}`)).status).toBe(200);
    expect((await bearer(def.token, "GET", "/v1/me")).status).toBe(401);
    expect((await bearer(cli.token, "DELETE", `/v1/auth/tokens/${def.prefix}`)).status).toBe(404);
  });

  test("a renewed cookie session also refreshes the cookie", async () => {
    const verified = await magicLinkSignIn("alice@acme.com");
    const cookie = cookiePair(verified);
    const fresh = await browser(cookie, "GET", "/v1/me");
    expect(fresh.headers.get("set-cookie")).toBeNull();
    await store.db.run("UPDATE tokens SET last_used_at = 0");
    const renewed = await browser(cookie, "GET", "/v1/me");
    expect(renewed.status).toBe(200);
    expect(cookiePair(renewed)).toBe(cookie);
    expect(renewed.headers.get("set-cookie")).toContain("Max-Age=2592000");
  });
});

describe("sign out", () => {
  test("a request authenticated just before a sign-out everywhere can't mint anything after it", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const cli = await store.sessions.createToken(alice.id, "cli");
    const realAuthenticate = store.sessions.authenticate.bind(store.sessions);
    // Deterministic interleaving: the sign-out commits between the request's authentication and its handler.
    store.sessions.authenticate = async (raw, now) => {
      const result = await realAuthenticate(raw, now);
      await store.sessions.signOutEverywhere(alice.id, { agentTokens: true });
      return result;
    };
    try {
      for (const [path, body] of [
        ["/v1/auth/cli-tokens", undefined],
        ["/v1/auth/agent-tokens", { expires_in_days: 30 }],
        ["/v1/auth/session", undefined],
      ] as const) {
        const res = await bearer(cli.token, "POST", path, body);
        expect(res.status).toBe(401);
        expect(res.headers.get("set-cookie")).toBeNull();
      }
    } finally {
      store.sessions.authenticate = realAuthenticate;
    }
    expect(await store.sessions.listTokens(alice.id)).toEqual([]);
  });

  test("sign out revokes the token used and clears the cookie", async () => {
    const verified = await magicLinkSignIn("alice@acme.com");
    const cookie = cookiePair(verified);
    const out = await browser(cookie, "POST", "/v1/auth/logout");
    expect(out.status).toBe(200);
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await browser(cookie, "GET", "/v1/me")).status).toBe(401);
  });

  test("cookie-authenticated sign-outs must come from an allowed Origin", async () => {
    const cookie = cookiePair(await magicLinkSignIn("alice@acme.com"));
    const forged = await handle(
      new Request(`${BASE}/v1/auth/logout-all`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://evil.apps.example" },
      }),
    );
    expect(forged.status).toBe(403);
  });

  test("sign out everywhere: sessions and CLI tokens revoked, IAPs told, agent tokens kept", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    await store.apps.createOrGet(alice, "somewhere");
    const browserSession = cookiePair(await magicLinkSignIn("alice@acme.com"));
    const cli = await store.sessions.createToken(alice.id, "cli");
    const agent = await store.sessions.createToken(alice.id, "agent");

    expect((await bearer(agent.token, "POST", "/v1/auth/logout-all")).status).toBe(403);

    const res = await bearer(cli.token, "POST", "/v1/auth/logout-all");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, revoked: 2, session_ver: 2 });
    expect((await browser(browserSession, "GET", "/v1/me")).status).toBe(401);
    expect((await bearer(cli.token, "GET", "/v1/me")).status).toBe(401);
    expect((await bearer(agent.token, "GET", "/v1/me")).status).toBe(200);

    // The IAPs drop app sessions sealed with an older session_ver (event now, snapshot on reconnect).
    const events = await store.db.all<{ env_id: string; event_json: string }>("SELECT env_id, event_json FROM iap_events");
    expect(events.map((e) => [e.env_id, JSON.parse(e.event_json)])).toContainEqual([
      "local",
      { type: "user.revoked", user_id: alice.id, min_session_ver: 2 },
    ]);
    expect((await store.dataplane.snapshot("local")).revoked_users).toEqual({ [alice.id]: 2 });
    // App sessions minted after the sign-out carry the new version.
    const { app } = await store.apps.createOrGet(alice, "somewhere");
    const code = await store.sessions.createAuthCode(app.id, alice.id, 2);
    expect((await store.sessions.consumeAuthCode(code, app.id))?.session_ver).toBe(2);

    // Agent tokens are revoked separately.
    const fresh = cookiePair(await magicLinkSignIn("alice@acme.com"));
    const revokeAgents = await browser(fresh, "POST", "/v1/auth/agent-tokens/revoke-all");
    expect(await revokeAgents.json()).toMatchObject({ ok: true, revoked: 1 });
    expect((await bearer(agent.token, "GET", "/v1/me")).status).toBe(401);
    expect((await browser(fresh, "GET", "/v1/me")).status).toBe(200);
  });
});
