import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { parseGoogleOAuthConfig, type GoogleSignInConfig } from "../google-oidc.ts";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { googleEmailIsAuthoritative } from "../store/identities.ts";
import { ControlPlaneStore } from "../store/index.ts";

const BASE = "http://localhost:4000";
const WEB = "http://localhost:3000";
const OP = "https://op.test";
const CLIENT_ID = "test-client.apps.googleusercontent.com";
const IAP_STATE = "s_0123456789abcdefghijklmnop";

type IdClaims = Record<string, unknown>;

/**
 * A fake OpenID Provider behind openid-client's custom fetch: discovery, JWKS and a token endpoint that checks the
 * client, PKCE and the redirect_uri, and answers with an ID token built from the claims the test chose for the code.
 */
async function fakeProvider() {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map<string, { challenge: string; redirectUri: string; claims: IdClaims }>();
  const metadata = {
    issuer: OP,
    authorization_endpoint: `${OP}/authorize`,
    token_endpoint: `${OP}/token`,
    jwks_uri: `${OP}/jwks`,
    response_types_supported: ["code"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    code_challenge_methods_supported: ["S256"],
  };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.pathname === "/.well-known/openid-configuration") return json(metadata);
    if (url.pathname === "/jwks") return json({ keys: [jwk] });
    if (url.pathname === "/token") {
      const form = new URLSearchParams(String(init?.body ?? ""));
      const code = form.get("code") ?? "";
      const grant = codes.get(code);
      codes.delete(code);
      if (!grant || form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== "test-secret-value") {
        return json({ error: "invalid_grant" }, 400);
      }
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (challenge !== grant.challenge || form.get("redirect_uri") !== grant.redirectUri) {
        return json({ error: "invalid_grant" }, 400);
      }
      const now = Math.floor(Date.now() / 1000);
      const idToken = await new SignJWT({ iss: OP, aud: CLIENT_ID, iat: now, exp: now + 300, ...grant.claims })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .sign(privateKey);
      return json({ access_token: "at", token_type: "Bearer", expires_in: 300, id_token: idToken });
    }
    return json({ error: "not_found" }, 404);
  }) as typeof fetch;

  return {
    fetch: fetchImpl,
    /**
     * The user consents at the provider: the callback URL it would redirect to, for `authorizeUrl` (our redirect to
     * the provider). `claims` go into the ID token (the request's nonce unless they set one).
     */
    consent(authorizeUrl: string, claims: IdClaims): string {
      const req = new URL(authorizeUrl);
      const code = randomBytes(8).toString("hex");
      codes.set(code, {
        challenge: req.searchParams.get("code_challenge")!,
        redirectUri: req.searchParams.get("redirect_uri")!,
        claims: { nonce: req.searchParams.get("nonce"), ...claims },
      });
      const callback = new URL(req.searchParams.get("redirect_uri")!);
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", req.searchParams.get("state")!);
      return callback.toString();
    },
  };
}

let dir: string;
let store: ControlPlaneStore;
let op: Awaited<ReturnType<typeof fakeProvider>>;
let handle: (req: Request) => Promise<Response>;

const open = (google: GoogleSignInConfig | undefined) => {
  handle = createControlPlaneHandler(store, new IapSseHub(store.db), {
    iapPort: 8080,
    webOrigin: WEB,
    ...(google ? { google } : {}),
  });
};

beforeEach(async () => {
  // Development over http (plain cookie names) without the development sign-in shortcuts.
  process.env["EASIER_DEV_MODE"] = "true";
  delete process.env["EASIER_DEV_AUTH"];
  dir = mkdtempSync(join(tmpdir(), "easier-google-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  op = await fakeProvider();
  open({ clientId: CLIENT_ID, clientSecret: "test-secret-value", issuer: OP, fetch: op.fetch });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const cookiePair = (setCookie: string) => setCookie.split(";")[0]!;
const findCookie = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
/** The flow cookie a response sets or clears (one per sign-in: `easier_oauth_<start of its state>`). */
const flowCookieOf = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith("easier_oauth_"));
const sessionOf = (res: Response) => cookiePair(findCookie(res, "easier_cp_sess")!);

/** POSTs the "Continue with Google" form (from the dashboard unless `origin` says otherwise). */
function start(fields: Record<string, string> = {}, origin: string | null = WEB): Promise<Response> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  const headers: Record<string, string> = {};
  if (origin) headers["Origin"] = origin;
  return handle(new Request(`${BASE}/auth/google/start`, { method: "POST", body: form, headers }));
}

/** The provider's redirect back to us, with the browser's cookies. */
const callback = (url: string, cookie?: string) => handle(new Request(url, { headers: cookie ? { Cookie: cookie } : {} }));

/** A whole Google sign-in: start, consent at the provider with `claims`, the callback. */
async function signIn(claims: IdClaims, fields: Record<string, string> = {}): Promise<Response> {
  const started = await start(fields);
  expect(started.status).toBe(303);
  const flowCookie = cookiePair(flowCookieOf(started)!);
  return callback(op.consent(started.headers.get("location")!, claims), flowCookie);
}

const me = async (cookie: string) =>
  (await (await handle(new Request(`${BASE}/v1/me`, { headers: { Cookie: cookie } }))).json()) as {
    user: { id: string; email: string; display_name: string; org_domain: string };
    token_kind: string;
    google_workspace_domain: string;
  };

const ALICE = { sub: "g-alice", email: "alice@acme.com", email_verified: true, hd: "acme.com", name: "Alice Chen" };

describe("Google sign-in to the dashboard", () => {
  test("starts an authorization code flow with PKCE, state and nonce, bound to this browser by a flow cookie", async () => {
    const started = await start();
    expect(started.status).toBe(303);
    const location = new URL(started.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(`${OP}/authorize`);
    expect(location.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(location.searchParams.get("redirect_uri")).toBe(`${BASE}/auth/google/callback`);
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("scope")).toBe("openid email profile");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get("state")!.length).toBeGreaterThanOrEqual(32);
    expect(location.searchParams.get("nonce")!.length).toBeGreaterThanOrEqual(32);
    expect(location.search).not.toContain("code_verifier");

    const flowCookie = flowCookieOf(started)!;
    expect(flowCookie).toStartWith(`easier_oauth_${location.searchParams.get("state")!.slice(0, 16)}=`);
    expect(flowCookie).toContain("HttpOnly");
    expect(flowCookie).toContain("SameSite=Lax");
    expect(flowCookie).toContain("Max-Age=600");
  });

  test("signs in with a browser session cookie, clears the flow cookie and links the Google account", async () => {
    const signedIn = await signIn(ALICE);
    expect(signedIn.status).toBe(302);
    expect(signedIn.headers.get("location")).toBe(`${WEB}/`);
    expect(findCookie(signedIn, "easier_cp_sess")).toContain("HttpOnly");
    expect(flowCookieOf(signedIn)).toContain("Max-Age=0");

    expect(await me(sessionOf(signedIn))).toMatchObject({
      user: { email: "alice@acme.com", display_name: "Alice Chen", org_domain: "acme.com" },
      token_kind: "session",
      google_workspace_domain: "acme.com",
    });
    const linked = await store.db.get<{ hosted_domain: string }>(
      "SELECT hosted_domain FROM user_identities WHERE provider = 'google' AND subject = 'g-alice'",
    );
    expect(linked?.hosted_domain).toBe("acme.com");
    expect(await store.db.get("SELECT 1 AS x FROM audit_events WHERE event_type = 'user.identity_linked'")).not.toBeNull();
  });

  test("links to the existing account of the same email; its sessions keep working", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const before = await store.sessions.createToken(alice.id, "session");
    const signedIn = await signIn(ALICE);
    expect(signedIn.status).toBe(302);
    expect((await me(sessionOf(signedIn))).user.id).toBe(alice.id);
    expect(await store.sessions.resolveToken(before.token)).not.toBeNull();
  });

  test("a linked Google account keeps signing in as its user after its email changes", async () => {
    await signIn(ALICE);
    const alice = (await store.users.getByEmail("alice@acme.com"))!;
    const renamed = await signIn({ ...ALICE, email: "alice.chen@acme.com" });
    expect(renamed.status).toBe(302);
    expect((await me(sessionOf(renamed))).user).toMatchObject({ id: alice.id, email: "alice@acme.com" });
    expect(await store.users.getByEmail("alice.chen@acme.com")).toBeNull();
  });

  test("Gmail accounts sign in; accounts on addresses Google doesn't manage are refused", async () => {
    const gmail = await signIn({ sub: "g-bob", email: "Bob@Gmail.com", email_verified: true });
    expect(gmail.status).toBe(302);
    expect(await store.users.getByEmail("bob@gmail.com")).not.toBeNull();

    // A personal Google account registered with alice@acme.com, outside Acme's Workspace: Google verified the mailbox
    // once but doesn't vouch for it; it must neither create nor take over alice@acme.com.
    const alice = await store.users.upsert("alice@acme.com");
    const foreign = await signIn({ sub: "g-mallory", email: "alice@acme.com", email_verified: true });
    expect(foreign.status).toBe(403);
    expect(await foreign.text()).toContain("emailed link");
    expect(findCookie(foreign, "easier_cp_sess")).toBeUndefined();
    expect(await store.db.get("SELECT 1 AS x FROM user_identities WHERE subject = 'g-mallory'")).toBeNull();
    expect(await store.sessions.listTokens(alice.id)).toHaveLength(0);

    const unverified = await signIn({ sub: "g-carol", email: "carol@gmail.com", email_verified: false });
    expect(unverified.status).toBe(403);
    expect(await store.users.getByEmail("carol@gmail.com")).toBeNull();
  });

  test("a suspended account can't sign in with Google, and nothing is linked to it", async () => {
    await store.users.upsert("alice@acme.com");
    await store.db.run("UPDATE users SET suspended_at = 1 WHERE email = 'alice@acme.com'");
    const refused = await signIn(ALICE);
    expect(refused.status).toBe(403);
    expect(findCookie(refused, "easier_cp_sess")).toBeUndefined();
    expect(await store.db.get("SELECT 1 AS x FROM user_identities WHERE subject = 'g-alice'")).toBeNull();
  });

  test("a linked account whose user was suspended since can't sign in either", async () => {
    await signIn(ALICE);
    await store.db.run("UPDATE users SET suspended_at = 1 WHERE email = 'alice@acme.com'");
    const refused = await signIn({ ...ALICE, email: "alice.chen@acme.com" });
    expect(refused.status).toBe(403);
    expect(findCookie(refused, "easier_cp_sess")).toBeUndefined();
  });
});

describe("forged and replayed Google callbacks", () => {
  test("a callback without this browser's flow cookie signs no one in (login CSRF)", async () => {
    const started = await start();
    const forged = await callback(op.consent(started.headers.get("location")!, ALICE));
    expect(forged.status).toBe(400);
    expect(findCookie(forged, "easier_cp_sess")).toBeUndefined();
  });

  test("a callback with another state (another site's) can't complete nor cancel the sign-in", async () => {
    const started = await start();
    const flowCookie = cookiePair(flowCookieOf(started)!);
    const good = op.consent(started.headers.get("location")!, ALICE);
    const tampered = new URL(good);
    tampered.searchParams.set("state", "x".repeat(43));
    const other = await callback(tampered.toString(), flowCookie);
    expect(other.status).toBe(400);
    expect(other.headers.getSetCookie()).toEqual([]);
    // A crafted callback carrying the browser's own flow cookie under the right name but another state: refused, and
    // the browser keeps the cookie (the response deletes nothing), so the genuine callback still completes.
    const forged = new URL(good);
    forged.searchParams.set("state", `${new URL(good).searchParams.get("state")!.slice(0, 16)}${"y".repeat(27)}`);
    const refused = await callback(forged.toString(), flowCookie);
    expect(refused.status).toBe(400);
    expect(flowCookieOf(refused)).toBeUndefined();
    expect((await callback(good, flowCookie)).status).toBe(302);
  });

  test("sign-ins started in two tabs both complete, whichever returns first", async () => {
    const first = await start();
    const second = await start();
    const cookies = `${cookiePair(flowCookieOf(first)!)}; ${cookiePair(flowCookieOf(second)!)}`;
    const firstBack = await callback(op.consent(first.headers.get("location")!, ALICE), cookies);
    const secondBack = await callback(op.consent(second.headers.get("location")!, ALICE), cookies);
    expect(firstBack.status).toBe(302);
    expect(secondBack.status).toBe(302);
    // Each callback deletes only its own flow cookie.
    expect(flowCookieOf(firstBack)).toStartWith(cookiePair(flowCookieOf(first)!).split("=")[0]!);
    expect(flowCookieOf(secondBack)).toStartWith(cookiePair(flowCookieOf(second)!).split("=")[0]!);
  });

  test("a callback can't be replayed", async () => {
    const started = await start();
    const flowCookie = cookiePair(flowCookieOf(started)!);
    const url = op.consent(started.headers.get("location")!, ALICE);
    expect((await callback(url, flowCookie)).status).toBe(302);
    const again = await callback(url, flowCookie);
    expect(again.status).toBe(400);
    expect(findCookie(again, "easier_cp_sess")).toBeUndefined();
  });

  test("ID tokens with the wrong nonce, audience or issuer, or expired, are refused", async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const bad of [
      { nonce: "not-the-flows-nonce" },
      { aud: "someone-else.apps.googleusercontent.com" },
      { iss: "https://evil.example" },
      { iat: now - 7200, exp: now - 3600 },
    ]) {
      const refused = await signIn({ ...ALICE, ...bad });
      expect(refused.status).toBe(401);
      expect(findCookie(refused, "easier_cp_sess")).toBeUndefined();
    }
    expect(await store.users.getByEmail("alice@acme.com")).toBeNull();
  });

  test("a cancelled sign-in shows a way back and clears the flow cookie", async () => {
    const started = await start();
    const flowCookie = cookiePair(flowCookieOf(started)!);
    const state = new URL(started.headers.get("location")!).searchParams.get("state")!;
    const cancelled = await callback(
      `${BASE}/auth/google/callback?error=access_denied&state=${encodeURIComponent(state)}`,
      flowCookie,
    );
    expect(cancelled.status).toBe(401);
    expect(flowCookieOf(cancelled)).toContain("Max-Age=0");
  });

  test("only our pages may start a sign-in", async () => {
    expect((await start({}, "https://evil.example")).status).toBe(403);
    expect((await start({}, null)).status).toBe(403);
  });
});

describe("Google sign-in for app viewers", () => {
  test("the app sign-in page offers Google first; the sign-in returns to the app's IAP with its state", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "board");

    const page = await handle(new Request(`${BASE}/auth/authorize?app=${app.id}&return_to=%2Fx&state=${IAP_STATE}`));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html.indexOf("/auth/google/start")).toBeGreaterThan(0);
    expect(html.indexOf("/auth/google/start")).toBeLessThan(html.indexOf('action="/auth/authorize"'));
    expect(html).toContain(`name="iap_state" value="${IAP_STATE}"`);
    // The Google form's POST is answered with a redirect to the provider: form-action must allow it.
    expect(page.headers.get("content-security-policy")).toContain(OP);
    // No development shortcuts unless development sign-in is on.
    expect(html).not.toContain("alice@acme.com");
    expect(html).not.toContain("dev SSO");

    const signedIn = await signIn(ALICE, { app: app.id, return_to: "/x", iap_state: IAP_STATE });
    expect(signedIn.status).toBe(302);
    const location = new URL(signedIn.headers.get("location")!);
    expect(location.pathname).toBe("/__easier/callback");
    expect(location.searchParams.get("return_to")).toBe("/x");
    expect(location.searchParams.get("state")).toBe(IAP_STATE);
    expect(findCookie(signedIn, "easier_cp_sess")).toBeDefined();
    expect(flowCookieOf(signedIn)).toContain("Max-Age=0");
    expect((await store.sessions.consumeAuthCode(location.searchParams.get("code")!, app.id))?.email).toBe(
      "alice@acme.com",
    );
  });

  test("a viewer without access lands on the request-access page, signed in", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "board");
    const bob = await signIn(
      { sub: "g-bob", email: "bob@acme.com", email_verified: true, hd: "acme.com" },
      { app: app.id, return_to: "/" },
    );
    expect(bob.status).toBe(403);
    expect(await bob.text()).toContain("You need access");
    expect(findCookie(bob, "easier_cp_sess")).toBeDefined();
    expect(flowCookieOf(bob)).toContain("Max-Age=0");
  });

  test("a return_to that isn't a path in the app is dropped", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "board");
    const signedIn = await signIn(ALICE, { app: app.id, return_to: "//evil.example/x" });
    expect(new URL(signedIn.headers.get("location")!).searchParams.get("return_to")).toBe("/");
  });

  test("a state that doesn't look like the IAP's is not echoed", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "board");
    const session = await store.sessions.createToken(alice.id, "session");
    const res = await handle(
      new Request(`${BASE}/auth/authorize?app=${app.id}&state=${encodeURIComponent("bad state<>")}`, {
        headers: { Cookie: `easier_cp_sess=${session.token}` },
      }),
    );
    expect(new URL(res.headers.get("location")!).searchParams.has("state")).toBe(false);
  });

  test("a magic link carries the IAP's state to the app's callback", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "board");
    const created = await store.sessions.createMagicLink("alice@acme.com", {
      appId: app.id,
      returnTo: "/x",
      iapState: IAP_STATE,
    });
    if ("rateLimited" in created) throw new Error("rate limited");
    const form = new FormData();
    form.set("token", created.rawToken);
    const verified = await handle(
      new Request(`${BASE}/auth/magic/verify`, { method: "POST", body: form, headers: { Origin: BASE } }),
    );
    expect(new URL(verified.headers.get("location")!).searchParams.get("state")).toBe(IAP_STATE);
  });
});

describe("magic links opened in another browser", () => {
  /** Requests a link from the dashboard: its URL and the requesting browser's cookie. */
  async function requestLink(email: string, appId?: string) {
    const res = await handle(
      new Request(`${BASE}/v1/auth/magic-link/request`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: WEB },
        body: JSON.stringify({ email, ...(appId ? { app_id: appId } : {}) }),
      }),
    );
    const { dev_preview_url } = (await res.json()) as { dev_preview_url: string };
    const requester = findCookie(res, "easier_signin")!;
    expect(requester).toContain("HttpOnly");
    expect(requester).toContain("Max-Age=600");
    return { url: dev_preview_url, requester: cookiePair(requester) };
  }

  test("the requesting browser confirms without a warning", async () => {
    const { url, requester } = await requestLink("alice@acme.com");
    const page = await (await handle(new Request(url, { headers: { Cookie: requester } }))).text();
    expect(page).not.toContain("requested from another browser");
  });

  test("a forwarded link warns before signing anyone in as its requester (app login CSRF)", async () => {
    // Mallory can open the board; she requests a link for herself from its sign-in page and forwards it to Bob.
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "board");
    const { url } = await requestLink("mallory@acme.com", app.id);
    const page = await (await handle(new Request(url))).text();
    expect(page).toContain("requested from another browser or device");
    expect(page).toContain("mallory@acme.com");
  });

  test("other sites can't request links (nor plant the requester cookie); scripts get links that always warn", async () => {
    const foreign = await handle(
      new Request(`${BASE}/v1/auth/magic-link/request`, {
        method: "POST",
        // A top-level text/plain form post from another site, its body shaped as JSON.
        headers: { "Content-Type": "text/plain", Origin: "https://evil.example" },
        body: JSON.stringify({ email: "mallory@acme.com" }),
      }),
    );
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toEqual({ error: "forbidden_origin" });
    expect(foreign.headers.getSetCookie()).toEqual([]);

    const script = await handle(
      new Request(`${BASE}/v1/auth/magic-link/request`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alice@acme.com" }),
      }),
    );
    expect(script.status).toBe(200);
    expect(findCookie(script, "easier_signin")).toBeUndefined();
    const { dev_preview_url } = (await script.json()) as { dev_preview_url: string };
    expect(await (await handle(new Request(dev_preview_url))).text()).toContain("requested from another browser");
  });

  test("several links from one browser share its requester cookie", async () => {
    const first = await requestLink("alice@acme.com");
    const res = await handle(
      new Request(`${BASE}/v1/auth/magic-link/request`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: WEB, Cookie: first.requester },
        body: JSON.stringify({ email: "alice@acme.com" }),
      }),
    );
    expect(cookiePair(findCookie(res, "easier_signin")!)).toBe(first.requester);
    const page = await (await handle(new Request(first.url, { headers: { Cookie: first.requester } }))).text();
    expect(page).not.toContain("requested from another browser");
  });
});

describe("when Google sign-in is off", () => {
  test("the pages don't offer it and its endpoints say so", async () => {
    open(undefined);
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "board");
    const page = await (await handle(new Request(`${BASE}/auth/authorize?app=${app.id}`))).text();
    expect(page).not.toContain("/auth/google/start");
    expect(await (await handle(new Request(`${BASE}/v1/auth/providers`))).json()).toEqual({ google: false, email: true });
    expect((await start()).status).toBe(404);
  });

  test("the providers endpoint says when it is on", async () => {
    expect(await (await handle(new Request(`${BASE}/v1/auth/providers`))).json()).toEqual({ google: true, email: true });
  });
});

describe("Google's authority over an email", () => {
  test("only verified Gmail and Google Workspace addresses", () => {
    expect(googleEmailIsAuthoritative({ sub: "1", email: "a@gmail.com", email_verified: true })).toBe(true);
    expect(googleEmailIsAuthoritative({ sub: "1", email: "a@acme.com", email_verified: true, hd: "acme.com" })).toBe(
      true,
    );
    expect(googleEmailIsAuthoritative({ sub: "1", email: "a@acme.com", email_verified: true })).toBe(false);
    expect(googleEmailIsAuthoritative({ sub: "1", email: "a@gmail.com", email_verified: false })).toBe(false);
    expect(googleEmailIsAuthoritative({ sub: "1", email: "a@gmail.com", email_verified: "true" })).toBe(false);
    expect(googleEmailIsAuthoritative({ sub: "1", email: "a@gmail.com.evil.example", email_verified: true })).toBe(
      false,
    );
  });

  test("EASIER_GOOGLE_OAUTH is parsed strictly", () => {
    expect(parseGoogleOAuthConfig(undefined)).toBeNull();
    expect(parseGoogleOAuthConfig("")).toBeNull();
    expect(parseGoogleOAuthConfig(JSON.stringify({ client_id: CLIENT_ID, client_secret: "GOCSPX-abcdefghij" }))).toEqual(
      { clientId: CLIENT_ID, clientSecret: "GOCSPX-abcdefghij" },
    );
    expect(() => parseGoogleOAuthConfig("not json")).toThrow();
    expect(() =>
      parseGoogleOAuthConfig(JSON.stringify({ client_id: "x", client_secret: "GOCSPX-abcdefghij" })),
    ).toThrow();
    expect(() => parseGoogleOAuthConfig(JSON.stringify({ client_id: CLIENT_ID }))).toThrow();
    // The file Google's console downloads for a Web application client works as is (the rest of it is ignored).
    const downloaded = {
      web: {
        client_id: ` ${CLIENT_ID}\n`,
        project_id: "easier",
        auth_uri: "https://accounts.google.com/o/oauth2/auth",
        token_uri: "https://oauth2.googleapis.com/token",
        client_secret: "GOCSPX-abcdefghij",
        redirect_uris: ["https://api.easier.sh/auth/google/callback"],
      },
    };
    expect(parseGoogleOAuthConfig(JSON.stringify(downloaded))).toEqual({
      clientId: CLIENT_ID,
      clientSecret: "GOCSPX-abcdefghij",
    });
    // A desktop client's file can't work with a server-side redirect: refused with a reason.
    expect(() =>
      parseGoogleOAuthConfig(JSON.stringify({ installed: { client_id: CLIENT_ID, client_secret: "GOCSPX-abcdefghij" } })),
    ).toThrow(/desktop/);
  });
});
