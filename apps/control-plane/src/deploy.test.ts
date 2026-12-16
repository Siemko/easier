import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeleteObjectsCommand, ListObjectsV2Command, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { ContainerRuntime } from "./container-runtime.ts";
import { createDeployPipeline } from "./deploy.ts";
import type { LambdaRuntime } from "./lambda-runtime.ts";
import { IapSseHub } from "./sse.ts";
import { ControlPlaneStore } from "./store/index.ts";
import { awakeContainersExceeded } from "./store/quotas.ts";
import { SQLITE_SERVER } from "./testing/fake-ecs.ts";
import { within } from "./testing/pause.ts";

/** A bucket in memory; its first upload waits until `release()` (an upload still in flight). */
function pausingBucket() {
  const objects = new Map<string, number>();
  let reached!: () => void;
  let release!: () => void;
  const uploading = new Promise<void>((r) => (reached = r));
  const gate = new Promise<void>((r) => (release = r));
  let first = true;
  const client = {
    async send(command: unknown): Promise<unknown> {
      if (command instanceof PutObjectCommand) {
        if (first) {
          first = false;
          reached();
          await gate;
        }
        objects.set(command.input.Key!, (command.input.Body as Uint8Array).byteLength);
        return {};
      }
      if (command instanceof ListObjectsV2Command) {
        const prefix = command.input.Prefix ?? "";
        return { Contents: [...objects].filter(([k]) => k.startsWith(prefix)).map(([Key, Size]) => ({ Key, Size })) };
      }
      if (command instanceof DeleteObjectsCommand) {
        for (const o of command.input.Delete?.Objects ?? []) objects.delete(o.Key!);
        return {};
      }
      throw new Error("unexpected S3 command");
    },
  };
  return { objects, client, uploading, release: () => release() };
}

/**
 * A bucket in memory whose first upload never answers until it's aborted; S3 then commits that object anyway a little
 * later (a PUT whose body had already arrived), as a late write the cleanup must still catch.
 */
function hangingBucket() {
  const objects = new Map<string, number>();
  let first = true;
  const client = {
    async send(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<unknown> {
      if (command instanceof PutObjectCommand) {
        const key = command.input.Key!;
        const size = (command.input.Body as Uint8Array).byteLength;
        if (first) {
          first = false;
          const signal = options?.abortSignal;
          await new Promise<never>((_, reject) => {
            signal?.addEventListener("abort", () => {
              setTimeout(() => objects.set(key, size), 20);
              reject(signal.reason);
            });
          });
        }
        objects.set(key, size);
        return {};
      }
      if (command instanceof ListObjectsV2Command) {
        const prefix = command.input.Prefix ?? "";
        return { Contents: [...objects].filter(([k]) => k.startsWith(prefix)).map(([Key, Size]) => ({ Key, Size })) };
      }
      if (command instanceof DeleteObjectsCommand) {
        for (const o of command.input.Delete?.Objects ?? []) objects.delete(o.Key!);
        return {};
      }
      throw new Error("unexpected S3 command");
    },
  };
  return { objects, client };
}

/**
 * A bucket in memory whose credential lookup hangs until `resolve()`: like the AWS SDK, which resolves credentials
 * before it looks at the request's abort signal, it doesn't stop waiting when the signal fires. Once resolved, the
 * upload goes through (a late write).
 */
function credentialHangingBucket() {
  const objects = new Map<string, number>();
  let resolve!: () => void;
  const credentials = new Promise<void>((r) => (resolve = r));
  let puts = 0;
  const client = {
    async send(command: unknown): Promise<unknown> {
      if (command instanceof PutObjectCommand) {
        puts++;
        await credentials;
        objects.set(command.input.Key!, (command.input.Body as Uint8Array).byteLength);
        return {};
      }
      if (command instanceof ListObjectsV2Command) {
        const prefix = command.input.Prefix ?? "";
        return { Contents: [...objects].filter(([k]) => k.startsWith(prefix)).map(([Key, Size]) => ({ Key, Size })) };
      }
      if (command instanceof DeleteObjectsCommand) {
        for (const o of command.input.Delete?.Objects ?? []) objects.delete(o.Key!);
        return {};
      }
      throw new Error("unexpected S3 command");
    },
  };
  return { objects, client, resolve: () => resolve(), puts: () => puts };
}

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
    const lambda = { supersedeOlder: async () => {}, setStaticBuildPublisher: () => {}, canBuildStatic: () => false } as unknown as LambdaRuntime;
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

describe("a release whose upload is in flight when its app is deleted", () => {
  test("keeps its cleanup record until the upload settled, then every file goes and stops counting", async () => {
    const owner = await store.users.upsert("late-upload@acme.com");
    const { app } = await store.apps.createOrGet(owner, "late-upload");
    const bucket = pausingBucket();
    const pipeline = createDeployPipeline(store, new IapSseHub(store.db), undefined, undefined, {
      client: bucket.client,
      name: "test-bucket",
    });
    const deploy = pipeline.publish(app, owner, "human", {
      "index.html": text("<h1>one</h1>"),
      "two.html": text("<h1>two</h1>"),
    });
    // Forced order: the upload has started (its first file is in flight) when the owner deletes the app and its
    // releases are pruned.
    expect(await within(bucket.uploading, 2_000)).toBe("done");
    await store.apps.delete(app.id, owner);
    await pipeline.pruner.pruneApp(app.id);
    const [release] = await store.db.all<{ id: string; artifacts_removed_at: number | string }>(
      "SELECT id, artifacts_removed_at FROM releases WHERE app_id = ?",
      app.id,
    );
    expect(Number(release!.artifacts_removed_at)).toBe(0);
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(24);

    // The upload finishes; the release can't go live (pruned), so the deploy fails and its files are cleaned up.
    bucket.release();
    expect(await deploy.then(() => null, (e: { code?: string }) => e.code)).toBe("release_pruned");
    await pipeline.pruner.pruneApp(app.id);
    expect([...bucket.objects.keys()]).toEqual([]);
    const row = await store.db.get<{ artifacts_removed_at: number | string }>(
      "SELECT artifacts_removed_at FROM releases WHERE id = ?",
      release!.id,
    );
    expect(Number(row?.artifacts_removed_at)).toBeGreaterThan(0);
    expect(await store.quotas.storageBytes(store.db, owner.id)).toBe(0);
  });
});

describe("an upload that doesn't finish", () => {
  test("is cut off at its deadline: the deploy fails, and a late write is found and removed by a later pass", async () => {
    const owner = await store.users.upsert("hanging-upload@acme.com");
    const { app } = await store.apps.createOrGet(owner, "hanging-upload");
    const bucket = hangingBucket();
    const pipeline = createDeployPipeline(store, new IapSseHub(store.db), undefined, undefined, {
      client: bucket.client as unknown as Pick<S3Client, "send">,
      name: "test-bucket",
      uploadDeadlineMs: 50,
    });
    const deploy = pipeline.publish(app, owner, "human", { "index.html": text("<h1>slow</h1>") });
    expect(await within(deploy, 2_000)).toBe("done");
    const refusal = await deploy.then(
      () => null,
      (e: { code?: string; status?: number; message?: string }) => [e.code, e.status, e.message],
    );
    expect(refusal).toEqual([
      "upload_timed_out",
      504,
      "Uploading the release's files took too long, so nothing was published. Large folders or a slow connection can " +
        "cause this: try again, or deploy fewer or smaller files.",
    ]);
    const [release] = await store.db.all<{ id: string; upload: string; pruned_at: number | string }>(
      "SELECT id, upload, pruned_at FROM releases WHERE app_id = ?",
      app.id,
    );
    expect(release!.upload).toBe("failed");
    expect(Number(release!.pruned_at)).toBeGreaterThan(0);
    await pipeline.pruner.pruneApp(app.id);

    // S3 committed the aborted PUT after all, after the cleanup: uncounted until a later pass finds it.
    await Bun.sleep(50);
    expect(bucket.objects.size).toBe(1);
    await store.db.run(
      "UPDATE releases SET created_at = ? WHERE id = ?",
      new Date(Date.now() - 2 * 3600_000).toISOString(),
      release!.id,
    );
    await pipeline.pruner.pruneAll();
    expect(bucket.objects.size).toBe(0);
    const row = await store.db.get<{ artifacts_removed_at: number | string; artifacts_verified_at: number | string }>(
      "SELECT artifacts_removed_at, artifacts_verified_at FROM releases WHERE id = ?",
      release!.id,
    );
    expect(Number(row?.artifacts_removed_at)).toBeGreaterThan(0);
    expect(Number(row?.artifacts_verified_at)).toBeGreaterThan(0);
  });

  test("is cut off at its deadline even while the client is still looking up credentials", async () => {
    const owner = await store.users.upsert("credential-hang@acme.com");
    const { app } = await store.apps.createOrGet(owner, "credential-hang");
    const bucket = credentialHangingBucket();
    const pipeline = createDeployPipeline(store, new IapSseHub(store.db), undefined, undefined, {
      client: bucket.client as unknown as Pick<S3Client, "send">,
      name: "test-bucket",
      uploadDeadlineMs: 50,
    });
    const deploy = pipeline.publish(app, owner, "human", {
      "index.html": text("<h1>one</h1>"),
      "two.html": text("<h1>two</h1>"),
    });
    expect(await within(deploy, 2_000)).toBe("done");
    expect(await deploy.then(() => null, (e: { code?: string }) => e.code)).toBe("upload_timed_out");
    const [release] = await store.db.all<{ id: string; upload: string; pruned_at: number | string }>(
      "SELECT id, upload, pruned_at FROM releases WHERE app_id = ?",
      app.id,
    );
    expect(release!.upload).toBe("failed");
    expect(Number(release!.pruned_at)).toBeGreaterThan(0);
    // No later file is started after the deadline.
    expect(bucket.puts()).toBe(1);
    await pipeline.pruner.pruneApp(app.id);

    // The credentials arrive after all and the first PUT completes: harmless, a later pass removes it.
    bucket.resolve();
    await Bun.sleep(10);
    expect(bucket.objects.size).toBe(1);
    expect(bucket.puts()).toBe(1);
    expect((await store.apps.getById(app.id))!.active_release_id).not.toBe(release!.id);
    await store.db.run(
      "UPDATE releases SET created_at = ? WHERE id = ?",
      new Date(Date.now() - 2 * 3600_000).toISOString(),
      release!.id,
    );
    await pipeline.pruner.pruneAll();
    expect(bucket.objects.size).toBe(0);
  });
});

describe("a flagged release still uploading when a clean one goes live (Council rounds 3 and 4)", () => {
  test("keeps the app flagged, so it can't be widened before the flagged release is done", async () => {
    const owner = await store.users.upsert("flag-race@acme.com");
    await store.abuse.approvePublicSharing(owner.id, "ops@easier.test", "test");
    const { app } = await store.apps.createOrGet(owner, "flag-race");
    const bucket = pausingBucket();
    const pipeline = createDeployPipeline(store, new IapSseHub(store.db), undefined, undefined, {
      client: bucket.client,
      name: "test-bucket",
    });
    const kit = `<title>Sign in to your Microsoft account</title>
      <form action="https://api.telegram.org/bot1:x/sendMessage"><input type="email"><input type="password"></form>`;
    // The flagged release is checked (the app is private: it may go on, flagged) and its upload is in flight.
    const flagged = pipeline.publish(app, owner, "human", { "index.html": text(kit) });
    expect(await within(bucket.uploading, 2_000)).toBe("done");
    expect((await store.apps.getById(app.id))?.content_flagged_at).toBeGreaterThan(0);

    // A clean release goes live meanwhile: the flag stays, and widening is refused.
    await pipeline.publish((await store.apps.getById(app.id))!, owner, "human", { "index.html": text("<h1>clean</h1>") });
    expect((await store.apps.getById(app.id))?.content_flagged_at).toBeGreaterThan(0);
    const widen = await store.apps.updateSharing(app.id, owner, { visibility: "public" }).then(
      () => null,
      (e: { code?: string }) => e.code,
    );
    expect(widen).toBe("content_flagged");

    // The flagged release goes live on the still-private app, flagged.
    bucket.release();
    await flagged;
    const live = await store.apps.getById(app.id);
    expect(live?.visibility).toBe("restricted");
    expect(live?.content_flagged_at).toBeGreaterThan(0);
  });
});

describe("runtimeSupport says what publish would refuse", () => {
  /** A pipeline built with `env` set (read when it's created), restored afterwards. */
  function pipelineWith(env: Record<string, string | undefined>, lambda?: LambdaRuntime, containers?: ContainerRuntime) {
    const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      return createDeployPipeline(store, new IapSseHub(store.db), lambda, containers);
    } finally {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }
  const lambda = { setStaticBuildPublisher: () => {}, canBuildStatic: () => false } as unknown as LambdaRuntime;
  const containers = {} as ContainerRuntime;

  test("without Lambda: everything in dev, static only in production unless the dynamic runtime is on", () => {
    expect(pipelineWith({ NODE_ENV: "test" }).runtimeSupport("a@acme.com")).toEqual({ server: true, sqlite: true, websockets: true });
    const prod = { NODE_ENV: "production", EASIER_DYNAMIC_RUNTIME: undefined };
    expect(pipelineWith(prod).runtimeSupport("a@acme.com")).toEqual({ server: false, sqlite: false, websockets: false });
    const enabled = { NODE_ENV: "production", EASIER_DYNAMIC_RUNTIME: "true" };
    expect(pipelineWith(enabled).runtimeSupport("a@acme.com")).toEqual({ server: true, sqlite: true, websockets: true });
  });

  test("with Lambda: the allowlists decide, and SQLite also needs the container runtime", () => {
    const lists = { EASIER_DYNAMIC_RUNTIME_ALLOWLIST: "a@acme.com,B@acme.com", EASIER_CONTAINER_RUNTIME_ALLOWLIST: "b@acme.com" };
    const both = pipelineWith(lists, lambda, containers);
    expect(both.runtimeSupport("a@acme.com")).toEqual({ server: true, sqlite: false, websockets: false });
    expect(both.runtimeSupport("b@ACME.com")).toEqual({ server: true, sqlite: true, websockets: true });
    expect(both.runtimeSupport("c@acme.com")).toEqual({ server: false, sqlite: false, websockets: false });
    expect(pipelineWith(lists, lambda).runtimeSupport("b@acme.com")).toEqual({ server: true, sqlite: false, websockets: false });
    // On the container allowlist but not the server one: publish refuses any server release first.
    const containerOnly = { EASIER_DYNAMIC_RUNTIME_ALLOWLIST: "", EASIER_CONTAINER_RUNTIME_ALLOWLIST: "*" };
    expect(pipelineWith(containerOnly, lambda, containers).runtimeSupport("b@acme.com")).toEqual({ server: false, sqlite: false, websockets: false });
  });
});
