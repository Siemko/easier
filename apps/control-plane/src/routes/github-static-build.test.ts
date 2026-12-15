import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeployFiles } from "../files.ts";
import { parseGithubAppConfig } from "../github-app.ts";
import { LambdaRuntime } from "../lambda-runtime.ts";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore, type AppRecord, type UserRecord } from "../store/index.ts";
import { FakeBuilder } from "../testing/fake-ecs.ts";
import { FAKE_WEBHOOK_SECRET, FakeGithub } from "../testing/fake-github.ts";
import { extractZip } from "../zip.ts";

// A static site with a build script, linked from GitHub, built in CodeBuild and published through the fenced path.

const BASE = "http://localhost:4000";
const WEB = "http://localhost:3000";
const INSTALLATION = 601;
const REPO_ID = 3001;
const enc = new TextEncoder();
const sha = (c: string) => c.repeat(40);

const sourceFiles = (title: string): DeployFiles => ({
  "package.json": enc.encode(JSON.stringify({ name: "site", scripts: { build: "vite build" } })),
  "index.html": enc.encode(`<title>${title}</title><script type="module" src="/src/main.ts"></script>`),
  "src/main.ts": enc.encode(`document.title = ${JSON.stringify(title)};`),
});
const builtFiles = (title: string): DeployFiles => ({
  "index.html": enc.encode(`<title>${title}</title><script type="module" src="/assets/index-1.js"></script>`),
  "assets/index-1.js": enc.encode(`document.title = ${JSON.stringify(title)};`),
});

let dir: string;
let store: ControlPlaneStore;
let handle: (req: Request) => Promise<Response>;
let gh: FakeGithub;
let builder: FakeBuilder;
let runtime: LambdaRuntime;
let alice: UserRecord;
let aliceCookie: string;
let app: AppRecord;

beforeAll(async () => {
  // Builds are rolled out by owner allowlist: everyone here.
  process.env["EASIER_STATIC_BUILD_ALLOWLIST"] = "*";
  dir = mkdtempSync(join(tmpdir(), "easier-github-static-build-test-"));
  store = await ControlPlaneStore.open({
    dbPath: ":memory:",
    storageDir: join(dir, "storage"),
    appDomain: "localhost",
    defaultEnvId: "test-env",
  });
  const sse = new IapSseHub(store.db);
  gh = new FakeGithub();
  builder = new FakeBuilder();
  runtime = new LambdaRuntime(
    store,
    sse,
    builder,
    { envId: "test-env", ecrRepositoryUri: "123456789012.dkr.ecr.eu-west-1.amazonaws.com/easier-test-env/apps" },
    { logRetryDelayMs: 0 },
  );
  handle = createControlPlaneHandler(
    store,
    sse,
    { iapPort: 8080, webOrigin: WEB, githubApp: gh.withFake(parseGithubAppConfig(gh.secretJson())!) },
    runtime,
  );
  alice = await store.users.upsert("alice@acme.com");
  await store.quotas.setPlan(alice.id, "internal", "ops@easier.test", "test");
  aliceCookie = `easier_cp_sess=${(await store.sessions.createToken(alice.id, "session")).token}`;
  gh.addUser("alice-gh", 11);
  gh.addRepo({ id: REPO_ID, installationId: INSTALLATION, fullName: "acme/vite-site", private: true, defaultBranch: "main" }, sourceFiles("main"));
  gh.grant("alice-gh", REPO_ID);
  gh.addRepo({ id: 3002, installationId: INSTALLATION, fullName: "acme/other-site", private: true, defaultBranch: "main" }, sourceFiles("x"));
  gh.grant("alice-gh", 3002);
  // A repository that opts out of being built.
  gh.addRepo({ id: 3003, installationId: INSTALLATION, fullName: "acme/prebuilt", private: true, defaultBranch: "main" }, {
    ...sourceFiles("prebuilt"),
    "easier.toml": enc.encode("build = false\n"),
  });
  gh.grant("alice-gh", 3003);
  app = (await store.apps.createOrGet(alice, "vite-site")).app;

  // Connect alice's GitHub account (the link checks it before every deploy).
  const started = await api("/github/connect", { method: "POST", body: "", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  const flow = started.headers.getSetCookie().find((c) => c.startsWith("easier_oauth_"))!.split(";")[0]!;
  const callback = gh.consent(started.headers.get("location")!, "alice-gh");
  await handle(new Request(callback, { headers: { Cookie: `${aliceCookie}; ${flow}` } }));
});

afterAll(() => {
  delete process.env["EASIER_STATIC_BUILD_ALLOWLIST"];
  rmSync(dir, { recursive: true, force: true });
});

const api = (path: string, init: RequestInit = {}) =>
  handle(
    new Request(`${BASE}${path}`, {
      ...init,
      headers: { Cookie: aliceCookie, Origin: WEB, "Content-Type": "application/json", ...(init.headers as Record<string, string>) },
    }),
  );

function webhook(event: string, payload: unknown): Request {
  const body = JSON.stringify(payload);
  return new Request(`${BASE}/v1/git/github-webhook`, {
    method: "POST",
    headers: {
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${createHmac("sha256", FAKE_WEBHOOK_SECRET).update(body).digest("hex")}`,
      "Content-Type": "application/json",
    },
    body,
  });
}

const push = (after: string) =>
  webhook("push", { ref: "refs/heads/main", after, installation: { id: INSTALLATION }, repository: { id: REPO_ID, full_name: "acme/vite-site", private: true } });

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const reconcile = async () => {
  await runtime.tick();
  await runtime.idle();
};
const fresh = async (a: AppRecord = app) => (await store.apps.getById(a.id))!;
const auditTypes = async (a: AppRecord = app) => (await store.audit.listAppLogs(a.id, 100)).map((e) => e.event_type);
const lastStarted = () => builder.staticStarted.at(-1)!;

describe("a linked repository with a build script", () => {
  test("linking builds the branch's head in CodeBuild and publishes the output as a fenced deploy", async () => {
    // The New app dialog says repositories with a build script are built here.
    expect(((await (await api("/v1/github")).json()) as { static_builds: boolean }).static_builds).toBe(true);
    const res = await api(`/v1/apps/${app.id}/github`, { method: "PUT", body: JSON.stringify({ repository_id: REPO_ID }) });
    expect(res.status).toBe(202);
    await until(() => builder.staticStarted.length === 1, "the build to start");

    // The commit's source went to the builder (never a built dist, never from this process).
    expect(Object.keys(extractZip(builder.uploads.get(lastStarted().sourceS3Key)!)).sort()).toEqual([
      "index.html",
      "package.json",
      "src/main.ts",
    ]);
    const release = (await store.releases.get(app.id, lastStarted().releaseId))!;
    expect(release.actor_type).toBe("git");
    expect(release.created_by).toBe(alice.id);
    expect(await store.releases.fenceHolds(store.db, release)).toBe(true);
    expect((await fresh()).active_release_id).toBe("");
    // The dashboard's status endpoint reports the build like a server build's.
    const status = (await (await api(`/v1/apps/${app.id}/status`)).json()) as { build: { status: string; release_id: string } };
    expect(status.build).toMatchObject({ release_id: release.id, status: "building" });

    builder.finishStatic(release.id, "SUCCEEDED", { files: builtFiles("main") });
    await reconcile();
    expect((await fresh()).active_release_id).toBe(release.id);
    expect((await fresh()).runtime_tier).toBe("static");
    expect(await auditTypes()).toEqual(expect.arrayContaining(["app.build.started", "app.deployed"]));
    const after = (await (await api(`/v1/apps/${app.id}/status`)).json()) as { build: { status: string } };
    expect(after.build.status).toBe("succeeded");
  });

  test("a push builds its commit; a newer push supersedes the older build, which never goes live", async () => {
    gh.commit(REPO_ID, "main", sha("a"), sourceFiles("a"));
    await handle(push(sha("a")));
    await until(() => builder.staticStarted.length === 2, "the push's build");
    const first = lastStarted().releaseId;
    gh.commit(REPO_ID, "main", sha("b"), sourceFiles("b"));
    await handle(push(sha("b")));
    await until(() => builder.staticStarted.length === 3, "the second push's build");
    const second = lastStarted().releaseId;
    expect((await store.builds.get(first))!).toMatchObject({ status: "failed", superseded: 1 });
    expect(builder.stopped).toContain(`easier-test-env-static-builder:${first}`);

    const live = (await fresh()).active_release_id;
    builder.finishStatic(first, "SUCCEEDED", { files: builtFiles("a") });
    builder.finishStatic(second, "SUCCEEDED", { files: builtFiles("b") });
    await reconcile();
    expect((await fresh()).active_release_id).toBe(second);
    expect(second).not.toBe(live);
  });

  test("unlinking while the build runs: its output is never published", async () => {
    gh.commit(REPO_ID, "main", sha("c"), sourceFiles("c"));
    await handle(push(sha("c")));
    await until(() => builder.staticStarted.length === 4, "the build");
    const releaseId = lastStarted().releaseId;
    const live = (await fresh()).active_release_id;

    expect((await api(`/v1/apps/${app.id}/github`, { method: "DELETE" })).status).toBe(200);
    builder.finishStatic(releaseId, "SUCCEEDED", { files: builtFiles("c") });
    await reconcile();

    expect((await fresh()).active_release_id).toBe(live);
    const build = (await store.builds.get(releaseId))!;
    expect(build.status).toBe("failed");
    expect(build.error).toContain("Not activated");
  });

  test("a build that fails shows its log in the app's build status and leaves the live release", async () => {
    // Link again (a new link; its first deploy builds the head).
    const res = await api(`/v1/apps/${app.id}/github`, { method: "PUT", body: JSON.stringify({ repository_id: REPO_ID }) });
    expect(res.status).toBe(202);
    await until(() => builder.staticStarted.length === 5, "the build");
    const releaseId = lastStarted().releaseId;
    const live = (await fresh()).active_release_id;
    builder.finishStatic(releaseId, "FAILED", { log: ["> vite build", "Error: Cannot find module 'vite'"] });
    await reconcile();
    const status = (await (await api(`/v1/apps/${app.id}/status`)).json()) as { build: { status: string; log_tail: string } };
    expect(status.build.status).toBe("failed");
    expect(status.build.log_tail).toContain("Cannot find module 'vite'");
    expect((await fresh()).active_release_id).toBe(live);
  });
});

describe("pull request previews of a repository with a build script", () => {
  const prPayload = (action: string, number: number, head: string, at: number) => ({
    action,
    number,
    installation: { id: INSTALLATION },
    repository: { id: REPO_ID, full_name: "acme/vite-site", private: true },
    pull_request: { updated_at: new Date(at).toISOString(), head: { sha: head, repo: { id: REPO_ID } } },
  });
  let clock = Date.parse("2026-12-10T00:00:00Z");

  test("the preview is built and goes live when its build succeeds; a closed PR's build publishes nothing", async () => {
    const before = builder.staticStarted.length;
    gh.repos.get(REPO_ID)!.refs.set(sha("e"), sourceFiles("pr 1"));
    gh.setPull(REPO_ID, 5, sha("e"), true);
    await handle(webhook("pull_request", prPayload("opened", 5, sha("e"), (clock += 1000))));
    await until(() => builder.staticStarted.length === before + 1, "the preview's build");
    const preview = (await store.apps.getBySlug("pr-5-vite-site"))!;
    expect(lastStarted().appId).toBe(preview.id);
    expect(preview.active_release_id).toBe("");

    builder.finishStatic(lastStarted().releaseId, "SUCCEEDED", { files: builtFiles("pr 1") });
    await reconcile();
    expect((await fresh(preview)).active_release_id).toBe(lastStarted().releaseId);

    // A new commit builds; the PR closes meanwhile (the preview is deleted): the output is never published.
    gh.repos.get(REPO_ID)!.refs.set(sha("f"), sourceFiles("pr 2"));
    gh.setPull(REPO_ID, 5, sha("f"), true);
    await handle(webhook("pull_request", prPayload("synchronize", 5, sha("f"), (clock += 1000))));
    await until(() => builder.staticStarted.length === before + 2, "the second build");
    const pending = lastStarted().releaseId;
    gh.setPull(REPO_ID, 5, sha("f"), false);
    await handle(webhook("pull_request", prPayload("closed", 5, sha("f"), (clock += 1000))));
    expect((await fresh(preview)).state).toBe("deleted");
    builder.finishStatic(pending, "SUCCEEDED", { files: builtFiles("pr 2") });
    await reconcile();
    expect((await store.builds.get(pending))!.status).toBe("failed");
    expect((await fresh(preview)).active_release_id).not.toBe(pending);
  });
});

describe("without a static build project", () => {
  test("the repository's deploy is refused in the app's log with the reason", async () => {
    const other = (await store.apps.createOrGet(alice, "no-builds")).app;
    const noBuilds = new FakeBuilder();
    delete noBuilds.startStaticBuild;
    const sse = new IapSseHub(store.db);
    const handler = createControlPlaneHandler(
      store,
      sse,
      { iapPort: 8080, webOrigin: WEB, githubApp: gh.withFake(parseGithubAppConfig(gh.secretJson())!) },
      new LambdaRuntime(store, sse, noBuilds, { envId: "test-env", ecrRepositoryUri: "ecr" }),
    );
    const state = await handler(new Request(`${BASE}/v1/github`, { headers: { Cookie: aliceCookie } }));
    expect(((await state.json()) as { static_builds: boolean }).static_builds).toBe(false);
    const res = await handler(
      new Request(`${BASE}/v1/apps/${other.id}/github`, {
        method: "PUT",
        headers: { Cookie: aliceCookie, Origin: WEB, "Content-Type": "application/json" },
        body: JSON.stringify({ repository_id: 3002 }),
      }),
    );
    expect(res.status).toBe(202);
    await until(async () => (await auditTypes(other)).includes("github.deploy_failed"), "the refusal");
    const failed = (await store.audit.listAppLogs(other.id, 50)).find((e) => e.event_type === "github.deploy_failed")!;
    expect(failed.message).toContain("In-process builds are disabled in production");
    expect(await store.releases.list(other.id)).toHaveLength(0);
    expect(noBuilds.staticStarted).toHaveLength(0);
  });
});

describe("uploads are published as they are unless they ask to be built", () => {
  const filesBody = (extra: Record<string, string> = {}, flags: Record<string, unknown> = {}) =>
    JSON.stringify({
      files: Object.fromEntries(
        Object.entries({ ...Object.fromEntries(Object.entries(sourceFiles("up")).map(([k, v]) => [k, new TextDecoder().decode(v)])), ...extra }),
      ),
      ...flags,
    });
  const manifest = (build: boolean) => ({ "easier.toml": `build = ${build}\n` });
  const before = () => builder.staticStarted.length;

  test("/deploy-static serves a site with a build script as it is, whatever the manifest says, and refuses `build: true`", async () => {
    const upload = (await store.apps.createOrGet(alice, "static-upload")).app;
    const started = before();
    for (const body of [filesBody(), filesBody(manifest(true)), filesBody(manifest(true), { build: false })]) {
      const res = await api(`/v1/apps/${upload.id}/deploy-static`, { method: "POST", body });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { build?: unknown; release: { id: string } };
      expect(json.build).toBeUndefined();
      expect((await fresh(upload)).active_release_id).toBe(json.release.id);
    }
    // An explicit `build: true` is an error here, never silently ignored: nothing is published or built.
    const live = (await fresh(upload)).active_release_id;
    const asked = await api(`/v1/apps/${upload.id}/deploy-static`, { method: "POST", body: filesBody({}, { build: true }) });
    expect(asked.status).toBe(400);
    expect(((await asked.json()) as { error: string }).error).toBe("build_not_supported");
    expect((await fresh(upload)).active_release_id).toBe(live);
    expect(builder.staticStarted).toHaveLength(started);
  });

  test("/deploy without an opt-in is served as it is; `build: true` or `build = true` builds and answers 202", async () => {
    const upload = (await store.apps.createOrGet(alice, "opt-in-upload")).app;
    const started = before();
    const plain = await api(`/v1/apps/${upload.id}/deploy`, { method: "POST", body: filesBody() });
    expect(plain.status).toBe(200);
    expect(((await plain.json()) as { build?: unknown }).build).toBeUndefined();
    const optedOut = await api(`/v1/apps/${upload.id}/deploy`, { method: "POST", body: filesBody(manifest(false)) });
    expect(optedOut.status).toBe(200);
    expect(builder.staticStarted).toHaveLength(started);
    const live = (await fresh(upload)).active_release_id;

    const asked = await api(`/v1/apps/${upload.id}/deploy`, { method: "POST", body: filesBody({}, { build: true }) });
    expect(asked.status).toBe(202);
    expect(((await asked.json()) as { build: { status: string } }).build.status).toBe("building");
    const viaManifest = await api(`/v1/apps/${upload.id}/deploy`, { method: "POST", body: filesBody(manifest(true)) });
    expect(viaManifest.status).toBe(202);
    expect(builder.staticStarted).toHaveLength(started + 2);
    // Not live until built: the previous release keeps serving.
    expect((await fresh(upload)).active_release_id).toBe(live);

    const bad = await api(`/v1/apps/${upload.id}/deploy`, { method: "POST", body: filesBody({}, { build: "yes" }) });
    expect(bad.status).toBe(400);
  });

  test("a linked repository whose easier.toml says `build = false` is published as it is", async () => {
    const other = (await store.apps.createOrGet(alice, "no-build-repo")).app;
    const started = before();
    const res = await api(`/v1/apps/${other.id}/github`, { method: "PUT", body: JSON.stringify({ repository_id: 3003 }) });
    expect(res.status).toBe(202);
    await until(async () => (await fresh(other)).active_release_id !== "", "the repository's files to go live");
    expect(builder.staticStarted).toHaveLength(started);
    expect(await store.builds.get((await fresh(other)).active_release_id)).toBeNull();
  });
});
