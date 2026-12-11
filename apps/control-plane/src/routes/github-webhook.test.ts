import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore, type UserRecord } from "../store/index.ts";
import type { AppRecord } from "../store/records.ts";
import type { PrKey } from "../store/pr-previews.ts";
import { closePrPreview, deployPrPreview, type PreviewDeps } from "./github-webhook.ts";

const SECRET = "webhook-test-secret";
const REPO_URL = "https://github.com/acme/tool";
const REPO_ID = 4242;
let dir: string;
let store: ControlPlaneStore;
let handle: (req: Request) => Promise<Response>;
let deps: PreviewDeps;
const routeDeletes: string[] = [];
let previousSecret: string | undefined;
let alice: UserRecord;
let parent: AppRecord;

beforeAll(async () => {
  previousSecret = process.env["EASIER_GITHUB_WEBHOOK_SECRET"];
  process.env["EASIER_GITHUB_WEBHOOK_SECRET"] = SECRET;
  dir = mkdtempSync(join(tmpdir(), "easier-gh-webhook-test-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  const sse = new IapSseHub(store.db);
  const broadcast = sse.broadcast.bind(sse);
  sse.broadcast = ((event: { type: string; app_id?: string }, envId?: string) => {
    if (event.type === "route.delete" && event.app_id) routeDeletes.push(event.app_id);
    return broadcast(event as never, envId as never);
  }) as typeof sse.broadcast;
  handle = createControlPlaneHandler(store, sse, { iapPort: 8080, webOrigin: "http://localhost:3000" });
  deps = { store, sse };
  alice = await store.users.upsert("alice@acme.com");
  parent = (await store.apps.createOrGet(alice, "tool")).app;
  await store.apps.setGitRepo(parent.id, REPO_URL);
});

afterAll(() => {
  if (previousSecret === undefined) delete process.env["EASIER_GITHUB_WEBHOOK_SECRET"];
  else process.env["EASIER_GITHUB_WEBHOOK_SECRET"] = previousSecret;
  rmSync(dir, { recursive: true, force: true });
});

function webhook(event: string, payload: unknown, secret = SECRET): Request {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  return new Request("http://localhost:4000/v1/git/github-webhook", {
    method: "POST",
    headers: { "x-github-event": event, "x-hub-signature-256": `sha256=${signature}`, "Content-Type": "application/json" },
    body,
  });
}

const closed = (number: number, repoId = REPO_ID) => ({
  action: "closed",
  number,
  repository: { id: repoId, html_url: REPO_URL },
});

const key = (prNumber: number, repo = `github:${REPO_ID}`): PrKey => ({ parentAppId: parent.id, repo, prNumber });

async function closeViaWebhook(number: number, repoId = REPO_ID): Promise<string[]> {
  const res = await handle(webhook("pull_request", closed(number, repoId)));
  expect(res.status).toBe(200);
  return ((await res.json()) as { deleted: string[] }).deleted;
}

/** A PR update's preview, with a publish that only records what it was given. */
async function deploy(prNumber: number, opts: { reopen?: boolean; repo?: string } = {}) {
  const published: string[] = [];
  const result = await deployPrPreview(
    deps,
    parent,
    key(prNumber, opts.repo),
    { reopen: opts.reopen ?? false },
    async (app, _owner, isOpen) => {
      if (await isOpen()) published.push(app.id);
    },
  );
  return { result, published };
}

const state = async (appId: string) => (await store.apps.getById(appId))!.state;

describe("PR previews are associated with their parent, repository and PR", () => {
  test("a same-owner app that merely has the preview's slug is never deleted or deployed into", async () => {
    const { app: lookalike } = await store.apps.createOrGet(alice, "pr-7-tool");
    expect(await closeViaWebhook(7)).toEqual([]);
    expect(await state(lookalike.id)).toBe("active");

    // A later PR #7 update doesn't adopt it either.
    const reopened = await deploy(7, { reopen: true });
    expect(reopened).toEqual({ result: "slug_taken", published: [] });
    expect(await state(lookalike.id)).toBe("active");
  });

  test("close deletes only the preview of this parent, repository and PR", async () => {
    const first = await deploy(20);
    expect(first.result).toBe("published");
    const preview = (await store.apps.getBySlug("pr-20-tool"))!;
    expect(first.published).toEqual([preview.id]);
    const second = await deploy(21);
    expect(second.result).toBe("published");

    // Another repository at the same URL (deleted and recreated) has its own PR #20.
    expect(await closeViaWebhook(20, 9999)).toEqual([]);
    expect(await state(preview.id)).toBe("active");

    expect(await closeViaWebhook(20)).toEqual(["pr-20-tool"]);
    expect(await state(preview.id)).toBe("deleted");
    expect(routeDeletes).toContain(preview.id);
    expect(await state((await store.apps.getBySlug("pr-21-tool"))!.id)).toBe("active");
    const audit = await store.audit.listAppLogs(preview.id);
    expect(audit.find((e) => e.event_type === "app.deleted")).toMatchObject({
      actor_email: "alice@acme.com",
      actor_type: "git",
    });

    // A redelivered close is a no-op.
    expect(await closeViaWebhook(20)).toEqual([]);
  });

  test("an unsigned or wrongly signed close deletes nothing", async () => {
    await deploy(30);
    const preview = (await store.apps.getBySlug("pr-30-tool"))!;
    const res = await handle(webhook("pull_request", closed(30), "not-the-secret"));
    expect(res.status).toBe(401);
    expect(await state(preview.id)).toBe("active");
  });

  test("PR events without a repository id, and other actions, are ignored", async () => {
    const noId = await handle(webhook("pull_request", { action: "closed", number: 31, repository: { html_url: REPO_URL } }));
    expect(await noId.json()).toEqual({ ok: true, event: "pull_request", ignored: "no_repository_id" });
    const labeled = await handle(webhook("pull_request", { ...closed(31), action: "labeled" }));
    expect(await labeled.json()).toEqual({ ok: true, event: "pull_request", ignored: "event" });
  });
});

describe("a closed PR's tombstone wins over queued previews", () => {
  test("close before the queued create: no preview is ever created", async () => {
    expect(await closeViaWebhook(40)).toEqual([]);
    expect(await deploy(40)).toEqual({ result: "closed", published: [] });
    expect(await store.apps.getBySlug("pr-40-tool")).toBeNull();
  });

  test("close between create and publish: nothing is published and the preview stays deleted", async () => {
    let previewId = "";
    let deleted: string[] = [];
    let openAtPublish: boolean | undefined;
    const result = await deployPrPreview(deps, parent, key(41), { reopen: false }, async (app, _owner, isOpen) => {
      previewId = app.id;
      deleted = await closeViaWebhook(41);
      openAtPublish = await isOpen();
    });
    expect(deleted).toEqual(["pr-41-tool"]);
    expect(openAtPublish).toBe(false);
    expect(result).toBe("retired"); // the publish skipped itself; the closed PR's preview is (re)confirmed gone
    expect(await state(previewId)).toBe("deleted");
  });

  test("close during the publish: the preview is deleted again afterwards", async () => {
    let previewId = "";
    let deleted: string[] = [];
    let openAtPublish: boolean | undefined;
    const before = routeDeletes.length;
    const result = await deployPrPreview(deps, parent, key(42), { reopen: false }, async (app, _owner, isOpen) => {
      previewId = app.id;
      openAtPublish = await isOpen();
      // The close lands while the release is being published (which may push the route again).
      deleted = await closeViaWebhook(42);
    });
    expect(openAtPublish).toBe(true);
    expect(deleted).toEqual(["pr-42-tool"]);
    expect(result).toBe("retired");
    expect(await state(previewId)).toBe("deleted");
    expect(routeDeletes.slice(before).filter((id) => id === previewId)).toHaveLength(2);
  });

  test("a failed publish of a PR closed meanwhile still retires the preview, and the error isn't lost otherwise", async () => {
    let previewId = "";
    const result = await deployPrPreview(deps, parent, key(43), { reopen: false }, async (app) => {
      previewId = app.id;
      await closeViaWebhook(43);
      throw new Error("build failed");
    });
    expect(result).toBe("retired");
    expect(await state(previewId)).toBe("deleted");

    await expect(
      deployPrPreview(deps, parent, key(44), { reopen: false }, async () => {
        throw new Error("build failed");
      }),
    ).rejects.toThrow("build failed");
  });

  test("reopening the PR clears the tombstone and restores its preview", async () => {
    await deploy(45);
    const preview = (await store.apps.getBySlug("pr-45-tool"))!;
    await closeViaWebhook(45);
    expect(await deploy(45)).toEqual({ result: "closed", published: [] }); // a stale synchronize
    const reopened = await deploy(45, { reopen: true });
    expect(reopened).toEqual({ result: "published", published: [preview.id] });
    expect(await state(preview.id)).toBe("active");
    expect(await deploy(45)).toEqual({ result: "published", published: [preview.id] });
  });

  test("a preview the owner deleted while the PR is open isn't recreated by updates", async () => {
    await deploy(46);
    const preview = (await store.apps.getBySlug("pr-46-tool"))!;
    await store.apps.delete(preview.id, alice);
    expect(await deploy(46)).toEqual({ result: "deleted", published: [] });
  });

  test("concurrent close and create never leave a live preview of a closed PR", async () => {
    for (let pr = 100; pr < 120; pr++) {
      await Promise.all([deploy(pr), closePrPreview(deps, parent, key(pr))]);
      const preview = await store.apps.getBySlug(`pr-${pr}-tool`);
      if (preview) expect(preview.state).toBe("deleted");
      expect(await store.prPreviews.isClosed(key(pr))).toBe(true);
    }
  });
});
