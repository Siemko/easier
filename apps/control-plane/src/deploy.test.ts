import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContainerRuntime } from "./container-runtime.ts";
import { createDeployPipeline } from "./deploy.ts";
import type { LambdaRuntime } from "./lambda-runtime.ts";
import { IapSseHub } from "./sse.ts";
import { ControlPlaneStore } from "./store/index.ts";
import { awakeContainersExceeded } from "./store/quotas.ts";
import { SQLITE_SERVER } from "./testing/fake-ecs.ts";

let dir: string;
let store: ControlPlaneStore;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const name of ["EASIER_DYNAMIC_RUNTIME_ALLOWLIST", "EASIER_CONTAINER_RUNTIME_ALLOWLIST"]) {
    saved[name] = process.env[name];
    process.env[name] = "*";
  }
  dir = mkdtempSync(join(tmpdir(), "easier-deploy-test-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
});

afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const text = (s: string) => new TextEncoder().encode(s);

describe("the deploy pipeline prunes old releases only once a deploy is admitted", () => {
  test("a container deploy refused for capacity prunes nothing: the app keeps its 10 rollback targets", async () => {
    const owner = await store.users.upsert("pruning@acme.com");
    await store.quotas.setPlan(owner.id, "internal", "ops@easier.test", "test");
    const { app } = await store.apps.createOrGet(owner, "ten-releases");
    const published: string[] = [];
    for (let i = 0; i < 10; i++) {
      const release = await store.releases.create(app, owner, { "index.html": text(`<h1>${i}</h1>`) }, { actorType: "human" });
      await store.releases.activate((await store.apps.getById(app.id))!, release, owner, "human", "deployed");
      published.push(release.id);
    }
    // Server apps on Lambda, SQLite apps on ECS: whose capacity is full.
    const lambda = { supersedeOlder: async () => {} } as unknown as LambdaRuntime;
    const containers = {
      reserveCapacity: async () => {
        throw awakeContainersExceeded(3, 3, "free");
      },
      leaveTierInTx: async () => {},
      kick: () => {},
    } as unknown as ContainerRuntime;
    const pipeline = createDeployPipeline(store, new IapSseHub(store.db), lambda, containers);
    const pruned: Promise<unknown>[] = [];
    const calls: string[] = [];
    pipeline.pruner.pruneLater = (appId: string) => {
      calls.push(appId);
      pruned.push(pipeline.pruner.pruneApp(appId));
    };

    const current = (await store.apps.getById(app.id))!;
    const refused = await pipeline.publish(current, owner, "human", { "server.ts": text(SQLITE_SERVER) }).then(
      () => null,
      (e: { code?: string }) => e,
    );
    expect(refused?.code).toBe("quota_exceeded");
    await Promise.all(pruned);
    expect(calls).toEqual([]);
    expect((await store.releases.list(app.id)).map((r) => r.id).sort()).toEqual([...published].sort());

    // A static deploy that goes live prunes afterwards: the oldest release goes, 10 are kept.
    await pipeline.publish(current, owner, "human", { "index.html": text("<h1>new</h1>") });
    await Promise.all(pruned);
    expect(calls).toEqual([app.id]);
    const kept = await store.releases.list(app.id);
    expect(kept).toHaveLength(10);
    expect(kept.map((r) => r.id)).not.toContain(published[0]);
  });
});
