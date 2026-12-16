import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContainerBuildStatus } from "@easier/aws-reconciler";
import { createDeployPipeline } from "./deploy.ts";
import { DomainError } from "./errors.ts";
import { lambdaEnvironment, redact } from "./lambda-env.ts";
import {
  ConcurrentChange,
  LambdaRuntime,
  loadLambdaRuntimeConfig,
  type Fence,
  type FunctionSpec,
  type RuntimeAws,
} from "./lambda-runtime.ts";
import { createControlPlaneHandler } from "./server.ts";
import { IapSseHub } from "./sse.ts";
import { ControlDocs, ControlPlaneStore } from "./store/index.ts";
import { extractZip } from "./zip.ts";

const BASE = "http://localhost:4000";
const ECR = "123456789012.dkr.ecr.eu-west-1.amazonaws.com/easier-test-env/apps";
const SERVER_TS = "Bun.serve({ port: Number(process.env.PORT), fetch: () => new Response('hi') });\n";

/** Models a function's `$LATEST` plus immutable published versions; every write goes through the caller's fence. */
class FakeAws implements RuntimeAws {
  readonly uploads = new Map<string, Uint8Array>();
  readonly builds = new Map<string, ContainerBuildStatus>();
  readonly stopped: string[] = [];
  readonly roles: string[] = [];
  /** Every `$LATEST` update, in order. */
  readonly deploys: FunctionSpec[] = [];
  /** Published versions: ARN → the spec it froze. */
  readonly versions = new Map<string, FunctionSpec>();
  failStart = false;
  async readBuildOutput(): Promise<Uint8Array | null> {
    return null;
  }
  /** Runs inside StartBuild, e.g. to let a newer deploy win the race. */
  startHook: ((releaseId: string) => Promise<void>) | null = null;
  /** Runs between updating `$LATEST` and publishing, e.g. to block or fail the rollout. */
  deployHook: ((spec: FunctionSpec) => Promise<void>) | null = null;

  async uploadBuildSource(key: string, body: Uint8Array): Promise<void> {
    this.uploads.set(key, body);
  }

  /** What each StartBuild was given, in order. */
  readonly startInputs: Array<{ readonly releaseId: string; readonly appLang?: string; readonly appFrameworks?: readonly string[] }> = [];

  async startBuild(input: { readonly releaseId: string; readonly appLang?: string; readonly appFrameworks?: readonly string[] }): Promise<{ readonly buildId: string }> {
    this.startInputs.push(input);
    if (this.failStart) throw new Error("AccessDeniedException: not allowed");
    const id = this.buildId(input.releaseId);
    this.builds.set(id, { id, status: "IN_PROGRESS" });
    await this.startHook?.(input.releaseId);
    return { buildId: id };
  }

  async stopBuild(buildId: string): Promise<void> {
    this.stopped.push(buildId);
  }

  async getBuilds(buildIds: readonly string[]): Promise<readonly ContainerBuildStatus[]> {
    return buildIds.flatMap((id) => this.builds.get(id) ?? []);
  }

  /** CodeBuild log lines by build id. */
  readonly logs = new Map<string, readonly string[]>();

  async getBuildLogTail(build: ContainerBuildStatus): Promise<readonly string[]> {
    return this.logs.get(build.id) ?? [];
  }

  async ensureExecutionRole(input: { readonly roleName: string }, fence: Fence): Promise<{ readonly roleArn: string }> {
    await fence();
    this.roles.push(input.roleName);
    return { roleArn: `arn:aws:iam::123456789012:role/${input.roleName}` };
  }

  async deployFunction(spec: FunctionSpec, fence: Fence): Promise<{ readonly versionArn: string }> {
    await fence();
    this.deploys.push(spec);
    await this.deployHook?.(spec);
    await fence();
    const versionArn = `arn:aws:lambda:eu-west-1:123456789012:function:${spec.functionName}:${this.versions.size + 1}`;
    this.versions.set(versionArn, spec);
    return { versionArn };
  }

  buildId(releaseId: string): string {
    return `easier-test-env-builder:${releaseId}`;
  }

  finish(releaseId: string, status: ContainerBuildStatus["status"], reason?: string): void {
    const id = this.buildId(releaseId);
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

/** `allowlist` is EASIER_DYNAMIC_RUNTIME_ALLOWLIST as the deploy pipeline sees it (undefined: unset). */
async function harness(options: { readonly allowlist?: string } = { allowlist: "*" }) {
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
  const runtime = new LambdaRuntime(store, sse, aws, config, { logRetryDelayMs: 0 });
  // The deploy pipeline reads the allowlist when the handler is created.
  const previousAllowlist = process.env["EASIER_DYNAMIC_RUNTIME_ALLOWLIST"];
  if (options.allowlist === undefined) delete process.env["EASIER_DYNAMIC_RUNTIME_ALLOWLIST"];
  else process.env["EASIER_DYNAMIC_RUNTIME_ALLOWLIST"] = options.allowlist;
  const handle = createControlPlaneHandler(store, sse, { iapPort: 8080, webOrigin: "http://localhost:3000" }, runtime);
  if (previousAllowlist === undefined) delete process.env["EASIER_DYNAMIC_RUNTIME_ALLOWLIST"];
  else process.env["EASIER_DYNAMIC_RUNTIME_ALLOWLIST"] = previousAllowlist;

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
  /** Deploys a server release and lets its build succeed and go live. */
  const deployLive = async (files: Record<string, string>) => {
    const { body } = await deploy(files);
    aws.finish(body["release"].id, "SUCCEEDED");
    await reconcile();
    return body["release"].id as string;
  };
  const app = async () => (await store.apps.getById(appId))!;
  const status = async () => (await (await api("GET", `/v1/apps/${appId}/status`)).json()) as Record<string, any>;
  /** Outbox rows only: what reached `iap_events` in a committed transaction. */
  const outbox = async () =>
    (await store.db.all<{ event_json: string }>("SELECT event_json FROM iap_events ORDER BY seq")).map(
      (r) => JSON.parse(r.event_json) as Record<string, any>,
    );
  const auditCount = async (eventType: string) =>
    (await store.audit.listAppLogs(appId, 200)).filter((e) => e.event_type === eventType).length;
  const alice = async () => (await store.users.getByEmail("alice@acme.com"))!;

  return {
    store,
    sse,
    aws,
    config,
    runtime,
    api,
    handle,
    appId,
    deploy,
    deployLive,
    reconcile,
    app,
    status,
    outbox,
    auditCount,
    alice,
  };
}

describe("LambdaRuntime", () => {
  test("a server deploy returns 202 building, then goes live on its own Lambda version", async () => {
    const h = await harness();
    await h.store.appConfig.setSecrets(await h.app(), await h.alice(), { API_TOKEN: "tok-123456" });

    const { res, body } = await h.deploy({ "server.ts": SERVER_TS, "easier.toml": '[resources]\nmemory = "1gb"\n' });
    expect(res.status).toBe(202);
    expect(body["build"].status).toBe("building");
    const releaseId = body["release"].id as string;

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
    expect(spec.environment).toMatchObject({
      PORT: "8080",
      EASIER_APP_ID: h.appId,
      API_TOKEN: "tok-123456",
      EASIER_REDACT_KEYS: "API_TOKEN",
    });

    const live = await h.app();
    expect(live.active_release_id).toBe(releaseId);
    expect(live.runtime_tier).toBe("serverless");
    expect(live.lambda_arn).toBe(`arn:aws:lambda:eu-west-1:123456789012:function:${spec.functionName}:1`);
    expect((await h.store.builds.get(releaseId))!.version_arn).toBe(live.lambda_arn);
    expect((await h.status())["build"]).toMatchObject({ release_id: releaseId, status: "succeeded" });
    expect(await h.auditCount("app.deployed")).toBe(1);

    const events = await h.outbox();
    const route = events.find((e) => e["type"] === "route.upsert" && e["route"].active_release_id === releaseId);
    expect(route?.["route"].lambda_arn).toBe(live.lambda_arn);
    expect(events.some((e) => e["type"] === "acl.upsert")).toBe(true);
    expect(events.some((e) => e["type"] === "app.secrets")).toBe(true);

    await h.reconcile();
    expect(h.aws.deploys).toHaveLength(1);
  });

  test("StartBuild carries the control plane's language decision, so the builder doesn't guess it again from the files", async () => {
    const h = await harness();
    await h.deploy({ "server.ts": SERVER_TS });
    // A Tailwind package.json next to main.py would send a file-sniffing builder to the Node image.
    await h.deploy({
      "main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
      "package.json": JSON.stringify({ scripts: { css: "tailwindcss -o out.css" }, devDependencies: { tailwindcss: "3" } }),
    });
    await h.deploy({
      "package.json": JSON.stringify({ scripts: { start: "node src/server.js" } }),
      "src/server.js": "require('node:http').createServer(() => {}).listen(process.env.PORT)",
    });
    const langs = h.aws.startInputs.map((input) => input.appLang);
    expect(langs[0]).toBe("node");
    expect(langs[1]).toBe("python");
    expect(langs.at(-1)).toBe("node");
    expect(langs).toHaveLength(3);
  });

  test("StartBuild carries the frameworks the Python files import (the control plane's parser, not a grep), only for Python builds", async () => {
    const h = await harness();
    // `import os; import flask` is one the old grep missed. (A lone Streamlit app needs WebSockets: not this runtime.)
    await h.deploy({ "main.py": "import os; import flask\napp = flask.Flask(__name__)\n" });
    await h.deploy({ "app/main.py": "from fastapi import FastAPI\napp = FastAPI()\n", "requirements.txt": "fastapi\n" });
    await h.deploy({ "server.ts": SERVER_TS });
    const [flask, fastapi, node] = h.aws.startInputs;
    expect(flask?.appLang).toBe("python");
    expect(flask?.appFrameworks).toEqual(["flask"]);
    expect(fastapi?.appFrameworks).toEqual(["fastapi"]);
    expect(node?.appLang).toBe("node");
    expect(node?.appFrameworks).toBeUndefined();
  });

  test("a pyproject.toml-only Python release gets its pip requirements as .easier-requirements.txt in the build's archive, and nowhere else", async () => {
    const h = await harness();
    const { res, body } = await h.deploy({
      "main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
      "pyproject.toml": '[project]\nname = "x"\ndependencies = ["fastapi[standard]>=0.115"]\n[tool.poetry.dependencies]\nrequests = "^2.31"\n',
      // An upload can't smuggle its own copy in: the builder only ever reads the generated one.
      ".easier-requirements.txt": "evil-package\n",
    });
    expect(res.status).toBeLessThan(300);
    const archive = extractZip(h.aws.uploads.get(LambdaRuntime.buildSourceKey(h.appId, body["release"].id))!);
    const generated = new TextDecoder().decode(archive[".easier-requirements.txt"]);
    expect(generated).toContain("fastapi[standard]>=0.115");
    expect(generated).toContain("requests>=2.31,<3");
    expect(generated).not.toContain("evil-package");
    expect(h.aws.startInputs.at(-1)?.appLang).toBe("python");
    // The release's own files (what is stored and served) never include the generated file.
    expect(Object.keys(archive).sort()).toEqual([".easier-requirements.txt", "main.py", "pyproject.toml"]);
  });

  test("no generated file for a release with a requirements.txt, a Node release, or a pyproject.toml with no dependencies", async () => {
    const h = await harness();
    const archiveOf = async (files: Record<string, string>) => {
      const { body } = await h.deploy(files);
      return extractZip(h.aws.uploads.get(LambdaRuntime.buildSourceKey(h.appId, body["release"].id))!);
    };
    const py = "from fastapi import FastAPI\napp = FastAPI()\n";
    expect(await archiveOf({ "main.py": py, "requirements.txt": "fastapi\n", "pyproject.toml": '[project]\ndependencies = ["flask"]\n' })).not.toHaveProperty([".easier-requirements.txt"]);
    expect(await archiveOf({ "main.py": py, "pyproject.toml": "[tool.ruff]\n" })).not.toHaveProperty([".easier-requirements.txt"]);
    expect(await archiveOf({ "server.ts": SERVER_TS, "pyproject.toml": '[project]\ndependencies = ["flask"]\n' })).not.toHaveProperty([".easier-requirements.txt"]);
  });

  test("a dependency the builder can't install from is refused at deploy time (422), before any build or release", async () => {
    const h = await harness();
    const before = h.aws.startInputs.length;
    const { res, body } = await h.deploy({
      "main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
      "pyproject.toml": '[project]\ndependencies = ["helpers"]\n[tool.uv.sources]\nhelpers = { path = "libs/helpers" }\n',
    });
    expect(res.status).toBe(422);
    expect(JSON.stringify(body)).toContain("isn't in the deploy");
    expect(JSON.stringify(body)).toContain("requirements.txt");
    expect(h.aws.startInputs).toHaveLength(before);
    expect(h.aws.uploads.size).toBe(0);
    // The same project with the folder in the deploy is built.
    const ok = await h.deploy({
      "main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
      "pyproject.toml": '[project]\ndependencies = ["helpers"]\n[tool.uv.sources]\nhelpers = { path = "libs/helpers" }\n',
      "libs/helpers/pyproject.toml": '[project]\nname = "helpers"\n',
    });
    expect(ok.res.status).toBeLessThan(300);
    const archive = extractZip(h.aws.uploads.get(LambdaRuntime.buildSourceKey(h.appId, ok.body["release"].id))!);
    expect(new TextDecoder().decode(archive[".easier-requirements.txt"])).toContain("./libs/helpers");
  });

  test("activation events go to the outbox in the activation transaction, not through broadcast()", async () => {
    const h = await harness();
    const hub = new IapSseHub(h.store.db);
    hub.broadcast = () => {
      throw new Error("broadcast() must not be used for activations");
    };
    const runtime = new LambdaRuntime(h.store, hub, h.aws, h.config);
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    h.aws.finish(body["release"].id, "SUCCEEDED");
    await h.reconcile(runtime);

    expect((await h.app()).active_release_id).toBe(body["release"].id);
    const types = (await h.outbox()).map((e) => e["type"]);
    expect(types).toEqual(expect.arrayContaining(["route.upsert", "acl.upsert", "app.secrets"]));
  });

  test("a rollout never changes what is served before its activation commits", async () => {
    const h = await harness();
    await h.deployLive({ "server.ts": SERVER_TS });
    const v1 = (await h.app()).lambda_arn;

    const { body } = await h.deploy({ "server.ts": `${SERVER_TS}// v2\n` });
    const started = deferred();
    const gate = deferred();
    h.aws.deployHook = async () => {
      started.resolve();
      await gate.promise;
    };
    h.aws.finish(body["release"].id, "SUCCEEDED");
    await h.runtime.tick();
    await started.promise; // $LATEST already has the v2 image
    expect((await h.app()).lambda_arn).toBe(v1);

    gate.resolve();
    await h.runtime.idle();
    expect((await h.app()).lambda_arn).toMatch(/:2$/);
    expect(h.aws.versions.get((await h.app()).lambda_arn)!.imageUri).toContain(body["release"].id);
  });

  test("a failed build leaves the live release alone and reports why", async () => {
    const h = await harness();
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    h.aws.finish(body["release"].id, "FAILED", "BUILD phase failed: exit status 1");
    await Promise.all([h.reconcile(), h.reconcile()]);

    expect(h.aws.deploys).toHaveLength(0);
    expect((await h.app()).active_release_id).toBe("");
    expect((await h.status())["build"]).toMatchObject({ status: "failed", error: "BUILD phase failed: exit status 1" });
    expect(await h.auditCount("app.build.failed")).toBe(1);
  });

  test("a failed Lambda rollout fails the build without leaking secret values", async () => {
    const h = await harness();
    const pem =
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----";
    await h.store.appConfig.setSecrets(await h.app(), await h.alice(), {
      DB_PASSWORD: 'p"a\\ss-very-secret',
      KEY: pem,
    });
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    h.aws.deployHook = async () => {
      throw new Error(`InvalidParameterValueException: ${JSON.stringify({ a: 'p"a\\ss-very-secret', b: pem })}`);
    };
    h.aws.finish(body["release"].id, "SUCCEEDED");
    await h.reconcile();

    const build = (await h.status())["build"];
    expect(build.status).toBe("failed");
    expect(build.error).toContain("Deploying to AWS Lambda failed");
    expect(build.error).not.toContain("very-secret");
    expect(build.error).not.toContain("MIIEvQ");
    expect((await h.app()).lambda_arn).toBe("");
  });

  test("builds stuck longer than the timeout are failed and stopped", async () => {
    const h = await harness();
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    await h.store.db.run(
      "UPDATE release_builds SET created_at = ? WHERE release_id = ?",
      new Date(Date.now() - 31 * 60_000).toISOString(),
      body["release"].id,
    );
    await h.reconcile();
    expect((await h.status())["build"]).toMatchObject({ status: "failed", error: "Build timed out after 30 minutes" });
    expect(h.aws.stopped).toEqual([h.aws.buildId(body["release"].id)]);
  });

  test("a deploying build is never timed out while another task holds the function lease", async () => {
    const h = await harness();
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    h.aws.finish(body["release"].id, "SUCCEEDED");
    await h.store.builds.markImageReady(body["release"].id, `${ECR}:x`);
    await h.store.lambdaFunctions.ensure(h.appId);
    await h.store.lambdaFunctions.acquireLease(h.appId, "other-task", Date.now(), 60_000);
    await h.store.db.run("UPDATE release_builds SET updated_at = ?", new Date(Date.now() - 31 * 60_000).toISOString());

    await h.reconcile();
    expect((await h.store.builds.get(body["release"].id))!.status).toBe("deploying");

    await h.store.lambdaFunctions.releaseLease(h.appId, "other-task");
    await h.reconcile();
    expect((await h.store.builds.get(body["release"].id))!.status).toBe("failed");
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
    await started.promise;
    await h.reconcile(other);
    expect(h.aws.deploys).toHaveLength(1);
    expect((await h.app()).active_release_id).toBe("");

    gate.resolve();
    await h.runtime.idle();
    await Promise.all([h.reconcile(), h.reconcile(other)]);
    expect(h.aws.deploys).toHaveLength(1);
    expect(h.aws.versions.size).toBe(1);
    expect(await h.auditCount("app.deployed")).toBe(1);
  });

  test("a worker that lost its lease aborts before its next AWS write and never changes what is served", async () => {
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
    const served = (await h.app()).lambda_arn;
    expect(served).toMatch(/:1$/);

    gate.resolve();
    await h.runtime.idle();
    expect(h.aws.deploys).toHaveLength(2); // the stale worker had updated $LATEST before stalling
    expect(h.aws.versions.size).toBe(1); // but never published
    expect((await h.app()).lambda_arn).toBe(served);
    expect(await h.auditCount("app.deployed")).toBe(1);
    expect((await h.store.builds.get(body["release"].id))!.status).toBe("succeeded");
  });

  test("a worker whose lease renewal fails stops at its next AWS write without failing the build", async () => {
    const h = await harness();
    const runtime = new LambdaRuntime(h.store, h.sse, h.aws, h.config, { leaseMs: 1_500 });
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    h.aws.deployHook = async () => {
      // Another task took over; the heartbeat (every second here) finds out before the publish.
      await h.store.db.run(
        "UPDATE lambda_functions SET lease_owner = 'someone-else', lease_until = ?",
        Date.now() + 60_000,
      );
      await Bun.sleep(1_100);
    };
    h.aws.finish(body["release"].id, "SUCCEEDED");
    await h.reconcile(runtime);
    expect(h.aws.versions.size).toBe(0);
    expect((await h.store.builds.get(body["release"].id))!.status).toBe("deploying");
    expect((await h.app()).lambda_arn).toBe("");
  });

  test("one build in flight per app: a newer deploy supersedes and stops the older build", async () => {
    const h = await harness();
    const first = await h.deploy({ "server.ts": SERVER_TS });
    const second = await h.deploy({ "server.ts": `${SERVER_TS}// v2\n` });
    expect((await h.store.builds.get(first.body["release"].id))!).toMatchObject({
      status: "failed",
      error: `Superseded by release #${second.body["release"].seq_num}`,
    });
    expect(h.aws.stopped).toEqual([h.aws.buildId(first.body["release"].id)]);

    h.aws.finish(first.body["release"].id, "SUCCEEDED");
    h.aws.finish(second.body["release"].id, "SUCCEEDED");
    await h.reconcile();
    expect(h.aws.deploys.map((d) => d.imageUri)).toEqual([`${ECR}:${h.appId}-${second.body["release"].id}`]);
  });

  test("a build that lost the race to a newer deploy while starting is stopped right away", async () => {
    const h = await harness();
    let newer: Record<string, any> | null = null;
    h.aws.startHook = async () => {
      h.aws.startHook = null;
      newer = (await h.deploy({ "server.ts": `${SERVER_TS}// newer\n` })).body;
    };
    const older = await h.deploy({ "server.ts": SERVER_TS });
    expect(older.res.status).toBe(202);
    expect(older.body["build"].status).toBe("failed");
    expect(h.aws.stopped).toEqual([h.aws.buildId(older.body["release"].id)]);
    expect((await h.store.builds.get(newer!["release"].id))!.status).toBe("building");
  });

  test("a static deploy supersedes and stops a server build in flight", async () => {
    const h = await harness();
    const server = await h.deploy({ "server.ts": SERVER_TS });
    await h.deploy({ "index.html": "<h1>static</h1>" });
    expect(h.aws.stopped).toEqual([h.aws.buildId(server.body["release"].id)]);
  });

  test("apps using SQLite in any form are refused with 422 persistent_storage_unavailable", async () => {
    const h = await harness();
    const cases: Array<Record<string, string>> = [
      { "server.ts": `import { Database } from "bun:sqlite";\n` },
      { "server.js": `import { DatabaseSync } from "node:sqlite";\n` },
      { "server.js": "", "package.json": '{"dependencies":{"better-sqlite3":"^11"}}' },
      { "server.ts": `import { createClient } from "@libsql/client";\n` },
      { "app.py": "import sqlite3\n" },
    ];
    for (const files of cases) {
      const { res, body } = await h.deploy(files);
      expect(res.status).toBe(422);
      expect(body["error"]).toBe("persistent_storage_unavailable");
      expect(body["message"]).toContain("ECS with persistent storage soon");
    }
    expect(await h.store.releases.list(h.appId)).toHaveLength(0);
    expect(h.aws.uploads.size).toBe(0);
  });

  test("the allowlist decides who may deploy server apps: listed owners, `*` for everyone, nobody when empty", async () => {
    const serverApp = { "server.ts": "Bun.serve({ fetch: () => new Response('hi') })" };
    for (const allowlist of [undefined, "", " , ", "smoke@smoke.invalid, Bob@acme.com"]) {
      const h = await harness({ allowlist }); // the app is owned by alice@acme.com
      const { res, body } = await h.deploy(serverApp);
      expect(res.status).toBe(422);
      expect(body["error"]).toBe("dynamic_runtime_unavailable");
      expect(h.aws.uploads.size).toBe(0);
      // Static deploys are unaffected.
      expect((await h.deploy({ "index.html": "<p>static</p>" })).res.status).toBe(200);
    }
    for (const allowlist of ["Alice@acme.com", "*", "bob@acme.com,*"]) {
      const h = await harness({ allowlist });
      expect((await h.deploy(serverApp)).res.status).toBe(202);
    }
  });

  test("a build that can't be started fails the deploy and discards the release", async () => {
    const h = await harness();
    h.aws.failStart = true;
    const { res, body } = await h.deploy({ "server.ts": SERVER_TS });
    expect(res.status).toBe(502);
    expect(body["error"]).toBe("build_start_failed");
    expect(await h.store.releases.list(h.appId)).toHaveLength(0);
  });

  test("secret and config changes publish a new version without losing concurrent changes", async () => {
    const h = await harness();
    await h.deployLive({ "server.ts": SERVER_TS });
    const v1 = (await h.app()).lambda_arn;

    const res = await h.api("POST", `/v1/apps/${h.appId}/secrets`, { secrets: { STRIPE_KEY: "sk-one" } });
    expect(res.status).toBe(200);
    expect((await h.status())["runtime_sync"]).toEqual({ pending: true, error: null });

    // Another change lands while the version with the first one is being published.
    const alice = await h.alice();
    h.aws.deployHook = async () => {
      h.aws.deployHook = null;
      await h.store.appConfig.setSecrets(await h.app(), alice, { OTHER_KEY: "two" });
    };
    await h.reconcile();
    expect(h.aws.versions.get((await h.app()).lambda_arn)!.environment["STRIPE_KEY"]).toBe("sk-one");
    expect((await h.app()).lambda_arn).not.toBe(v1);
    expect((await h.status())["runtime_sync"].pending).toBe(true);

    await h.reconcile();
    const served = h.aws.versions.get((await h.app()).lambda_arn)!;
    expect(served.environment).toMatchObject({ STRIPE_KEY: "sk-one", OTHER_KEY: "two" });
    expect(served.environment["EASIER_REDACT_KEYS"]).toBe("OTHER_KEY,STRIPE_KEY");
    expect(served.imageUri).toBe(h.aws.versions.get(v1)!.imageUri);
    expect((await h.status())["runtime_sync"]).toEqual({ pending: false, error: null });
    const routes = (await h.outbox()).filter((e) => e["type"] === "route.upsert");
    expect(routes.at(-1)!["route"].lambda_arn).toBe((await h.app()).lambda_arn);

    await h.reconcile();
    expect(h.aws.deploys).toHaveLength(3);
  });

  test("a server release's new .env.schema lets set_app_config accept a key only once its build succeeded, and the value reaches the function", async () => {
    const h = await harness();
    const set = async (vars: Record<string, string>) => {
      const res = await h.api("PUT", `/v1/apps/${h.appId}/config`, { vars });
      return { res, body: (await res.json()) as Record<string, any> };
    };
    const schema = "# @sensitive=false\nGREETING=\n";

    const { res, body } = await h.deploy({ "server.ts": SERVER_TS, ".env.schema": schema });
    expect(res.status).toBe(202);
    const releaseId = body["release"].id as string;

    // The release is still building, so its schema isn't the app's yet: GREETING is undeclared and refused again.
    const early = await set({ GREETING: "Hello from config" });
    expect(early.res.status).toBe(403);
    expect(early.body["error"]).toBe("sensitive_keys_require_human_channel");
    expect(early.body["undeclared_keys"]).toEqual(["GREETING"]);
    expect(early.body["message"]).toContain("new .env.schema takes effect only then");
    await h.reconcile(); // still building
    expect((await h.app()).active_release_id).toBe("");
    expect((await set({ GREETING: "again" })).res.status).toBe(403);

    // The build succeeds and the release goes live (markActive stores its schema).
    h.aws.finish(releaseId, "SUCCEEDED");
    await h.reconcile();
    expect((await h.app()).active_release_id).toBe(releaseId);
    const deploysBefore = h.aws.deploys.length;

    const ok = await set({ GREETING: "Hello from config" });
    expect(ok.res.status).toBe(200);
    expect(ok.body["updated_keys"]).toEqual(["GREETING"]);
    expect((await h.status())["runtime_sync"]).toEqual({ pending: true, error: null });

    // The env-generation resync republishes the function with the value in its environment.
    await h.reconcile();
    expect(h.aws.deploys.length).toBe(deploysBefore + 1);
    expect(h.aws.versions.get((await h.app()).lambda_arn)!.environment["GREETING"]).toBe("Hello from config");
    expect((await h.status())["runtime_sync"]).toEqual({ pending: false, error: null });
  });

  test("secret and config changes the function's environment can't hold are refused before being stored", async () => {
    const h = await harness();
    await h.deployLive({
      "server.ts": SERVER_TS,
      ".env.schema": ["# @defaultSensitive=true", "# ---", "# @type=string @sensitive=false", "HUGE="].join("\n"),
    });

    const big = await h.api("POST", `/v1/apps/${h.appId}/secrets`, { secrets: { BIG: "x".repeat(5_000) } });
    expect(big.status).toBe(413);
    const body = (await big.json()) as { error: string; message: string };
    expect(body.error).toBe("lambda_environment_too_large");
    expect(body.message).not.toContain("xxxx");
    expect((await h.store.documents.read(ControlDocs.appSecrets(h.appId)))["BIG"]).toBeUndefined();

    const config = await h.api("PUT", `/v1/apps/${h.appId}/config`, { vars: { HUGE: "y".repeat(5_000) } });
    expect(config.status).toBe(413);
    expect((await h.app()).env_config_json).not.toContain("HUGE");
  });

  test("a failed environment update is retried later and surfaced in the status", async () => {
    const h = await harness();
    await h.deployLive({ "server.ts": SERVER_TS });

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

  test("rolling back to a server release switches to its version instantly; without one it is republished", async () => {
    const h = await harness();
    const v1 = await h.deployLive({ "server.ts": SERVER_TS });
    const v1Arn = (await h.app()).lambda_arn;
    const v2 = await h.deployLive({ "server.ts": `${SERVER_TS}// v2\n` });
    const v2Arn = (await h.app()).lambda_arn;
    expect(v2Arn).not.toBe(v1Arn);
    const v3 = await h.deploy({ "server.ts": `${SERVER_TS}// v3\n` }); // still building

    const res = await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: v1 });
    expect(res.status).toBe(200);
    expect((await h.app()).lambda_arn).toBe(v1Arn); // in the activation transaction, no AWS call
    await h.reconcile();
    expect(h.aws.deploys).toHaveLength(2);
    // The rollback ended (and stopped) the build in flight, which isn't shown as a failed build.
    expect(h.aws.stopped).toEqual([h.aws.buildId(v3.body["release"].id)]);
    expect((await h.store.builds.get(v3.body["release"].id))!.status).toBe("failed");
    expect((await h.status())["build"]).toBeNull();

    // A release whose version is unknown is republished from its image, then swapped in.
    await h.store.db.run("UPDATE release_builds SET version_arn = '' WHERE release_id = ?", v2);
    await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: v2 });
    expect((await h.app()).lambda_arn).toBe(v1Arn);
    await h.reconcile();
    const served = (await h.app()).lambda_arn;
    expect(h.aws.versions.get(served)!.imageUri).toBe(`${ECR}:${h.appId}-${v2}`);

    // A server release without any image is refused.
    await h.store.db.run("DELETE FROM release_builds WHERE release_id = ?", v1);
    const refused = await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: v1 });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toBe("release_not_built");
  });

  test("a rollback during a re-sync wins: the stale version is never swapped in", async () => {
    const h = await harness();
    const v1 = await h.deployLive({ "server.ts": SERVER_TS });
    const v1Arn = (await h.app()).lambda_arn;
    await h.deployLive({ "server.ts": `${SERVER_TS}// v2\n` });

    await h.store.lambdaFunctions.bumpEnvGeneration(h.appId);
    const started = deferred();
    const gate = deferred();
    h.aws.deployHook = async () => {
      started.resolve();
      await gate.promise;
    };
    await h.runtime.tick();
    await started.promise; // republishing v2 with the new config
    await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: v1 });
    gate.resolve();
    await h.runtime.idle();
    expect((await h.app()).active_release_id).toBe(v1);
    expect(h.aws.versions.get((await h.app()).lambda_arn)!.imageUri).toBe(`${ECR}:${h.appId}-${v1}`);
    expect((await h.app()).lambda_arn).toBe(v1Arn);
  });

  test("the log tail ends at the failed phase, without CodeBuild's bookkeeping after it", async () => {
    const h = await harness();
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    const releaseId = body["release"].id as string;
    h.aws.logs.set(h.aws.buildId(releaseId), [
      ...Array.from({ length: 60 }, (_, i) => `#12 0.${i} step ${i}`),
      "#12 0.425 error: easier-this-package-does-not-exist-404@9.9.9 failed to resolve",
      "[Container] 2026/12/10 12:57:58.785004 Command did not exit successfully docker build exit status 1",
      "[Container] 2026/12/10 12:57:58.789641 Phase complete: BUILD State: FAILED",
      "[Container] 2026/12/10 12:57:58.826965 Entering phase POST_BUILD",
      "[Container] 2026/12/10 12:57:58.902812 Phase complete: UPLOAD_ARTIFACTS State: SUCCEEDED",
    ]);
    h.aws.finish(releaseId, "FAILED", "BUILD phase failed: exit status 1");
    await h.reconcile();

    const lines = ((await h.status())["build"].log_tail as string).split("\n");
    expect(lines).toHaveLength(50);
    expect(lines.at(-1)).toContain("Phase complete: BUILD State: FAILED");
    expect(lines.at(-3)).toContain("failed to resolve");
    expect(lines.join("\n")).not.toContain("UPLOAD_ARTIFACTS");
  });

  test("a failed build exposes the redacted, capped end of its log", async () => {
    const h = await harness();
    await h.store.appConfig.setSecrets(await h.app(), await h.alice(), { NPM_TOKEN: "npm_supersecret_123" });
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    const releaseId = body["release"].id as string;
    h.aws.logs.set(h.aws.buildId(releaseId), [
      ...Array.from({ length: 48 }, (_, i) => `step ${i} ${"x".repeat(1_500)}`),
      "npm ERR! 401 Unauthorized: token npm_supersecret_123",
      "npm ERR! A complete log of this run can be found in /root/.npm/_logs",
    ]);
    h.aws.finish(releaseId, "FAILED", "BUILD phase failed: exit status 1");
    await h.reconcile();

    const build = (await h.status())["build"];
    expect(build.status).toBe("failed");
    expect(build.log_tail).toContain("npm ERR! 401 Unauthorized: token ***");
    expect(build.log_tail).not.toContain("npm_supersecret_123");
    expect(build.log_tail.endsWith("/root/.npm/_logs")).toBe(true);
    expect(Buffer.byteLength(build.log_tail)).toBeLessThanOrEqual(8 * 1024);
    expect(build.log_tail).not.toContain("x".repeat(1_001));

    // Build logs can quote source, so a viewer of the shared app sees the failure without the log.
    await h.api("PUT", `/v1/apps/${h.appId}/shares`, { grant: { email: "bob@acme.com", role: "user" } });
    const bobLogin = await h.handle(
      new Request(`${BASE}/v1/auth/login`, { method: "POST", body: JSON.stringify({ email: "bob@acme.com" }) }),
    );
    const bobToken = ((await bobLogin.json()) as { token: string }).token;
    const bobStatus = await h.handle(
      new Request(`${BASE}/v1/apps/${h.appId}/status`, { headers: { Authorization: `Bearer ${bobToken}` } }),
    );
    expect(bobStatus.status).toBe(200);
    const bobBuild = ((await bobStatus.json()) as Record<string, any>)["build"];
    expect(bobBuild.status).toBe("failed");
    expect(bobBuild.log_tail).toBeNull();

    const buildAs = async (email: string) => {
      const login = await h.handle(
        new Request(`${BASE}/v1/auth/login`, { method: "POST", body: JSON.stringify({ email }) }),
      );
      const token = ((await login.json()) as { token: string }).token;
      const res = await h.handle(
        new Request(`${BASE}/v1/apps/${h.appId}/status`, { headers: { Authorization: `Bearer ${token}` } }),
      );
      expect(res.status).toBe(200);
      return ((await res.json()) as Record<string, any>)["build"];
    };
    // Viewers through org-wide and public visibility don't get it either.
    await h.api("PUT", `/v1/apps/${h.appId}/shares`, { visibility: "org" });
    expect(await buildAs("carol@acme.com")).toMatchObject({ status: "failed", log_tail: null });
    await h.store.abuse.approvePublicSharing("alice@acme.com", "ops@easier.test", "test");
    await h.api("PUT", `/v1/apps/${h.appId}/shares`, { visibility: "public" });
    expect(await buildAs("dave@elsewhere.org")).toMatchObject({ status: "failed", log_tail: null });
    // Editors do.
    await h.api("PUT", `/v1/apps/${h.appId}/shares`, { grant: { email: "erin@elsewhere.org", role: "editor" } });
    expect((await buildAs("erin@elsewhere.org")).log_tail).toBe(build.log_tail);
  });

  test("a concurrent change to the function during a rollout is retried, not a build failure", async () => {
    const h = await harness();
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    h.aws.deployHook = async () => {
      h.aws.deployHook = null;
      throw new ConcurrentChange();
    };
    h.aws.finish(body["release"].id, "SUCCEEDED");
    await h.reconcile();
    const backingOff = (await h.store.builds.get(body["release"].id))!;
    expect(backingOff).toMatchObject({ status: "deploying", deploy_attempts: 1 });
    expect(backingOff.next_attempt_at).toBeGreaterThan(Date.now() + 5_000);
    expect(h.aws.versions.size).toBe(0);
    expect(await h.auditCount("app.build.failed")).toBe(0);

    await h.reconcile(); // still backing off: no new rollout
    expect(h.aws.deploys).toHaveLength(1);
    await h.store.db.run("UPDATE release_builds SET next_attempt_at = 0");
    await h.reconcile();
    expect((await h.store.builds.get(body["release"].id))!.status).toBe("succeeded");
    expect((await h.app()).active_release_id).toBe(body["release"].id);
  });

  test("a build whose rollouts keep hitting concurrent changes fails after 5 attempts with a fixed message", async () => {
    const h = await harness();
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    h.aws.deployHook = async () => {
      throw new ConcurrentChange();
    };
    h.aws.finish(body["release"].id, "SUCCEEDED");
    for (let attempt = 1; attempt <= 5; attempt++) {
      await h.store.db.run("UPDATE release_builds SET next_attempt_at = 0");
      await h.reconcile();
    }
    expect(h.aws.deploys).toHaveLength(5);
    expect((await h.store.builds.get(body["release"].id))!).toMatchObject({
      status: "failed",
      error: "the function was changed concurrently; deploy again",
    });
    expect((await h.app()).active_release_id).toBe("");
  });

  test("a config sync that keeps failing backs off, capped at 10 minutes", async () => {
    const h = await harness();
    await h.deployLive({ "server.ts": SERVER_TS });
    h.aws.deployHook = async () => {
      throw new ConcurrentChange();
    };
    const delays: number[] = [];
    for (let attempt = 1; attempt <= 8; attempt++) {
      await h.store.lambdaFunctions.bumpEnvGeneration(h.appId);
      await h.store.db.run("UPDATE lambda_functions SET retry_at = 0");
      const before = Date.now();
      await h.reconcile();
      delays.push((await h.store.lambdaFunctions.get(h.appId))!.retry_at - before);
    }
    expect(delays[0]).toBeGreaterThanOrEqual(9_000);
    expect(delays[1]).toBeGreaterThan(delays[0]!);
    expect(Math.max(...delays)).toBeLessThanOrEqual(10 * 60_000 + 1_000);
    expect(delays.at(-1)).toBeGreaterThanOrEqual(10 * 60_000 - 1_000);
  });

  test("an empty failed-build log is read again on a later pass before the failure is recorded", async () => {
    const h = await harness();
    const runtime = new LambdaRuntime(h.store, h.sse, h.aws, h.config, { logRetryDelayMs: 60_000 });
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    const releaseId = body["release"].id as string;
    h.aws.finish(releaseId, "FAILED", "BUILD phase failed: exit status 1");

    await h.reconcile(runtime);
    expect((await h.store.builds.get(releaseId))!.status).toBe("building"); // log not delivered yet
    h.aws.logs.set(h.aws.buildId(releaseId), ["error: Cannot find module 'express'"]);
    await h.reconcile(runtime);
    expect((await h.status())["build"]).toMatchObject({
      status: "failed",
      log_tail: "error: Cannot find module 'express'",
    });

    // A log that stays empty doesn't hold the failure back beyond the retry.
    const second = await h.deploy({ "server.ts": `${SERVER_TS}// v2\n` });
    h.aws.finish(second.body["release"].id, "FAILED", "BUILD phase failed");
    await h.reconcile(); // defers once
    expect((await h.status())["build"]).toMatchObject({ status: "building" });
    await h.reconcile(); // logRetryDelayMs: 0, so the retry is due
    expect((await h.status())["build"]).toMatchObject({ status: "failed", log_tail: null });
  });

  test("secrets are redacted from the build log before lines are truncated", async () => {
    const h = await harness();
    const secret = "tok_" + "s".repeat(46); // 50 characters
    await h.store.appConfig.setSecrets(await h.app(), await h.alice(), { API_TOKEN: secret });
    const { body } = await h.deploy({ "server.ts": SERVER_TS });
    const releaseId = body["release"].id as string;
    // The secret straddles the 1,000-character cut of its line.
    h.aws.logs.set(h.aws.buildId(releaseId), [`${"x".repeat(980)}${secret} trailing`]);
    h.aws.finish(releaseId, "FAILED", "BUILD phase failed");
    await h.reconcile();
    const logTail = (await h.status())["build"].log_tail as string;
    expect(logTail).toBe(`${"x".repeat(980)}*** trailing`);
    expect(logTail).not.toContain("tok_ssss");
  });

  test("rollback notifications are committed with the rollback, not broadcast after it", async () => {
    const h = await harness();
    const v1 = await h.deployLive({ "server.ts": SERVER_TS });
    const v1Arn = (await h.app()).lambda_arn;
    await h.deployLive({ "server.ts": `${SERVER_TS}// v2\n` });
    h.sse.broadcast = () => {
      throw new Error("broadcast() must not be used for rollbacks");
    };
    const before = (await h.outbox()).length;
    const res = await h.api("POST", `/v1/apps/${h.appId}/rollback`, { release_id: v1 });
    expect(res.status).toBe(200);
    const events = (await h.outbox()).slice(before);
    // The ACL first: a route is never served with an ACL older than it.
    expect(events.map((e) => e["type"])).toEqual(["acl.upsert", "route.upsert", "app.secrets"]);
    expect(events[1]!["route"]).toMatchObject({ active_release_id: v1, lambda_arn: v1Arn });
  });

  test("a build from GitHub goes live only while its fence holds: an unlink while it builds keeps it out", async () => {
    const h = await harness();
    const alice = await h.alice();
    const link = await h.store.github.setLink(
      { appId: h.appId, installationId: 1, repoId: 2, fullName: "acme/x", branch: "main", linkedBy: alice.id },
      alice.email,
    );
    const fence = {
      kind: "github_branch" as const,
      appId: h.appId,
      linkId: link.linkId,
      seq: (await h.store.github.claimBranchDeploy(h.appId, link.linkId))!,
    };
    process.env["EASIER_DYNAMIC_RUNTIME_ALLOWLIST"] = "*";
    const deploys = createDeployPipeline(h.store, h.sse, h.runtime);
    delete process.env["EASIER_DYNAMIC_RUNTIME_ALLOWLIST"];
    const files = { "server.ts": new TextEncoder().encode(SERVER_TS) };

    const first = await deploys.publish(await h.app(), alice, "git", files, { fence });
    h.aws.finish(first.release.id, "SUCCEEDED");
    await h.reconcile();
    expect((await h.app()).active_release_id).toBe(first.release.id);

    const second = await deploys.publish(await h.app(), alice, "git", files, { fence });
    await h.store.github.unlink(h.appId, alice.email, "human", "test");
    h.aws.finish(second.release.id, "SUCCEEDED");
    await h.reconcile();
    expect((await h.app()).active_release_id).toBe(first.release.id);
    expect((await h.store.builds.get(second.release.id))!.status).toBe("failed");
    const failed = (await h.store.audit.listAppLogs(h.appId, 200)).find((e) => e.event_type === "app.build.failed")!;
    expect(failed.message).toContain("Not activated");
    // Nothing was rolled out for it.
    expect(h.aws.deploys).toHaveLength(1);
  });

  test("a build from GitHub replaced by a newer claim during its rollout doesn't activate", async () => {
    const h = await harness();
    const alice = await h.alice();
    const link = await h.store.github.setLink(
      { appId: h.appId, installationId: 1, repoId: 2, fullName: "acme/x", branch: "main", linkedBy: alice.id },
      alice.email,
    );
    const seq = (await h.store.github.claimBranchDeploy(h.appId, link.linkId))!;
    process.env["EASIER_DYNAMIC_RUNTIME_ALLOWLIST"] = "*";
    const deploys = createDeployPipeline(h.store, h.sse, h.runtime);
    delete process.env["EASIER_DYNAMIC_RUNTIME_ALLOWLIST"];
    const { release } = await deploys.publish(
      await h.app(),
      alice,
      "git",
      { "server.ts": new TextEncoder().encode(SERVER_TS) },
      { fence: { kind: "github_branch", appId: h.appId, linkId: link.linkId, seq } },
    );
    // Another control plane's job claims while this version is being published.
    const deployFunction = h.aws.deployFunction.bind(h.aws);
    h.aws.deployFunction = async (spec, fence) => {
      await h.store.github.claimBranchDeploy(h.appId, link.linkId);
      return deployFunction(spec, fence);
    };
    h.aws.finish(release.id, "SUCCEEDED");
    await h.reconcile();
    expect((await h.app()).active_release_id).toBe("");
    expect((await h.app()).lambda_arn ?? "").toBe("");
    expect((await h.store.builds.get(release.id))!.status).toBe("failed");
  });

  test("a static release stops routing to the function", async () => {
    const h = await harness();
    await h.deployLive({ "server.ts": SERVER_TS });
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
      { SHARED: "secret", AWS_LWA_READINESS_CHECK_PATH: "/health", LAMBDA_TASK_ROOT: "/x", EASIER_REDACT_KEYS: "x" },
    );
    expect(env).toEqual({
      MODE: "prod",
      SHARED: "secret",
      AWS_LWA_READINESS_CHECK_PATH: "/health",
      PORT: "8080",
      EASIER_APP_ID: "app_1",
      EASIER_REDACT_KEYS: "AWS_LWA_READINESS_CHECK_PATH,SHARED",
    });
  });

  test("measures the 4 KB limit on the serialized map, with a message that never quotes values", () => {
    // 3,900 raw bytes fit, but JSON-escaping the quotes takes it over the limit.
    const quoted = '"'.repeat(3_900);
    let err: unknown;
    try {
      lambdaEnvironment("app_1", {}, { QUOTED: quoted });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).status).toBe(413);
    expect((err as DomainError).message).not.toContain('""');
    expect(() => lambdaEnvironment("app_1", {}, { OK: "x".repeat(3_000) })).not.toThrow();
  });
});

describe("redact", () => {
  test("removes raw, JSON-escaped, base64 and per-line forms of multi-line and quoted secrets", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----";
    const jsonKey = '{"type":"service_account","private_key":"abc\\ndef"}';
    const text = [
      `raw=${pem}`,
      `json=${JSON.stringify({ pem, jsonKey })}`,
      `b64=${Buffer.from(pem).toString("base64")}`,
      "line=MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
    ].join(" | ");
    const out = redact(text, [pem, jsonKey]);
    expect(out).not.toContain("MIIEvQ");
    expect(out).not.toContain("service_account");
    expect(out).not.toContain(Buffer.from(pem).toString("base64").slice(0, 20));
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
