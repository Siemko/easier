import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContainerBuildStatus } from "@easier/aws-reconciler";
import { DomainError } from "./errors.ts";
import {
  LambdaRuntime,
  lambdaEnvironment,
  loadLambdaRuntimeConfig,
  type FunctionSpec,
  type RuntimeAws,
} from "./lambda-runtime.ts";
import { createControlPlaneHandler } from "./server.ts";
import { IapSseHub } from "./sse.ts";
import { ControlPlaneStore } from "./store/index.ts";
import { extractZip } from "./zip.ts";

const BASE = "http://localhost:4000";
const ECR = "123456789012.dkr.ecr.eu-west-1.amazonaws.com/easier-test-env/apps";
const SERVER_TS = "Bun.serve({ port: Number(process.env.PORT), fetch: () => new Response('hi') });\n";

class FakeAws implements RuntimeAws {
  readonly uploads = new Map<string, Uint8Array>();
  readonly builds = new Map<string, ContainerBuildStatus>();
  readonly roles: string[] = [];
  readonly deploys: FunctionSpec[] = [];
  failStart = false;
  /** Runs inside deployFunction (after the call is recorded), e.g. to block or fail it. */
  deployHook: ((spec: FunctionSpec) => Promise<void>) | null = null;

  async uploadBuildSource(key: string, body: Uint8Array): Promise<void> {
    this.uploads.set(key, body);
  }

  async startBuild(input: { readonly releaseId: string }): Promise<{ readonly buildId: string }> {
    if (this.failStart) throw new Error("AccessDeniedException: not allowed");
    const id = `easier-test-env-builder:${input.releaseId}`;
    this.builds.set(id, { id, status: "IN_PROGRESS" });
    return { buildId: id };
  }

  async getBuilds(buildIds: readonly string[]): Promise<readonly ContainerBuildStatus[]> {
    return buildIds.flatMap((id) => this.builds.get(id) ?? []);
  }

  async ensureExecutionRole(input: { readonly roleName: string }): Promise<{ readonly roleArn: string }> {
    this.roles.push(input.roleName);
    return { roleArn: `arn:aws:iam::123456789012:role/${input.roleName}` };
  }

  async deployFunction(spec: FunctionSpec): Promise<{ readonly functionArn: string }> {
    this.deploys.push(spec);
    await this.deployHook?.(spec);
    return { functionArn: `arn:aws:lambda:eu-west-1:123456789012:function:${spec.functionName}` };
  }

  finish(releaseId: string, status: ContainerBuildStatus["status"], reason?: string): void {
    const id = `easier-test-env-builder:${releaseId}`;
    this.builds.set(id, { id, status, ...(reason ? { reason } : {}) });
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

async function harness() {
  process.env["EASIER_DEV_AUTH"] = "true";
  process.env["EASIER_DEV_MODE"] = "true";
  const dir = mkdtempSync(join(tmpdir(), "easier-lambda-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = await ControlPlaneStore.open({
    dbPath: ":memory:",
    storageDir: join(dir, "storage"),
    appDomain: "localhost",
    defaultEnvId: "test-env",
  });
  const sse = new IapSseHub(store.db);
  const aws = new FakeAws();
  const config = { envId: "test-env", ecrRepositoryUri: ECR };
  const runtime = new LambdaRuntime(store, sse, aws, config);
  const handle = createControlPlaneHandler(store, sse, { iapPort: 8080, webOrigin: "http://localhost:3000" }, runtime);

  const login = await handle(
    new Request(`${BASE}/v1/auth/login`, { method: "POST", body: JSON.stringify({ email: "alice@acme.com" }) }),
  );
  const token = ((await login.json()) as { token: string }).token;
  const api = (method: string, path: string, body?: unknown) =>
    handle(
      new Request(`${BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  const created = await api("POST", "/v1/apps", { name: "server-app" });
  const appId = ((await created.json()) as { app: { id: string } }).app.id;

  const deploy = async (files: Record<string, string>) => {
    const res = await api("POST", `/v1/apps/${appId}/deploy`, { files });
    return { res, body: (await res.json()) as Record<string, any> };
  };
  /** A reconcile pass, waiting for the work it started. */
  const reconcile = async (r: LambdaRuntime = runtime) => {
    await r.tick();
    await r.idle();
  };
  const app = async () => (await store.apps.getById(appId))!;
  const status = async () => (await (await api("GET", `/v1/apps/${appId}/status`)).json()) as Record<string, any>;
  const events = async () => {
    await sse.flush(1_000);
    return (await store.db.all<{ event_json: string }>("SELECT event_json FROM iap_events ORDER BY seq")).map(
      (r) => JSON.parse(r.event_json) as Record<string, any>,
    );
  };
  const auditCount = async (eventType: string) =>
    (await store.audit.listAppLogs(appId, 200)).filter((e) => e.event_type === eventType).length;

  return { store, sse, aws, config, runtime, api, appId, deploy, reconcile, app, status, events, auditCount };
}

describe("LambdaRuntime", () => {
  test("a server deploy returns 202 building, then goes live on Lambda once the build succeeds", async () => {
    const h = await harness();
    await h.store.appConfig.setSecrets(await h.app(), (await h.store.users.getByEmail("alice@acme.com"))!, {
      API_TOKEN: "tok-123456",
    });

    const { res, body } = await h.deploy({ "server.ts": SERVER_TS, "easier.toml": '[resources]\nmemory = "1gb"\n' });
    expect(res.status).toBe(202);
    expect(body["build"].status).toBe("building");
    const releaseId = body["release"].id as string;

    // The source went to the builder's staging prefix and the app still serves nothing new.
    const zip = h.aws.uploads.get(`_staging/builds/${h.appId}/${releaseId}.zip`)!;
    expect(Object.keys(extractZip(zip)).sort()).toEqual(["easier.toml", "server.ts"]);
    expect((await h.app()).active_release_id).toBe("");
    expect((await h.status())["build"]).toMatchObject({ release_id: releaseId, status: "building" });

    await h.reconcile();
    expect(h.aws.deploys).toHaveLength(0);

    h.aws.finish(releaseId, "SUCCEEDED");
    await h.reconcile();

    expect(h.aws.roles).toEqual([h.runtime.functionName(await h.app())]);
    expect(h.aws.deploys).toHaveLength(1);
    const spec = h.aws.deploys[0]!;
    expect(spec.imageUri).toBe(`${ECR}:${h.appId}-${releaseId}`);
    expect(spec.memoryMb).toBe(1024);
    expect(spec.logGroupName).toBe(`/easier/test-env/apps/${h.appId}`);
    expect(spec.environment).toMatchObject({ PORT: "8080", EASIER_APP_ID: h.appId, API_TOKEN: "tok-123456" });

    const live = await h.app();
    expect(live.active_release_id).toBe(releaseId);
    expect(live.runtime_tier).toBe("serverless");
    expect(live.lambda_arn).toBe(`arn:aws:lambda:eu-west-1:123456789012:function:${spec.functionName}`);
    expect((await h.status())["build"]).toMatchObject({ release_id: releaseId, status: "succeeded" });
    expect(await h.auditCount("app.deployed")).toBe(1);

    const events = await h.events();
    const route = events.find((e) => e["type"] === "route.upsert" && e["route"].active_release_id === releaseId);
    expect(route?.["route"].lambda_arn).toBe(live.lambda_arn);
    expect(events.some((e) => e["type"] === "acl.upsert")).toBe(true);
    expect(events.some((e) => e["type"] === "app.secrets")).toBe(true);

    // Nothing left to do.
    await h.reconcile();
    expect(h.aws.deploys).toHaveLength(1);
  });

  test("a failed build leaves the live release alone and reports why", async () => {
    const h = await harness();
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    const releaseId = body["release"].id as string;

    h.aws.finish(releaseId, "FAILED", "BUILD phase failed: exit status 1");
    await Promise.all([h.reconcile(), h.reconcile()]);

    expect(h.aws.deploys).toHaveLength(0);
    expect((await h.app()).active_release_id).toBe("");
    expect((await h.status())["build"]).toMatchObject({
      status: "failed",
      error: "BUILD phase failed: exit status 1",
    });
    expect(await h.auditCount("app.build.failed")).toBe(1);
    expect(await h.auditCount("app.deployed")).toBe(0);
  });

  test("a failed Lambda rollout fails the build without leaking secret values", async () => {
    const h = await harness();
    await h.store.appConfig.setSecrets(await h.app(), (await h.store.users.getByEmail("alice@acme.com"))!, {
      DB_PASSWORD: "hunter2-very-secret",
    });
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    h.aws.deployHook = async () => {
      throw new Error("InvalidParameterValueException: bad value hunter2-very-secret");
    };
    h.aws.finish(body["release"].id, "SUCCEEDED");
    await h.reconcile();

    const build = (await h.status())["build"];
    expect(build.status).toBe("failed");
    expect(build.error).toContain("Deploying to AWS Lambda failed");
    expect(build.error).not.toContain("hunter2");
    expect((await h.app()).active_release_id).toBe("");
    expect((await h.app()).lambda_arn).toBe("");
  });

  test("builds stuck longer than the timeout are failed", async () => {
    const h = await harness();
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    await h.store.db.run(
      "UPDATE release_builds SET created_at = ? WHERE release_id = ?",
      new Date(Date.now() - 31 * 60_000).toISOString(),
      body["release"].id,
    );
    await h.reconcile();
    expect((await h.status())["build"]).toMatchObject({ status: "failed", error: "Build timed out after 30 minutes" });
    expect((await h.app()).active_release_id).toBe("");
  });

  test("two reconcilers racing on one finished build deploy and activate it once", async () => {
    const h = await harness();
    const other = new LambdaRuntime(h.store, h.sse, h.aws, h.config);
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    const started = deferred();
    const gate = deferred();
    h.aws.deployHook = async () => {
      started.resolve();
      await gate.promise;
    };
    h.aws.finish(body["release"].id, "SUCCEEDED");

    await h.runtime.tick();
    await started.promise; // the first reconciler holds the function lease, mid-rollout
    await h.reconcile(other);
    expect(h.aws.deploys).toHaveLength(1);
    expect((await h.app()).active_release_id).toBe("");

    gate.resolve();
    await h.runtime.idle();
    await Promise.all([h.reconcile(), h.reconcile(other)]);
    expect(h.aws.deploys).toHaveLength(1);
    expect(await h.auditCount("app.deployed")).toBe(1);
    expect((await h.app()).active_release_id).toBe(body["release"].id);
  });

  test("a reconciler that lost its lease mid-rollout never activates the release a second time", async () => {
    const h = await harness();
    const other = new LambdaRuntime(h.store, h.sse, h.aws, h.config);
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    const started = deferred();
    const gate = deferred();
    h.aws.deployHook = async () => {
      started.resolve();
      await gate.promise;
    };
    h.aws.finish(body["release"].id, "SUCCEEDED");

    await h.runtime.tick();
    await started.promise;
    await h.store.db.run("UPDATE lambda_functions SET lease_until = 0"); // as if the task stalled past its lease
    h.aws.deployHook = null;
    await h.reconcile(other);
    expect((await h.app()).active_release_id).toBe(body["release"].id);

    gate.resolve();
    await h.runtime.idle();
    expect(h.aws.deploys).toHaveLength(2);
    expect(await h.auditCount("app.deployed")).toBe(1);
    expect((await h.store.lambdaFunctions.get(h.appId))!.deployed_release_id).toBe(body["release"].id);
  });

  test("a newer deploy supersedes an older build still in flight", async () => {
    const h = await harness();
    const first = await h.deploy({ "server.ts": SERVER_TS });
    const second = await h.deploy({ "server.ts": `${SERVER_TS}// v2\n` });
    expect((await h.store.builds.get(first.body["release"].id))!).toMatchObject({
      status: "failed",
      error: `Superseded by release #${second.body["release"].seq_num}`,
    });

    h.aws.finish(first.body["release"].id, "SUCCEEDED");
    h.aws.finish(second.body["release"].id, "SUCCEEDED");
    await h.reconcile();
    expect(h.aws.deploys.map((d) => d.imageUri)).toEqual([`${ECR}:${h.appId}-${second.body["release"].id}`]);
    expect((await h.app()).active_release_id).toBe(second.body["release"].id);
  });

  test("apps using SQLite are refused with 422 persistent_storage_unavailable", async () => {
    const h = await harness();
    const { res, body } = await h.deploy({
      "server.ts": `import { Database } from "bun:sqlite";\nconst db = new Database(process.env.EASIER_DB_PATH);\n`,
    });
    expect(res.status).toBe(422);
    expect(body["error"]).toBe("persistent_storage_unavailable");
    expect(body["message"]).toContain("ECS with persistent storage soon");
    expect(await h.store.releases.list(h.appId)).toHaveLength(0);
    expect(h.aws.uploads.size).toBe(0);
  });

  test("a build that can't be started fails the deploy and discards the release", async () => {
    const h = await harness();
    h.aws.failStart = true;
    const { res, body } = await h.deploy({ "server.ts": SERVER_TS });
    expect(res.status).toBe(502);
    expect(body["error"]).toBe("build_start_failed");
    expect(await h.store.releases.list(h.appId)).toHaveLength(0);
  });

  test("secret and config changes update the function's environment without losing concurrent changes", async () => {
    const h = await harness();
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    h.aws.finish(body["release"].id, "SUCCEEDED");
    await h.reconcile();
    expect(h.aws.deploys).toHaveLength(1);

    const res = await h.api("POST", `/v1/apps/${h.appId}/secrets`, { secrets: { STRIPE_KEY: "sk-one" } });
    expect(res.status).toBe(200);
    expect((await h.status())["runtime_sync"]).toEqual({ pending: true, error: null });

    // Another change lands while the function is being updated with the first one.
    const alice = (await h.store.users.getByEmail("alice@acme.com"))!;
    h.aws.deployHook = async () => {
      h.aws.deployHook = null;
      await h.store.appConfig.setSecrets(await h.app(), alice, { OTHER_KEY: "two" });
    };
    await h.reconcile();
    expect(h.aws.deploys[1]!.environment["STRIPE_KEY"]).toBe("sk-one");
    expect((await h.status())["runtime_sync"].pending).toBe(true);

    await h.reconcile();
    expect(h.aws.deploys).toHaveLength(3);
    expect(h.aws.deploys[2]!.environment).toMatchObject({ STRIPE_KEY: "sk-one", OTHER_KEY: "two" });
    expect(h.aws.deploys[2]!.imageUri).toBe(h.aws.deploys[0]!.imageUri);
    expect((await h.status())["runtime_sync"]).toEqual({ pending: false, error: null });

    await h.reconcile();
    expect(h.aws.deploys).toHaveLength(3);
  });

  test("a failed environment update is retried later and surfaced in the status", async () => {
    const h = await harness();
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    h.aws.finish(body["release"].id, "SUCCEEDED");
    await h.reconcile();

    await h.store.lambdaFunctions.bumpEnvGeneration(h.appId);
    h.aws.deployHook = async () => {
      throw new Error("TooManyRequestsException: Rate exceeded");
    };
    await h.reconcile();
    expect((await h.status())["runtime_sync"]).toEqual({
      pending: true,
      error: "TooManyRequestsException: Rate exceeded",
    });

    h.aws.deployHook = null;
    await h.reconcile(); // still backing off
    expect(h.aws.deploys).toHaveLength(2);
    await h.store.db.run("UPDATE lambda_functions SET retry_at = 0");
    await h.reconcile();
    expect(h.aws.deploys).toHaveLength(3);
    expect((await h.status())["runtime_sync"]).toEqual({ pending: false, error: null });
  });

  test("rolling back to an earlier server release redeploys its image; unbuilt releases are refused", async () => {
    const h = await harness();
    const v1 = await h.deploy({ "server.ts": SERVER_TS });
    h.aws.finish(v1.body["release"].id, "SUCCEEDED");
    await h.reconcile();
    const v2 = await h.deploy({ "server.ts": `${SERVER_TS}// v2\n` });
    h.aws.finish(v2.body["release"].id, "SUCCEEDED");
    await h.reconcile();
    expect((await h.app()).active_release_id).toBe(v2.body["release"].id);

    const res = await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: v1.body["release"].id });
    expect(res.status).toBe(200);
    expect((await h.app()).active_release_id).toBe(v1.body["release"].id);
    await h.reconcile();
    expect(h.aws.deploys.at(-1)!.imageUri).toBe(`${ECR}:${h.appId}-${v1.body["release"].id}`);
    expect((await h.store.lambdaFunctions.get(h.appId))!.deployed_release_id).toBe(v1.body["release"].id);

    // A server release activated before this runtime existed has no image to roll back to.
    await h.store.db.run("DELETE FROM release_builds WHERE release_id = ?", v2.body["release"].id);
    const refused = await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: v2.body["release"].id });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toBe("release_not_built");
  });

  test("a static release stops routing to the function", async () => {
    const h = await harness();
    const v1 = await h.deploy({ "server.ts": SERVER_TS });
    h.aws.finish(v1.body["release"].id, "SUCCEEDED");
    await h.reconcile();
    const { res } = await h.deploy({ "index.html": "<h1>static now</h1>" });
    expect(res.status).toBe(200);
    const route = h.store.dataplane.routeRecord(await h.app());
    expect(route.runtime_tier).toBe("static");
    expect(route.lambda_arn).toBeUndefined();
  });
});

describe("lambdaEnvironment", () => {
  test("merges config and secrets, skipping keys Lambda reserves or rejects", () => {
    const env = lambdaEnvironment(
      "app_1",
      { MODE: "prod", SHARED: "config", AWS_REGION: "us-east-1", PORT: "1", X: "too-short", "bad-key": "1" },
      { SHARED: "secret", AWS_LWA_READINESS_CHECK_PATH: "/health", LAMBDA_TASK_ROOT: "/x" },
    );
    expect(env).toEqual({
      MODE: "prod",
      SHARED: "secret",
      AWS_LWA_READINESS_CHECK_PATH: "/health",
      PORT: "8080",
      EASIER_APP_ID: "app_1",
    });
  });

  test("refuses environments over Lambda's 4 KB limit", () => {
    expect(() => lambdaEnvironment("app_1", {}, { BIG: "x".repeat(4_100) })).toThrow(DomainError);
  });
});

describe("loadLambdaRuntimeConfig", () => {
  const full = {
    EASIER_DYNAMIC_RUNTIME: "lambda",
    EASIER_DEFAULT_ENV_ID: "hosted-dev",
    EASIER_ENV_ROLE_ARN: "arn:aws:iam::378529104742:role/EasierControlPlaneRole-hosted-dev",
    EASIER_ENV_EXTERNAL_ID: "ext",
    EASIER_BUILD_PROJECT: "easier-hosted-dev-builder",
    EASIER_ECR_REPOSITORY_URI: ECR,
    EASIER_S3_BUCKET: "bucket",
    EASIER_APP_BOUNDARY_ARN: "arn:aws:iam::378529104742:policy/EasierAppPermissionsBoundary-hosted-dev",
  };

  test("is off unless EASIER_DYNAMIC_RUNTIME=lambda", () => {
    expect(loadLambdaRuntimeConfig({ ...full, EASIER_DYNAMIC_RUNTIME: "true" })).toBeNull();
    expect(loadLambdaRuntimeConfig({})).toBeNull();
  });

  test("requires the whole configuration", () => {
    expect(loadLambdaRuntimeConfig(full)).toMatchObject({ envId: "hosted-dev", accountId: "378529104742" });
    expect(() => loadLambdaRuntimeConfig({ ...full, EASIER_ENV_EXTERNAL_ID: "" })).toThrow("EASIER_ENV_EXTERNAL_ID");
  });
});
