import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGithubApp, parseGithubAppConfig, type GithubAppConfig } from "../github-app.ts";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore, type AppRecord, type UserRecord } from "../store/index.ts";
import { FAKE_GITHUB_WEB, FAKE_WEBHOOK_SECRET, FakeGithub } from "../testing/fake-github.ts";

const BASE = "http://localhost:4000";
const WEB = "http://localhost:3000";
const INSTALLATION = 501;
const OTHER_INSTALLATION = 502;
const sha = (c: string) => c.repeat(40);
const html = (text: string) => ({ "index.html": new TextEncoder().encode(`<h1>${text}</h1>`) });

let dir: string;
let store: ControlPlaneStore;
let handle: (req: Request) => Promise<Response>;
let gh: FakeGithub;
let config: GithubAppConfig;
let alice: UserRecord;
let mallory: UserRecord;
let aliceCookie: string;
let malloryCookie: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-github-test-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  const sse = new IapSseHub(store.db);
  gh = new FakeGithub();
  config = gh.withFake(parseGithubAppConfig(gh.secretJson())!);
  handle = createControlPlaneHandler(store, sse, { iapPort: 8080, webOrigin: WEB, githubApp: config });
  alice = await store.users.upsert("alice@acme.com");
  mallory = await store.users.upsert("mallory@evil.test");
  await store.quotas.setPlan(alice.id, "internal", "ops@easier.test", "test");
  aliceCookie = `easier_cp_sess=${(await store.sessions.createToken(alice.id, "session")).token}`;
  malloryCookie = `easier_cp_sess=${(await store.sessions.createToken(mallory.id, "session")).token}`;

  gh.addUser("alice-gh", 11);
  gh.addUser("mallory-gh", 66);
  gh.addRepo({ id: 1001, installationId: INSTALLATION, fullName: "acme/site", private: true, defaultBranch: "main" }, html("main"));
  gh.addRepo({ id: 1002, installationId: INSTALLATION, fullName: "acme/secret", private: true, defaultBranch: "main" });
  gh.addRepo({ id: 2001, installationId: OTHER_INSTALLATION, fullName: "mallory/site", private: false, defaultBranch: "main" });
  gh.grant("alice-gh", 1001);
  gh.grant("mallory-gh", 2001);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const cookiePair = (setCookie: string) => setCookie.split(";")[0]!;
const flowCookieOf = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith("easier_oauth_"));

function connect(cookie: string, origin: string | null = WEB): Promise<Response> {
  const headers: Record<string, string> = { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" };
  if (origin) headers["Origin"] = origin;
  return handle(new Request(`${BASE}/github/connect`, { method: "POST", headers, body: "" }));
}

/** Connects `cookie`'s user as GitHub user `login`, the whole way through; returns the callback's answer. */
async function connectAs(cookie: string, login: string): Promise<Response> {
  const started = await connect(cookie);
  expect(started.status).toBe(303);
  const flow = cookiePair(flowCookieOf(started)!);
  const callback = gh.consent(started.headers.get("location")!, login);
  return handle(new Request(callback, { headers: { Cookie: `${cookie}; ${flow}` } }));
}

const api = (path: string, cookie: string, init: RequestInit = {}) =>
  handle(
    new Request(`${BASE}${path}`, {
      ...init,
      headers: { Cookie: cookie, Origin: WEB, "Content-Type": "application/json", ...(init.headers as Record<string, string>) },
    }),
  );

const githubState = async (cookie: string) =>
  (await (await api("/v1/github", cookie)).json()) as {
    enabled: boolean;
    connection: { login: string } | null;
    repositories: Array<{ id: number; full_name: string }>;
  };

function webhook(event: string, payload: unknown, secret = FAKE_WEBHOOK_SECRET): Request {
  const body = JSON.stringify(payload);
  return new Request(`${BASE}/v1/git/github-webhook`, {
    method: "POST",
    headers: {
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
      "Content-Type": "application/json",
    },
    body,
  });
}

const pushPayload = (ref: string, after: string, repo = { id: 1001, full_name: "acme/site", private: true }) => ({
  ref,
  after,
  installation: { id: INSTALLATION },
  repository: repo,
});

let clock = Date.parse("2026-12-01T00:00:00Z");
const prPayload = (action: string, number: number, head: string, headRepoId = 1001) => ({
  action,
  number,
  installation: { id: INSTALLATION },
  repository: { id: 1001, full_name: "acme/site", private: true },
  pull_request: { updated_at: new Date((clock += 1000)).toISOString(), head: { sha: head, repo: { id: headRepoId } } },
});

/** Waits for background work (the webhook answers before it deploys). */
async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const releaseCount = async (app: AppRecord) => (await store.releases.list(app.id)).length;
const auditTypes = async (app: AppRecord) => (await store.audit.listAppLogs(app.id)).map((e) => e.event_type);

describe("EASIER_GITHUB_APP", () => {
  test("unset is off; malformed refuses to start; GitHub's PKCS#1 key is converted to PKCS#8", () => {
    expect(parseGithubAppConfig(undefined)).toBeNull();
    expect(parseGithubAppConfig("  ")).toBeNull();
    expect(() => parseGithubAppConfig("{")).toThrow("must be JSON");
    const good = JSON.parse(gh.secretJson()) as Record<string, unknown>;
    expect(() => parseGithubAppConfig(JSON.stringify({ ...good, app_id: "x" }))).toThrow("app_id");
    expect(() => parseGithubAppConfig(JSON.stringify({ ...good, webhook_secret: "short" }))).toThrow("webhook_secret");
    expect(() => parseGithubAppConfig(JSON.stringify({ ...good, private_key: "nope" }))).toThrow("private_key");
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" });
    expect(() => parseGithubAppConfig(JSON.stringify({ ...good, private_key: ec }))).toThrow("RSA");
    // A key pasted with literal \n (a one-line secret) works too.
    const oneLine = JSON.stringify({ ...good, private_key: gh.privateKeyPem.replace(/\n/g, "\\n") });
    expect(parseGithubAppConfig(oneLine)!.privateKey).toStartWith("-----BEGIN PRIVATE KEY-----");
  });
});

describe("installation tokens", () => {
  test("minted with an RS256 App JWT, scoped to one repository, and cached until they expire", async () => {
    const app = createGithubApp(config);
    const repo = { installationId: INSTALLATION, repoId: 1001, fullName: "acme/site" };
    const before = gh.tokenMints.length;
    await app.zipball(repo, "main", 1_000_000);
    await app.zipball(repo, "main", 1_000_000);
    expect(gh.tokenMints.slice(before)).toEqual([{ installationId: INSTALLATION, repositoryIds: [1001] }]);
    // A token for one repository doesn't reach another of the same installation (the fake refuses it, as GitHub does).
    await app.userPermission({ installationId: INSTALLATION, repoId: 1002, fullName: "acme/secret" }, "alice-gh");
    expect(gh.tokenMints.slice(before)).toHaveLength(2);
  });

  test("an archive over the limit is refused while streaming", async () => {
    const app = createGithubApp(config);
    await expect(app.zipball({ installationId: INSTALLATION, repoId: 1001, fullName: "acme/site" }, "main", 10)).rejects.toThrow(
      "exceeds",
    );
  });

  test("an App JWT signed with another key is refused by GitHub", async () => {
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
    const forged = createGithubApp({ ...config, privateKey: parseGithubAppConfig(JSON.stringify({ ...JSON.parse(gh.secretJson()), private_key: other }))!.privateKey });
    await expect(forged.zipball({ installationId: INSTALLATION, repoId: 1001, fullName: "acme/site" }, "main", 1e6)).rejects.toThrow();
  });
});

describe("connecting GitHub", () => {
  test("off without EASIER_GITHUB_APP", async () => {
    const off = createControlPlaneHandler(store, new IapSseHub(store.db), { iapPort: 8080, webOrigin: WEB });
    const res = await off(new Request(`${BASE}/v1/github`, { headers: { Cookie: aliceCookie } }));
    expect(await res.json()).toEqual({ enabled: false, connection: null, repositories: [] });
    const hook = await off(webhook("push", pushPayload("refs/heads/main", sha("1"))));
    expect(hook.status).toBe(503);
  });

  test("the connect form needs our Origin and a browser session", async () => {
    expect((await connect(aliceCookie, "https://evil.test")).status).toBe(403);
    expect((await connect(aliceCookie, null)).status).toBe(403);
    const signedOut = await connect("easier_cp_sess=nope");
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("location")).toBe(`${WEB}/settings?github=signin`);
  });

  test("records exactly the repositories GitHub says the person can reach", async () => {
    const started = await connect(aliceCookie);
    const location = new URL(started.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(`${FAKE_GITHUB_WEB}/login/oauth/authorize`);
    expect(location.searchParams.get("redirect_uri")).toBe(`${BASE}/github/callback`);
    expect(location.searchParams.get("state")!.length).toBeGreaterThanOrEqual(32);
    expect(flowCookieOf(started)).toStartWith(`easier_oauth_${location.searchParams.get("state")!.slice(0, 16)}=`);

    const done = await connectAs(aliceCookie, "alice-gh");
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe(`${WEB}/settings?github=connected`);
    expect(flowCookieOf(done)).toContain("Max-Age=0");
    const state = await githubState(aliceCookie);
    expect(state.connection?.login).toBe("alice-gh");
    // acme/secret is in the same installation, but alice can't access it on GitHub: not hers to link.
    expect(state.repositories.map((r) => r.full_name)).toEqual(["acme/site"]);
  });

  test("a callback is refused without the flow's cookie, from another user's session, or replayed", async () => {
    // Mallory's own authorization (her GitHub account, her state) completed in alice's browser: no flow cookie there.
    const started = await connect(malloryCookie);
    const callback = gh.consent(started.headers.get("location")!, "mallory-gh");
    const csrf = await handle(new Request(callback, { headers: { Cookie: aliceCookie } }));
    expect(csrf.headers.get("location")).toBe(`${WEB}/settings?github=expired`);
    expect((await githubState(aliceCookie)).connection?.login).toBe("alice-gh");

    // Even with the flow cookie, the callback must come from the session that started it.
    const flow = cookiePair(flowCookieOf(started)!);
    const otherSession = await handle(new Request(callback, { headers: { Cookie: `${aliceCookie}; ${flow}` } }));
    expect(otherSession.headers.get("location")).toBe(`${WEB}/settings?github=signin`);
    expect((await githubState(aliceCookie)).repositories.map((r) => r.full_name)).toEqual(["acme/site"]);
    expect((await githubState(malloryCookie)).connection).toBeNull();
    // The flow was spent by that attempt: its rightful owner starts again.
    const replay = await handle(new Request(callback, { headers: { Cookie: `${malloryCookie}; ${flow}` } }));
    expect(replay.headers.get("location")).toBe(`${WEB}/settings?github=expired`);
  });

  test("the setup URL's installation_id is never trusted: it only restarts the person's own authorization", async () => {
    const setup = await handle(
      new Request(`${BASE}/github/setup?installation_id=${INSTALLATION}&setup_action=install`, {
        headers: { Cookie: malloryCookie },
      }),
    );
    expect(setup.status).toBe(303);
    const flow = cookiePair(flowCookieOf(setup)!);
    const done = await handle(
      new Request(gh.consent(setup.headers.get("location")!, "mallory-gh"), { headers: { Cookie: `${malloryCookie}; ${flow}` } }),
    );
    expect(done.headers.get("location")).toBe(`${WEB}/settings?github=connected`);
    // Only what mallory-gh can reach: nothing of acme's installation.
    expect((await githubState(malloryCookie)).repositories.map((r) => r.full_name)).toEqual(["mallory/site"]);
  });
});

describe("linking an app and deploying from GitHub", () => {
  let app: AppRecord;

  beforeAll(async () => {
    app = (await store.apps.createOrGet(alice, "site")).app;
  });

  test("only a repository the person may link; a preview app can't be linked", async () => {
    const res = await api(`/v1/apps/${app.id}/github`, aliceCookie, { method: "PUT", body: JSON.stringify({ repository_id: 1002 }) });
    expect(res.status).toBe(404);
    // Mallory's own app, alice's repository id: refused (mallory never had access).
    const mine = (await store.apps.createOrGet(mallory, "mine")).app;
    const stolen = await api(`/v1/apps/${mine.id}/github`, malloryCookie, { method: "PUT", body: JSON.stringify({ repository_id: 1001 }) });
    expect(stolen.status).toBe(404);
  });

  test("linking deploys the branch's head; a push to the branch deploys its commit", async () => {
    const res = await api(`/v1/apps/${app.id}/github`, aliceCookie, { method: "PUT", body: JSON.stringify({ repository_id: 1001 }) });
    expect(res.status).toBe(202);
    expect(((await res.json()) as { link: { full_name: string; branch: string } }).link).toMatchObject({
      full_name: "acme/site",
      branch: "main",
    });
    await until(async () => (await releaseCount(app)) === 1, "the first deploy");
    expect(gh.zipRequests.at(-1)).toEqual({ repo: "acme/site", ref: "main" });

    gh.repos.get(1001)!.refs.set(sha("b"), html("pushed"));
    const pushed = await handle(webhook("push", pushPayload("refs/heads/main", sha("b"))));
    expect(pushed.status).toBe(202);
    expect(await pushed.json()).toEqual({ ok: true, event: "push", queued: 1 });
    await until(async () => (await releaseCount(app)) === 2, "the push deploy");
    expect(gh.zipRequests.at(-1)).toEqual({ repo: "acme/site", ref: sha("b") });
  });

  test("other branches, unlinked repositories, unsigned and wrongly signed deliveries deploy nothing", async () => {
    const other = await handle(webhook("push", pushPayload("refs/heads/feature", sha("c"))));
    expect(await other.json()).toEqual({ ok: true, event: "push", matched: 0 });
    const unlinked = await handle(webhook("push", pushPayload("refs/heads/main", sha("c"), { id: 2001, full_name: "mallory/site", private: false })));
    expect(await unlinked.json()).toEqual({ ok: true, event: "push", matched: 0 });
    expect((await handle(webhook("push", pushPayload("refs/heads/main", sha("c")), "wrong-secret-0123456789"))).status).toBe(401);
    const body = JSON.stringify(pushPayload("refs/heads/main", sha("c")));
    const unsigned = await handle(new Request(`${BASE}/v1/git/github-webhook`, { method: "POST", headers: { "x-github-event": "push" }, body }));
    expect(unsigned.status).toBe(401);
  });

  test("a private repository stops deploying once the person who linked it lost access on GitHub", async () => {
    const before = await releaseCount(app);
    gh.permissions.set("1001:alice-gh", "none");
    gh.repos.get(1001)!.refs.set(sha("d"), html("after leaving"));
    await handle(webhook("push", pushPayload("refs/heads/main", sha("d"))));
    await until(async () => (await auditTypes(app)).includes("github.access_lost"), "the refusal");
    expect(await releaseCount(app)).toBe(before);
    expect(gh.zipRequests.some((z) => z.ref === sha("d"))).toBe(false);
    gh.permissions.set("1001:alice-gh", "write");
  });

  test("pull requests get a preview and one comment with its link, updated on each push and on close", async () => {
    gh.repos.get(1001)!.refs.set(sha("e"), html("pr v1"));
    const opened = await handle(webhook("pull_request", prPayload("opened", 7, sha("e"))));
    expect(await opened.json()).toEqual({ ok: true, event: "pull_request", queued: 1 });
    const comments = () => [...gh.comments.values()].filter((c) => c.repo === "acme/site" && c.issue === 7);
    await until(async () => comments().length === 1, "the preview comment");
    const preview = (await store.apps.getBySlug("pr-7-site"))!;
    expect(preview.state).toBe("active");
    expect(comments()[0]!.body).toContain(`<!-- easier-preview:${app.id} -->`);
    expect(comments()[0]!.body).toContain("http://pr-7-site.localhost:8080");
    expect(comments()[0]!.body).toContain(sha("e").slice(0, 7));

    gh.repos.get(1001)!.refs.set(sha("f"), html("pr v2"));
    await handle(webhook("pull_request", prPayload("synchronize", 7, sha("f"))));
    await until(async () => comments()[0]!.body.includes(sha("f").slice(0, 7)), "the updated comment");
    expect(comments()).toHaveLength(1);

    const closed = await handle(webhook("pull_request", prPayload("closed", 7, sha("f"))));
    expect(await closed.json()).toEqual({ ok: true, event: "pull_request", deleted: ["pr-7-site"] });
    expect((await store.apps.getById(preview.id))!.state).toBe("deleted");
    await until(async () => comments()[0]!.body.includes("was deleted"), "the closed comment");
    expect(comments()).toHaveLength(1);
  });

  test("the preview comment found by its marker when its id wasn't recorded; a person's quote of the marker isn't", async () => {
    gh.repos.get(1001)!.refs.set(sha("1"), html("pr 8"));
    const marker = `<!-- easier-preview:${app.id} -->`;
    gh.comments.set(1, { id: 1, repo: "acme/site", issue: 8, body: `${marker} quoted by a person`, login: "someone" });
    gh.comments.set(2, { id: 2, repo: "acme/site", issue: 8, body: `${marker}\nold`, login: "easier-test[bot]" });
    await handle(webhook("pull_request", prPayload("opened", 8, sha("1"))));
    await until(async () => gh.comments.get(2)!.body.includes("pr-8-site"), "the adopted comment");
    expect(gh.comments.get(1)!.body).toBe(`${marker} quoted by a person`);
    expect([...gh.comments.values()].filter((c) => c.issue === 8)).toHaveLength(2);
  });

  test("a pull request from a fork gets no preview", async () => {
    const res = await handle(webhook("pull_request", prPayload("opened", 9, sha("2"), 999_999)));
    expect(await res.json()).toEqual({ ok: true, event: "pull_request", ignored: "fork" });
    expect(await store.apps.getBySlug("pr-9-site")).toBeNull();
  });
});

describe("GitHub taking access away", () => {
  let app: AppRecord;

  beforeEach(async () => {
    // A fresh connection and link for each case.
    await connectAs(aliceCookie, "alice-gh");
    app = (await store.apps.createOrGet(alice, `away-${Math.random().toString(36).slice(2, 8)}`)).app;
    await store.github.setLink(
      { appId: app.id, installationId: INSTALLATION, repoId: 1001, fullName: "acme/site", branch: "main", linkedBy: alice.id },
      alice.email,
    );
  });

  test("a repository removed from the installation unlinks its apps and forgets the access", async () => {
    const res = await handle(
      webhook("installation_repositories", {
        action: "removed",
        installation: { id: INSTALLATION },
        repositories_removed: [{ id: 1001 }],
      }),
    );
    expect(((await res.json()) as { unlinked: number }).unlinked).toBeGreaterThanOrEqual(1);
    expect(await store.github.link(app.id)).toBeNull();
    expect(await auditTypes(app)).toContain("github.unlinked");
    expect(await store.github.repository(alice.id, 1001)).toBeNull();
  });

  test("uninstalling the App unlinks every app of the installation", async () => {
    await handle(webhook("installation", { action: "deleted", installation: { id: INSTALLATION } }));
    expect(await store.github.link(app.id)).toBeNull();
  });

  test("revoking the authorization on GitHub disconnects; links stay but private sources stop deploying", async () => {
    await handle(webhook("github_app_authorization", { action: "revoked", sender: { id: 11 } }));
    expect((await githubState(aliceCookie)).connection).toBeNull();
    expect(await store.github.link(app.id)).not.toBeNull();
    gh.repos.get(1001)!.refs.set(sha("9"), html("after revoke"));
    await handle(webhook("push", pushPayload("refs/heads/main", sha("9"))));
    await until(async () => (await auditTypes(app)).includes("github.access_lost"), "the refusal");
    expect(gh.zipRequests.some((z) => z.ref === sha("9"))).toBe(false);
  });

  test("disconnecting from the dashboard, and unlinking an app", async () => {
    expect((await api(`/v1/apps/${app.id}/github`, aliceCookie, { method: "DELETE" })).status).toBe(200);
    expect(await store.github.link(app.id)).toBeNull();
    expect((await api("/v1/github", aliceCookie, { method: "DELETE" })).status).toBe(200);
    expect((await githubState(aliceCookie)).connection).toBeNull();
  });
});
