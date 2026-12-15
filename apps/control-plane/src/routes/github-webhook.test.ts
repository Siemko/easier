import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseGithubAppConfig } from "../github-app.ts";
import { createControlPlaneHandler } from "../server.ts";
import { FAKE_WEBHOOK_SECRET, FakeGithub } from "../testing/fake-github.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore, type UserRecord } from "../store/index.ts";
import type { PrAction, PrKey } from "../store/pr-previews.ts";
import type { AppRecord } from "../store/records.ts";
import { deployPrPreview, recordPrEvent, type PreviewDeps } from "./github-webhook.ts";

const REPO_ID = 4242;
const INSTALLATION_ID = 77;
const HEAD_SHA = "a".repeat(40);
let dir: string;
let store: ControlPlaneStore;
let handle: (req: Request) => Promise<Response>;
let deps: PreviewDeps;
let alice: UserRecord;
let parent: AppRecord;

/** GitHub's `pull_request.updated_at` of the next event (later events, later times). */
let clock = Date.parse("2026-06-01T00:00:00Z");
const tick = () => (clock += 1000);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-gh-webhook-test-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  const sse = new IapSseHub(store.db);
  // Deletes publish their route.delete in their transaction (the outbox), never after the commit.
  const broadcast = sse.broadcast.bind(sse);
  sse.broadcast = ((event: { type: string }, envId: string) => {
    if (event.type === "route.delete") throw new Error("route.delete must commit with the delete, not be broadcast");
    return broadcast(event as never, envId);
  }) as typeof sse.broadcast;
  const github = new FakeGithub();
  handle = createControlPlaneHandler(store, sse, {
    iapPort: 8080,
    webOrigin: "http://localhost:3000",
    githubApp: github.withFake(parseGithubAppConfig(github.secretJson())!),
  });
  deps = { store, sse };
  alice = await store.users.upsert("alice@acme.com");
  // More open PR previews than the free plan allows (quotas are tested in quotas.cases.ts).
  await store.quotas.setPlan(alice.id, "internal", "ops@easier.test", "test");
  parent = (await store.apps.createOrGet(alice, "tool")).app;
  await store.github.setLink(
    { appId: parent.id, installationId: INSTALLATION_ID, repoId: REPO_ID, fullName: "acme/tool", branch: "main", linkedBy: alice.id },
    alice.email,
  );
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function webhook(event: string, payload: unknown, secret = FAKE_WEBHOOK_SECRET): Request {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  return new Request("http://localhost:4000/v1/git/github-webhook", {
    method: "POST",
    headers: { "x-github-event": event, "x-hub-signature-256": `sha256=${signature}`, "Content-Type": "application/json" },
    body,
  });
}

const prPayload = (action: string, number: number, opts: { repoId?: number; at?: number } = {}) => ({
  action,
  number,
  installation: { id: INSTALLATION_ID },
  repository: { id: opts.repoId ?? REPO_ID, full_name: "acme/tool", private: true },
  pull_request: {
    updated_at: new Date(opts.at ?? tick()).toISOString(),
    head: { ref: "feature", sha: HEAD_SHA, repo: { id: opts.repoId ?? REPO_ID } },
  },
});

const key = (prNumber: number, repo = `github:${REPO_ID}`): PrKey => ({ parentAppId: parent.id, repo, prNumber });

async function closeViaWebhook(number: number, opts: { repoId?: number; at?: number } = {}): Promise<string[]> {
  const res = await handle(webhook("pull_request", prPayload("closed", number, opts)));
  expect(res.status).toBe(200);
  // A repository no app is linked to matches nothing (`{matched: 0}`): nothing deleted.
  return ((await res.json()) as { deleted?: string[] }).deleted ?? [];
}

/** Records a PR event as the webhook does on receipt; returns the generation its queued work carries. */
async function record(prNumber: number, action: PrAction, at = tick()): Promise<number> {
  const recorded = await recordPrEvent(deps, parent, key(prNumber), { action, at });
  expect(recorded?.applied).toBe(true);
  return recorded!.generation;
}

/** The queued work of an update recorded at `generation`, with a publish that only records what it was given. */
async function runJob(prNumber: number, generation: number) {
  const published: string[] = [];
  const result = await deployPrPreview(deps, parent, key(prNumber), generation, async (app, _owner, isCurrent) => {
    if (await isCurrent()) published.push(app.id);
  });
  return { result, published };
}

/** A PR update received and its work run straight away. */
const update = async (prNumber: number, action: PrAction = "synchronize") =>
  runJob(prNumber, await record(prNumber, action));

/** The app ids of the route.delete events in the IAPs' outbox, in commit order. */
const routeDeletes = async (): Promise<string[]> =>
  (await store.db.all<{ event_json: string }>("SELECT event_json FROM iap_events ORDER BY seq"))
    .map((r) => JSON.parse(r.event_json) as { type: string; app_id?: string })
    .filter((e) => e.type === "route.delete")
    .map((e) => e.app_id!);

const state = async (appId: string) => (await store.apps.getById(appId))!.state;
const previewOf = async (prNumber: number) => (await store.apps.getBySlug(`pr-${prNumber}-tool`))!;

describe("PR previews are associated with their parent, repository and PR", () => {
  test("a same-owner app that merely has the preview's slug is never deleted or deployed into", async () => {
    const { app: lookalike } = await store.apps.createOrGet(alice, "pr-7-tool");
    expect(await closeViaWebhook(7)).toEqual([]);
    expect(await state(lookalike.id)).toBe("active");

    // A later PR #7 update doesn't adopt it either.
    expect(await update(7, "reopened")).toEqual({ result: "slug_taken", published: [] });
    expect(await state(lookalike.id)).toBe("active");
  });

  test("close deletes only the preview of this parent, repository and PR", async () => {
    const first = await update(20, "opened");
    expect(first.result).toBe("published");
    const preview = await previewOf(20);
    expect(first.published).toEqual([preview.id]);
    expect((await update(21, "opened")).result).toBe("published");

    // Another repository at the same URL (deleted and recreated) has its own PR #20.
    expect(await closeViaWebhook(20, { repoId: 9999 })).toEqual([]);
    expect(await state(preview.id)).toBe("active");

    expect(await closeViaWebhook(20)).toEqual(["pr-20-tool"]);
    expect(await state(preview.id)).toBe("deleted");
    expect(await routeDeletes()).toContain(preview.id);
    expect(await state((await previewOf(21)).id)).toBe("active");
    const audit = await store.audit.listAppLogs(preview.id);
    expect(audit.find((e) => e.event_type === "app.deleted")).toMatchObject({
      actor_email: "alice@acme.com",
      actor_type: "git",
    });

    // A redelivered close is a no-op.
    expect(await closeViaWebhook(20)).toEqual([]);
  });

  test("an unsigned or wrongly signed close deletes nothing", async () => {
    await update(30, "opened");
    const preview = await previewOf(30);
    const res = await handle(webhook("pull_request", prPayload("closed", 30), "not-the-secret"));
    expect(res.status).toBe(401);
    expect(await state(preview.id)).toBe("active");
  });

  test("PR events without an installation or repository id, and other actions, are ignored", async () => {
    const noId = await handle(
      webhook("pull_request", { action: "closed", number: 31, installation: { id: INSTALLATION_ID }, repository: { full_name: "acme/tool" } }),
    );
    expect(await noId.json()).toEqual({ ok: true, event: "pull_request", ignored: "event" });
    const labeled = await handle(webhook("pull_request", prPayload("labeled", 31)));
    expect(await labeled.json()).toEqual({ ok: true, event: "pull_request", ignored: "event" });
  });
});

describe("PR state changes when the webhook arrives; queued work runs only for the PR's latest event", () => {
  test("close before the queued create: no preview is ever created", async () => {
    const generation = await record(40, "opened");
    expect(await closeViaWebhook(40)).toEqual([]);
    expect(await runJob(40, generation)).toEqual({ result: "closed", published: [] });
    expect(await store.apps.getBySlug("pr-40-tool")).toBeNull();
  });

  test("queued reopen, then close, then the delayed reopen job: no preview", async () => {
    await update(50, "opened");
    const preview = await previewOf(50);
    expect(await closeViaWebhook(50)).toEqual(["pr-50-tool"]);
    const reopenGeneration = await record(50, "reopened"); // its job is queued, not run yet
    expect(await closeViaWebhook(50)).toEqual([]); // the preview is still deleted: nothing to delete
    expect(await runJob(50, reopenGeneration)).toEqual({ result: "closed", published: [] });
    expect(await state(preview.id)).toBe("deleted");
  });

  test("a late webhook never undoes a newer event (GitHub doesn't guarantee delivery order)", async () => {
    await update(60, "opened");
    const preview = await previewOf(60);
    const reopenedAt = tick();
    const closedAt = tick();
    expect(await closeViaWebhook(60, { at: closedAt })).toEqual(["pr-60-tool"]);
    // The reopen happened before the close but is delivered after it.
    const late = await handle(webhook("pull_request", prPayload("reopened", 60, { at: reopenedAt })));
    expect(await late.json()).toEqual({ ok: true, event: "pull_request", queued: 0, ignored_stale: 1 });
    // At the same updated_at, a close beats an open.
    const tie = await handle(webhook("pull_request", prPayload("reopened", 60, { at: closedAt })));
    expect(await tie.json()).toEqual({ ok: true, event: "pull_request", queued: 0, ignored_stale: 1 });
    expect(await store.prPreviews.isClosed(key(60))).toBe(true);
    expect(await state(preview.id)).toBe("deleted");
  });

  test("an older queued update does nothing once a newer one was recorded", async () => {
    const opened = await record(70, "opened");
    const pushed = await record(70, "synchronize");
    expect(await runJob(70, opened)).toEqual({ result: "stale", published: [] });
    const newest = await runJob(70, pushed);
    expect(newest).toEqual({ result: "published", published: [(await previewOf(70)).id] });
  });

  test("close between create and publish: nothing is published and the preview stays deleted", async () => {
    const generation = await record(41, "opened");
    let previewId = "";
    let deleted: string[] = [];
    let currentAtPublish: boolean | undefined;
    const result = await deployPrPreview(deps, parent, key(41), generation, async (app, _owner, isCurrent) => {
      previewId = app.id;
      deleted = await closeViaWebhook(41);
      currentAtPublish = await isCurrent();
    });
    expect(deleted).toEqual(["pr-41-tool"]);
    expect(currentAtPublish).toBe(false);
    expect(result).toBe("retired"); // the publish skipped itself; the closed PR's preview is (re)confirmed gone
    expect(await state(previewId)).toBe("deleted");
  });

  test("close during the publish: the preview is deleted again afterwards", async () => {
    const generation = await record(42, "opened");
    let previewId = "";
    let deleted: string[] = [];
    let currentAtPublish: boolean | undefined;
    const before = (await routeDeletes()).length;
    const result = await deployPrPreview(deps, parent, key(42), generation, async (app, _owner, isCurrent) => {
      previewId = app.id;
      currentAtPublish = await isCurrent();
      // The close lands while the release is being published (which may push the route again).
      deleted = await closeViaWebhook(42);
    });
    expect(currentAtPublish).toBe(true);
    expect(deleted).toEqual(["pr-42-tool"]);
    expect(result).toBe("retired");
    expect(await state(previewId)).toBe("deleted");
    expect((await routeDeletes()).slice(before).filter((id) => id === previewId)).toHaveLength(2);
  });

  test("a failed publish of a PR closed meanwhile still retires the preview, and the error isn't lost otherwise", async () => {
    const generation = await record(43, "opened");
    let previewId = "";
    const result = await deployPrPreview(deps, parent, key(43), generation, async (app) => {
      previewId = app.id;
      await closeViaWebhook(43);
      throw new Error("build failed");
    });
    expect(result).toBe("retired");
    expect(await state(previewId)).toBe("deleted");

    const next = await record(44, "opened");
    await expect(
      deployPrPreview(deps, parent, key(44), next, async () => {
        throw new Error("build failed");
      }),
    ).rejects.toThrow("build failed");
  });

  test("reopening the PR restores the preview its close deleted", async () => {
    const opened = await record(45, "opened");
    await runJob(45, opened);
    const preview = await previewOf(45);
    await closeViaWebhook(45);
    expect(await runJob(45, opened)).toEqual({ result: "closed", published: [] }); // a stale job after the close
    expect(await update(45, "reopened")).toEqual({ result: "published", published: [preview.id] });
    expect(await state(preview.id)).toBe("active");
    expect(await update(45)).toEqual({ result: "published", published: [preview.id] });
  });

  test("a preview the owner deleted while the PR is open isn't recreated by updates", async () => {
    await update(46, "opened");
    const preview = await previewOf(46);
    await store.apps.delete(preview.id, alice);
    expect(await update(46)).toEqual({ result: "deleted", published: [] });
  });

  test("concurrent close and queued create never leave a live preview of a closed PR", async () => {
    for (let pr = 100; pr < 120; pr++) {
      const generation = await record(pr, "opened");
      await Promise.all([runJob(pr, generation), recordPrEvent(deps, parent, key(pr), { action: "closed", at: tick() })]);
      const preview = await store.apps.getBySlug(`pr-${pr}-tool`);
      if (preview) expect(preview.state).toBe("deleted");
      expect(await store.prPreviews.isClosed(key(pr))).toBe(true);
    }
  });
});
