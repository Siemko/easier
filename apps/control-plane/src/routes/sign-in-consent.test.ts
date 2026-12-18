import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore, type AppRecord, type UserRecord } from "../store/index.ts";
import { cleanReturnTo } from "./auth.ts";

const API = "http://localhost:4000";
const WEB = "http://localhost:3000";
let dir: string;
let store: ControlPlaneStore;
let handle: (req: Request) => Promise<Response>;

beforeEach(async () => {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  dir = mkdtempSync(join(tmpdir(), "easier-consent-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  handle = createControlPlaneHandler(store, new IapSseHub(store.db), { iapPort: 8080, webOrigin: WEB });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A signed-in browser: its cookie header. */
async function browserOf(user: UserRecord): Promise<string> {
  const { token } = await store.sessions.createToken(user.id, "session");
  return `easier_cp_sess=${encodeURIComponent(token)}`;
}

/** What a browser sends for the top-level navigation an app's page (another site) triggers. */
const authorize = (cookie: string, app: AppRecord, returnTo = "/") =>
  handle(
    new Request(`${API}/auth/authorize?app=${app.id}&return_to=${encodeURIComponent(returnTo)}`, {
      headers: { Cookie: cookie, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" },
    }),
  );

const consentField = (html: string, name: string) =>
  new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "";

/** The consent form's POST, as the page's own form sends it (every field of the page, our origin). */
async function agree(cookie: string, page: string, overrides: { origin?: string | null; token?: string; app?: string } = {}) {
  const form = new URLSearchParams({
    app: overrides.app ?? consentField(page, "app"),
    return_to: consentField(page, "return_to"),
    iap_state: consentField(page, "iap_state"),
    consent_token: overrides.token ?? consentField(page, "consent_token"),
  });
  const headers: Record<string, string> = { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" };
  if (overrides.origin !== null) headers["Origin"] = overrides.origin ?? API;
  return handle(new Request(`${API}/auth/consent`, { method: "POST", headers, body: form.toString() }));
}

const codes = async () => Number((await store.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM auth_codes"))!.n);
const makePublic = (app: AppRecord) => store.db.run("UPDATE apps SET visibility = 'public' WHERE id = ?", app.id);

async function publicApp(slug = "attacker-app") {
  const owner = await store.users.upsert("mallory@evil.test");
  const { app } = await store.apps.createOrGet(owner, slug);
  await makePublic(app);
  return { owner, app: (await store.apps.getById(app.id))! };
}

describe("GET /auth/authorize asks before identifying a user to a public or org-wide app", () => {
  test("a public app, first visit: the consent page, and no code", async () => {
    const { app } = await publicApp();
    const visitor = await store.users.upsert("victim@acme.com", "Vic Tim");
    const res = await authorize(await browserOf(visitor), app, "/landing");
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    const html = await res.text();
    expect(html).toContain("victim@acme.com");
    expect(html).toContain(app.hostname);
    expect(html).toContain("will see your email address and name");
    expect(html).toContain(">Continue</button>");
    expect(html).toContain(">Cancel</a>");
    expect(consentField(html, "return_to")).toBe("/landing");
    expect(await codes()).toBe(0);
    // Can't be framed (clickjacking), and the form may redirect to the app's callback only.
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain(`form-action 'self' http://${app.hostname}:8080`);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("the page escapes what it shows", async () => {
    const { app } = await publicApp();
    const visitor = await store.users.upsert('"><img src=x onerror=alert(1)>@acme.com');
    const html = await (await authorize(await browserOf(visitor), app)).text();
    expect(html).not.toContain("<img src=x");
  });

  test("Continue needs our own Origin and this session's token: without them no code is issued", async () => {
    const { app } = await publicApp();
    const visitor = await store.users.upsert("victim@acme.com");
    const cookie = await browserOf(visitor);
    const page = await (await authorize(cookie, app)).text();

    // No Origin (a cross-site form post from an old browser, a script), a foreign Origin, and the app's own.
    for (const origin of [null, "https://evil.example", `https://${app.hostname}`, WEB]) {
      const res = await agree(cookie, page, { origin });
      expect(res.status).toBe(403);
      expect(res.headers.get("location")).toBeNull();
    }
    // Our Origin, but no token, a wrong one, or another session's.
    const other = await store.users.upsert("other@acme.com");
    const otherPage = await (await authorize(await browserOf(other), app)).text();
    for (const token of ["", "nope", consentField(otherPage, "consent_token")]) {
      expect((await agree(cookie, page, { token })).status).toBe(403);
    }
    // A token for one app is no token for another.
    const { app: second } = await publicApp("second-app");
    expect((await agree(cookie, page, { app: second.id })).status).toBe(403);
    // No session at all.
    const anonymous = await handle(
      new Request(`${API}/auth/consent`, {
        method: "POST",
        headers: { Origin: API, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ app: app.id, consent_token: consentField(page, "consent_token") }).toString(),
      }),
    );
    expect(anonymous.status).toBe(400);

    expect(await codes()).toBe(0);
    expect(await store.sessions.hasSignInConsent(visitor.id, app.id)).toBe(false);
  });

  test("Continue issues the code and the redirect the GET used to; the next visit is silent", async () => {
    const { app } = await publicApp();
    const visitor = await store.users.upsert("victim@acme.com");
    const cookie = await browserOf(visitor);
    const page = await (await authorize(cookie, app, "/board?x=1")).text();

    const res = await agree(cookie, page);
    expect(res.status).toBe(302);
    const callback = new URL(res.headers.get("location")!);
    expect(callback.hostname).toBe(app.hostname);
    expect(callback.pathname).toBe("/__easier/callback");
    expect(callback.searchParams.get("return_to")).toBe("/board?x=1");
    // The code is the visitor's, once.
    expect(await store.sessions.consumeAuthCode(callback.searchParams.get("code")!, app.id)).toMatchObject({
      id: visitor.id,
    });
    expect(await store.sessions.hasSignInConsent(visitor.id, app.id)).toBe(true);

    const again = await authorize(cookie, app, "/elsewhere");
    expect(again.status).toBe(302);
    expect(new URL(again.headers.get("location")!).searchParams.get("return_to")).toBe("/elsewhere");

    // Consent is per app and per person: another app, and another visitor, are asked.
    const { app: second } = await publicApp("second-app");
    expect((await authorize(cookie, second)).status).toBe(200);
    const stranger = await store.users.upsert("stranger@acme.com");
    expect((await authorize(await browserOf(stranger), app)).status).toBe(200);
  });

  test("the iap state travels through the consent page to the callback", async () => {
    const { app } = await publicApp();
    const visitor = await store.users.upsert("victim@acme.com");
    const cookie = await browserOf(visitor);
    const state = "abcdefghijklmnopqrstuvwxyz012345";
    const page = await (
      await handle(new Request(`${API}/auth/authorize?app=${app.id}&return_to=%2F&state=${state}`, { headers: { Cookie: cookie } }))
    ).text();
    expect(consentField(page, "iap_state")).toBe(state);
    const callback = new URL((await agree(cookie, page)).headers.get("location")!);
    expect(callback.searchParams.get("state")).toBe(state);
  });

  test("signing out everywhere takes the consent back", async () => {
    const { app } = await publicApp();
    const visitor = await store.users.upsert("victim@acme.com");
    const cookie = await browserOf(visitor);
    await agree(cookie, await (await authorize(cookie, app)).text());
    expect(await store.sessions.hasSignInConsent(visitor.id, app.id)).toBe(true);

    await store.sessions.signOutEverywhere(visitor.id);
    expect(await store.sessions.hasSignInConsent(visitor.id, app.id)).toBe(false);
    const fresh = await browserOf((await store.users.getByEmail("victim@acme.com"))!);
    expect((await authorize(fresh, app)).status).toBe(200);
  });

  test("Cancel leaves without a code: a public app's anonymous view, the dashboard for an org app", async () => {
    const { app } = await publicApp();
    const visitor = await store.users.upsert("victim@acme.com");
    const html = await (await authorize(await browserOf(visitor), app, "/landing")).text();
    expect(html).toContain(`href="http://${app.hostname}:8080/landing"`);
    expect(await codes()).toBe(0);

    const owner = await store.users.upsert("boss@acme.com");
    const { app: orgApp } = await store.apps.createOrGet(owner, "team-board");
    await store.db.run("UPDATE apps SET visibility = 'org', org_domain = ? WHERE id = ?", owner.org_domain, orgApp.id);
    const orgPage = await (await authorize(await browserOf(await store.users.upsert("peer@acme.com")), orgApp)).text();
    expect(orgPage).toContain(`href="${WEB}/"`);
  });

  test("an org-wide app asks its colleagues too", async () => {
    const owner = await store.users.upsert("boss@acme.com");
    const { app } = await store.apps.createOrGet(owner, "team-board");
    await store.db.run("UPDATE apps SET visibility = 'org', org_domain = ? WHERE id = ?", owner.org_domain, app.id);
    const colleague = await store.users.upsert("peer@acme.com");
    const cookie = await browserOf(colleague);
    const res = await authorize(cookie, app);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("peer@acme.com");
    expect(await codes()).toBe(0);
    // Continuing works, and is remembered.
    const consented = await agree(cookie, await (await authorize(cookie, app)).text());
    expect(consented.status).toBe(302);
    expect((await authorize(cookie, app)).status).toBe(302);
    // Someone outside the organization has no role at all: asked for access, never for consent.
    const outsider = await store.users.upsert("someone@other.example");
    expect((await authorize(await browserOf(outsider), app)).status).toBe(403);
  });

  test("only the owner is not asked: an email share or a grant needs consent too, with its own wording", async () => {
    const { owner, app } = await publicApp();
    expect((await authorize(await browserOf(owner), app)).status).toBe(302);

    for (const visibility of ["public", "restricted"]) {
      const { app: shared } = await store.apps.createOrGet(owner, `shared-${visibility}`);
      await store.db.run("UPDATE apps SET visibility = ? WHERE id = ?", visibility, shared.id);
      // By email before they have an account (an invitation), and by user once they have one.
      await store.apps.updateSharing(shared.id, owner, { upsertGrant: { email: "Invited@Acme.com", role: "user" } });
      const invited = await store.users.upsert("invited@acme.com");
      const granted = await store.users.upsert("granted@acme.com");
      await store.apps.updateSharing(shared.id, owner, { upsertGrant: { email: granted.email, role: "editor" } });
      for (const person of [invited, granted]) {
        const cookie = await browserOf(person);
        const res = await authorize(cookie, shared);
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain("was shared with you.");
        expect(html).not.toContain("anyone who visits it");
        // Continue works once, and is remembered.
        expect((await agree(cookie, html)).status).toBe(302);
        expect((await authorize(cookie, shared)).status).toBe(302);
      }
    }
    // One silent code for the owner; four visits of a person (two apps, two people each) give two codes: the Continue
    // and the silent visit after it.
    expect(await codes()).toBe(1 + 4 * 2);
  });

  test("the page says why the app is open to you: public, your organization, or shared with you", async () => {
    const { app: publicOne } = await publicApp();
    const visitor = await store.users.upsert("victim@acme.com");
    const cookie = await browserOf(visitor);
    const publicHtml = await (await authorize(cookie, publicOne)).text();
    expect(publicHtml).toContain("is open to anyone who visits it.");

    const boss = await store.users.upsert("boss@acme.com");
    const { app: orgApp } = await store.apps.createOrGet(boss, "team-board");
    await store.db.run("UPDATE apps SET visibility = 'org', org_domain = ? WHERE id = ?", boss.org_domain, orgApp.id);
    const orgHtml = await (await authorize(cookie, orgApp)).text();
    expect(orgHtml).toContain("is open to everyone in your organization.");
    expect(orgHtml).not.toContain("anyone who visits it");
  });

  test("a bearer token (CLI, agent, the eval harness) is the holder acting on purpose: no consent page, any role", async () => {
    const owner = await store.users.upsert("boss@acme.com");
    const { app } = await store.apps.createOrGet(owner, "team-board");
    await store.db.run("UPDATE apps SET visibility = 'org', org_domain = ? WHERE id = ?", owner.org_domain, app.id);
    const shared = (await store.apps.createOrGet(owner, "shared-board")).app;
    const viewer = await store.users.upsert("viewer@acme.com");
    await store.apps.updateSharing(shared.id, owner, { upsertGrant: { email: viewer.email, role: "user" } });
    const publicOne = (await publicApp()).app;

    for (const kind of ["cli", "agent"] as const) {
      const { token } = await store.sessions.createToken(viewer.id, kind);
      for (const target of [app, shared, publicOne]) {
        const res = await handle(
          new Request(`${API}/auth/authorize?app=${target.id}&return_to=%2Fx`, { headers: { Authorization: `Bearer ${token}` } }),
        );
        expect(res.status).toBe(302);
        expect(new URL(res.headers.get("location")!).pathname).toBe("/__easier/callback");
      }
    }
    // A bearer token alone, not a remembered consent: nothing was recorded for them.
    expect(await store.sessions.hasSignInConsent(viewer.id, app.id)).toBe(false);
    // A bad token is no credential at all (the sign-in page), and a cookie in the same request is not consulted.
    const bad = await handle(
      new Request(`${API}/auth/authorize?app=${app.id}`, { headers: { Authorization: "Bearer nope" } }),
    );
    expect(bad.status).toBe(200);
    expect(bad.headers.get("location")).toBeNull();
  });

  test("the same browser session, by cookie, is asked: the cookie is what any site can make a browser send", async () => {
    const owner = await store.users.upsert("boss@acme.com");
    const { app } = await store.apps.createOrGet(owner, "team-board");
    await store.db.run("UPDATE apps SET visibility = 'org', org_domain = ? WHERE id = ?", owner.org_domain, app.id);
    const colleague = await store.users.upsert("peer@acme.com");
    const cookie = await browserOf(colleague);
    expect((await authorize(cookie, app)).status).toBe(200);
  });

  test("sign out everywhere between the checks and the write: the consent POST records nothing and issues no code", async () => {
    const { app } = await publicApp();
    const visitor = await store.users.upsert("victim@acme.com");
    const cookie = await browserOf(visitor);
    const page = await (await authorize(cookie, app)).text();

    // The POST has validated the session and the token; now the user signs out everywhere, then the POST goes on.
    const accessOf = store.apps.accessOf.bind(store.apps);
    let signedOut = false;
    store.apps.accessOf = async (...args) => {
      const access = await accessOf(...args);
      if (!signedOut) {
        signedOut = true;
        await store.sessions.signOutEverywhere(visitor.id);
      }
      return access;
    };
    const res = await agree(cookie, page);
    store.apps.accessOf = accessOf;

    expect(signedOut).toBe(true);
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
    expect(await codes()).toBe(0);
    expect(await store.sessions.hasSignInConsent(visitor.id, app.id)).toBe(false);
    // A fresh session is asked again, and gets no code silently.
    const fresh = await browserOf((await store.users.getByEmail("victim@acme.com"))!);
    expect((await authorize(fresh, app)).status).toBe(200);
    expect(await codes()).toBe(0);
  });

  test("a private app is still asked for access, not for consent; its consent POST can't be used to get in", async () => {
    const owner = await store.users.upsert("boss@acme.com");
    const { app } = await store.apps.createOrGet(owner, "private-app");
    const visitor = await store.users.upsert("peer@acme.com");
    const cookie = await browserOf(visitor);
    expect((await authorize(cookie, app)).status).toBe(403);
    // A token made for the page of a public app can't be replayed here: it names the app, but the role is checked.
    const token = (await (await authorize(cookie, (await publicApp()).app)).text()).match(/name="consent_token" value="([^"]*)"/)![1]!;
    const res = await agree(cookie, "", { app: app.id, token });
    expect(res.status).toBe(403);
    expect(await codes()).toBe(0);
  });

  test("an app made private after the consent page was drawn is not opened by its Continue", async () => {
    const { app } = await publicApp();
    const visitor = await store.users.upsert("victim@acme.com");
    const cookie = await browserOf(visitor);
    const page = await (await authorize(cookie, app)).text();
    await store.db.run("UPDATE apps SET visibility = 'restricted' WHERE id = ?", app.id);
    const res = await agree(cookie, page);
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
    expect(await codes()).toBe(0);
    expect(await store.sessions.hasSignInConsent(visitor.id, app.id)).toBe(false);
  });
});

describe("return_to", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["/", "/"],
    ["/board", "/board"],
    ["/a/b/c?x=1&y=%2F#frag", "/a/b/c?x=1&y=%2F#frag"],
    ["/x/..y/.z/a.b", "/x/..y/.z/a.b"],
    ["/search?q=a%20b", "/search?q=a%20b"],
    // Ordinary deep links: escapes in the path and the query, an encoded backslash in the query, a stray `%`.
    ["/search?q=50%25+off", "/search?q=50%25+off"],
    ["/p/caf%E9", "/p/caf%E9"],
    ["/p/caf%C3%A9", "/p/caf%C3%A9"],
    ["/files?path=C%3A%5CUsers", "/files?path=C%3A%5CUsers"],
    ["/ok?next=%5C", "/ok?next=%5C"],
    ["/ok?next=%255C#a%5Cb", "/ok?next=%255C#a%5Cb"],
    ["/a%20b/c%2Bd", "/a%20b/c%2Bd"],
    ["/100%", "/100%"],
    // Not a path of the app.
    ["", "/"],
    ["board", "/"],
    ["https://evil.example/", "/"],
    ["//evil.example", "/"],
    ["/\\evil.example", "/"],
    // A backslash, raw or encoded (once or twice), anywhere.
    ["/x\\y", "/"],
    ["/%5Cevil.example", "/"],
    ["/%5cevil.example", "/"],
    ["/%255Cevil.example", "/"],
    ["/x/../%5Cevil.example", "/"],
    ["/%5Cevil", "/"],
    ["/%255Cevil", "/"],
    ["/%25255Cevil", "/"],
    ["/ok%5Cpath?x=1", "/"],
    ["/ok?x=a\\b", "/"],
    // Control characters.
    ["/x\ny", "/"],
    ["/x\ty", "/"],
    ["/x\u0000", "/"],
    ["/x\u007f", "/"],
    ["/x%0d%0aSet-Cookie:a=b", "/"],
    ["/x%00", "/"],
    ["/%09/evil", "/"],
    ["/%2509/evil", "/"],
    // `//` once decoded.
    ["/%2Fevil.example", "/"],
    ["/%252Fevil.example", "/"],
    ["/%2F%2Fevil", "/"],
    ["/%252F%252Fevil", "/"],
    // Dot segments, raw or encoded.
    ["/..", "/"],
    ["/.", "/"],
    ["/a/./b", "/"],
    ["/a/../b", "/"],
    ["/a/%2e%2e/b", "/"],
    ["/a/%2E/b", "/"],
    ["/a/..%2Fb", "/"],
    ["/a/%252e%252e/b", "/"],
    // Too long.
    ["/x".padEnd(3000, "a"), "/"],
  ];
  test.each(cases)("%j becomes %j", (raw, expected) => {
    expect(cleanReturnTo(raw)).toBe(expected);
  });

  test("anything but a string is the root", () => {
    for (const raw of [null, undefined, 1, {}, ["/x"]]) expect(cleanReturnTo(raw)).toBe("/");
  });

  test("GET /auth/authorize passes on a cleaned path, for the owner's silent code and for the login page", async () => {
    const { owner, app } = await publicApp();
    const cookie = await browserOf(owner);
    for (const bad of ["/x/../%5Cevil.example", "//evil.example", "/x\\y", "https://evil.example"]) {
      const res = await authorize(cookie, app, bad);
      expect(res.status).toBe(302);
      expect(new URL(res.headers.get("location")!).searchParams.get("return_to")).toBe("/");

      // Signed out: the login page's forms carry the cleaned path.
      const login = await (await authorize("", app, bad)).text();
      expect(consentField(login, "return_to")).toBe("/");
    }
    const fine = await authorize(cookie, app, "/ok/path?q=1");
    expect(new URL(fine.headers.get("location")!).searchParams.get("return_to")).toBe("/ok/path?q=1");
  });

  test("POST /auth/authorize (dev sign-in) cleans it too", async () => {
    const { app } = await publicApp();
    const form = new FormData();
    form.set("email", "victim@acme.com");
    form.set("app", app.id);
    form.set("return_to", "/x/../%5Cevil.example");
    const res = await handle(new Request(`${API}/auth/authorize`, { method: "POST", body: form, headers: { Origin: API } }));
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!).searchParams.get("return_to")).toBe("/");
  });
});
