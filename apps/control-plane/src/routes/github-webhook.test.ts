import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore } from "../store/index.ts";

const SECRET = "webhook-test-secret";
const REPO = "https://github.com/acme/tool";
let dir: string;
let store: ControlPlaneStore;
let handle: (req: Request) => Promise<Response>;
let previousSecret: string | undefined;

beforeAll(async () => {
  previousSecret = process.env["EASIER_GITHUB_WEBHOOK_SECRET"];
  process.env["EASIER_GITHUB_WEBHOOK_SECRET"] = SECRET;
  dir = mkdtempSync(join(tmpdir(), "easier-gh-webhook-test-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
  handle = createControlPlaneHandler(store, new IapSseHub(store.db), {
    iapPort: 8080,
    webOrigin: "http://localhost:3000",
  });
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

const closed = (number: number) => ({ action: "closed", number, repository: { html_url: REPO } });

describe("GitHub webhook: PR preview cleanup", () => {
  test("closing a pull request deletes its previews, and only those", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const bob = await store.users.upsert("bob@acme.com");
    const { app: parent } = await store.apps.createOrGet(alice, "tool");
    await store.apps.setGitRepo(parent.id, REPO);
    const { app: preview7 } = await store.apps.createOrGet(alice, "pr-7-tool");
    const { app: preview8 } = await store.apps.createOrGet(alice, "pr-8-tool");
    // Someone else's app under the slug a preview would have.
    const { app: bobs } = await store.apps.createOrGet(bob, "pr-9-tool");

    const res = await handle(webhook("pull_request", closed(7)));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, event: "pull_request", deleted: ["pr-7-tool"] });
    expect((await store.apps.getById(preview7.id))!.state).toBe("deleted");
    expect((await store.apps.getById(preview8.id))!.state).toBe("active");
    expect((await store.apps.getById(parent.id))!.state).toBe("active");
    const audit = await store.audit.listAppLogs(preview7.id);
    expect(audit.find((e) => e.event_type === "app.deleted")).toMatchObject({
      actor_email: "alice@acme.com",
      actor_type: "git",
    });

    // Closing again (or a merged-and-closed redelivery) is a no-op.
    const again = await handle(webhook("pull_request", closed(7)));
    expect(((await again.json()) as { deleted: string[] }).deleted).toEqual([]);

    const notOurs = await handle(webhook("pull_request", closed(9)));
    expect(((await notOurs.json()) as { deleted: string[] }).deleted).toEqual([]);
    expect((await store.apps.getById(bobs.id))!.state).toBe("active");
  });

  test("an unsigned or wrongly signed close deletes nothing", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const { app: preview } = await store.apps.createOrGet(alice, "pr-10-tool");
    const res = await handle(webhook("pull_request", closed(10), "not-the-secret"));
    expect(res.status).toBe(401);
    expect((await store.apps.getById(preview.id))!.state).toBe("active");
  });

  test("other pull request actions are ignored", async () => {
    const res = await handle(
      webhook("pull_request", { action: "labeled", number: 11, repository: { html_url: REPO } }),
    );
    expect(await res.json()).toEqual({ ok: true, event: "pull_request", ignored: "event" });
  });
});
