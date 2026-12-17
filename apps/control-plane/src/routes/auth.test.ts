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
    // Development serves plain http: no `Secure`, so no `__Host-` prefix either.
    expect(setCookie).toStartWith("easier_cp_sess=");
    expect(setCookie).not.toContain("Secure");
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
    expect(cookiePair(out)).toBe("easier_cp_sess=");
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

describe("return_to of a magic link requested as JSON", () => {
  /** Signs in through an emailed link to `app` asking to come back to `returnTo`: the app's callback URL. */
  async function callbackFor(returnTo: string): Promise<URL> {
    const owner = await store.users.upsert("owner@acme.com");
    const { app } = await store.apps.createOrGet(owner, "return-to-app");
    const requested = await handle(
      new Request(`${BASE}/v1/auth/magic-link/request`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "owner@acme.com", app_id: app.id, return_to: returnTo }),
      }),
    );
    const { dev_preview_url } = (await requested.json()) as { dev_preview_url: string };
    const form = new FormData();
    form.set("token", new URL(dev_preview_url).searchParams.get("token")!);
    const verified = await handle(new Request(`${BASE}/auth/magic/verify`, { method: "POST", body: form, headers: { Origin: BASE } }));
    expect(verified.status).toBe(302);
    const location = new URL(verified.headers.get("location")!);
    expect(location.pathname).toBe("/__easier/callback");
    return location;
  }

  test("only a path in the app is passed on (the IAP checks it again); anything else becomes /", async () => {
    expect((await callbackFor("/dashboard?tab=2")).searchParams.get("return_to")).toBe("/dashboard?tab=2");
    for (const outside of ["https://evil.example/x", "//evil.example/x", "/\\evil.example", "javascript:alert(1)"]) {
      expect((await callbackFor(outside)).searchParams.get("return_to")).toBe("/");
    }
  });
});

describe("headers on every API response", () => {
  let savedNodeEnv: string | undefined;
  beforeEach(() => {
    savedNodeEnv = process.env["NODE_ENV"];
  });
  afterEach(() => {
    if (savedNodeEnv === undefined) delete process.env["NODE_ENV"];
    else process.env["NODE_ENV"] = savedNodeEnv;
  });

  test("nosniff and no-store unless the route set its own caching; HSTS only in production", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const { token } = await store.sessions.createToken(alice.id, "cli");
    const responses = [
      await bearer(token, "GET", "/v1/me"),
      await bearer(token, "POST", "/v1/auth/cli-tokens"), // a raw token in the body
      await handle(new Request(`${BASE}/v1/nowhere`)), // 404 from the router
      await handle(new Request(`${BASE}/v1/me`)), // 401
    ];
    for (const res of responses) {
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("cache-control")).toBe("no-store");
      // Development is plain http on localhost: pinning HTTPS there would break it.
      expect(res.headers.get("strict-transport-security")).toBeNull();
    }

    process.env["NODE_ENV"] = "production";
    const prod = createControlPlaneHandler(store, new IapSseHub(store.db), { iapPort: 8080, webOrigin: "https://www.easier.sh" });
    for (const path of ["/healthz", "/v1/me", "/auth/magic?token=nope"]) {
      const res = await prod(new Request(`https://api.easier.sh${path}`));
      // The site's own HSTS has no includeSubDomains, so api.easier.sh sends its own.
      expect(res.headers.get("strict-transport-security")).toBe("max-age=63072000; includeSubDomains");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });
});

describe("production session cookie (__Host- prefix)", () => {
  const API = "https://api.easier.sh";
  const DASHBOARD = "https://www.easier.sh";
  let prodHandle: (req: Request) => Promise<Response>;
  let savedNodeEnv: string | undefined;

  beforeEach(() => {
    savedNodeEnv = process.env["NODE_ENV"];
    process.env["NODE_ENV"] = "production";
    prodHandle = createControlPlaneHandler(store, new IapSseHub(store.db), { iapPort: 8080, webOrigin: DASHBOARD });
  });

  afterEach(() => {
    if (savedNodeEnv === undefined) delete process.env["NODE_ENV"];
    else process.env["NODE_ENV"] = savedNodeEnv;
  });

  const call = (cookie: string, method: string, path: string) =>
    prodHandle(new Request(`${API}${path}`, { method, headers: { Cookie: cookie, Origin: DASHBOARD } }));
  const setCookies = (res: Response) => res.headers.getSetCookie();
  /** Secure, Path=/ and no Domain: what browsers require of a `__Host-` cookie. */
  const expectHostCookie = (header: string | undefined) => {
    expect(header).toStartWith("__Host-easier_cp_sess=");
    expect(header).toContain("; Secure");
    expect(header).toContain("; Path=/;");
    expect(header!.toLowerCase()).not.toContain("domain=");
    // Lax: an app (another site) sends signed-in users to /auth/authorize with a top-level navigation.
    expect(header).toContain("; SameSite=Lax");
  };

  async function signIn(email: string): Promise<{ res: Response; token: string }> {
    const created = await store.sessions.createMagicLink(email, {});
    if ("rateLimited" in created) throw new Error("rate limited");
    const form = new FormData();
    form.set("token", created.rawToken);
    const res = await prodHandle(new Request(`${API}/auth/magic/verify`, { method: "POST", body: form, headers: { Origin: API } }));
    const pair = setCookies(res)[0]!.split(";")[0]!;
    return { res, token: decodeURIComponent(pair.slice(pair.indexOf("=") + 1)) };
  }

  test("sign-in, refresh and sign-out use __Host-easier_cp_sess", async () => {
    const { res, token } = await signIn("alice@acme.com");
    expect(res.status).toBe(302);
    expectHostCookie(setCookies(res)[0]);
    expect(setCookies(res)).toHaveLength(1);

    const cookie = `__Host-easier_cp_sess=${encodeURIComponent(token)}`;
    const me = await call(cookie, "GET", "/v1/me");
    expect(me.status).toBe(200);
    expect(setCookies(me)).toEqual([]);

    await store.db.run("UPDATE tokens SET last_used_at = 0");
    const renewed = await call(cookie, "GET", "/v1/me");
    expect(renewed.status).toBe(200);
    expectHostCookie(setCookies(renewed)[0]);
    expect(setCookies(renewed)[0]).toContain("Max-Age=2592000");

    const out = await call(cookie, "POST", "/v1/auth/logout");
    expect(out.status).toBe(200);
    expectHostCookie(setCookies(out)[0]);
    expect(setCookies(out)[0]).toStartWith("__Host-easier_cp_sess=;");
    expect(setCookies(out)[0]).toContain("Max-Age=0");
  });

  test("an app's cross-site navigation to /auth/authorize carries the session; cross-site mutations stay refused", async () => {
    const { token } = await signIn("alice@acme.com");
    const alice = (await store.users.getByEmail("alice@acme.com"))!;
    const { app } = await store.apps.createOrGet(alice, "board");
    const cookie = `__Host-easier_cp_sess=${encodeURIComponent(token)}`;
    // What a browser sends for a SameSite=Lax cookie on a top-level GET from the app's page (no Origin on a GET).
    const res = await prodHandle(
      new Request(`${API}/auth/authorize?app=${app.id}&return_to=/x`, {
        headers: { Cookie: cookie, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" },
      }),
    );
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!);
    // Only a code, redirected to the app's exact stored host.
    expect(location.hostname).toBe(app.hostname);
    expect(location.pathname).toBe("/__easier/callback");
    expect([...location.searchParams.keys()].sort()).toEqual(["code", "return_to"]);
    expect(setCookies(res)).toEqual([]);

    // A cookie-authenticated mutation from the app's origin is refused.
    const post = await prodHandle(
      new Request(`${API}/v1/apps`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: `https://board.easierapps.online`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "csrf" }),
      }),
    );
    expect(post.status).toBe(403);
  });

  test("a tossed easier_cp_sess is never read, even with a valid token, and is cleared", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const attacker = await store.sessions.createToken(alice.id, "session");
    const tossed = await call(`easier_cp_sess=${attacker.token}`, "GET", "/v1/me");
    expect(tossed.status).toBe(401);
    expect(setCookies(tossed)).toEqual(["easier_cp_sess=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure"]);
    // Not a session for mutations either.
    expect((await call(`easier_cp_sess=${attacker.token}`, "POST", "/v1/apps")).status).toBe(401);

    // Next to the real cookie, only the __Host- one counts (whatever the order).
    const { token: bob } = await signIn("bob@acme.com");
    for (const cookie of [
      `easier_cp_sess=${attacker.token}; __Host-easier_cp_sess=${bob}`,
      `__Host-easier_cp_sess=${bob}; easier_cp_sess=${attacker.token}`,
    ]) {
      const me = await call(cookie, "GET", "/v1/me");
      expect(me.status).toBe(200);
      expect(await me.json()).toMatchObject({ user: { email: "bob@acme.com" } });
      expect(setCookies(me)).toContain("easier_cp_sess=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure");
    }
  });

  test("several different __Host-easier_cp_sess values count as none", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const other = await store.sessions.createToken(alice.id, "session");
    const { token } = await signIn("bob@acme.com");
    // Each one alone is a session...
    expect((await call(`__Host-easier_cp_sess=${token}`, "GET", "/v1/me")).status).toBe(200);
    expect((await call(`__Host-easier_cp_sess=${other.token}`, "GET", "/v1/me")).status).toBe(200);
    // ...together, in either order, they are none.
    for (const cookie of [
      `__Host-easier_cp_sess=${token}; __Host-easier_cp_sess=${other.token}`,
      `__Host-easier_cp_sess=${other.token}; __Host-easier_cp_sess=${token}`,
    ]) {
      expect((await call(cookie, "GET", "/v1/me")).status).toBe(401);
    }
  });

  test("the cookie name matches exactly: Unicode spaces around it make a different (unprotected) cookie", async () => {
    // Browsers strip only space and tab around a cookie name before checking the __Host- prefix, so a name with a
    // no-break space is an ordinary cookie another subdomain can set; String.trim() would have equated the two.
    const { token } = await signIn("bob@acme.com");
    for (const name of ["\u00a0__Host-easier_cp_sess", "__Host-easier_cp_sess\u00a0"]) {
      expect((await call(`${name}=${token}`, "GET", "/v1/me")).status).toBe(401);
    }
    // Space and tab are stripped, as browsers do.
    expect((await call(`other=1; \t__Host-easier_cp_sess=${token} \t`, "GET", "/v1/me")).status).toBe(200);
  });

  test("a legacy cookie with an undecodable value is still cleared", async () => {
    const res = await call("easier_cp_sess=%E0%A4%A", "GET", "/v1/me");
    expect(res.status).toBe(401);
    expect(setCookies(res)).toEqual(["easier_cp_sess=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure"]);
  });
});
