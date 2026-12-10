import type { ContainerBuildStatus } from "@easier/aws-reconciler";
import { DomainError } from "./errors.ts";
import type { DeployFiles } from "./files.ts";
import type { IapSseHub } from "./sse.ts";
import {
  ControlDocs,
  makeId,
  type AppRecord,
  type BuildRecord,
  type ControlPlaneStore,
  type ReleaseRecord,
  type UserRecord,
} from "./store/index.ts";
import { createZip } from "./zip.ts";

/** Production wiring for stateless server apps on AWS Lambda (`EASIER_DYNAMIC_RUNTIME=lambda`). */
export interface LambdaRuntimeConfig {
  readonly envId: string;
  readonly region: string;
  readonly accountId: string;
  /** The data plane's EasierControlPlaneRole, assumed for every AWS call made on the environment's behalf. */
  readonly envRoleArn: string;
  readonly envExternalId: string;
  readonly buildProject: string;
  readonly ecrRepositoryUri: string;
  readonly dataBucket: string;
  readonly appBoundaryArn: string;
}

/** Null unless `EASIER_DYNAMIC_RUNTIME=lambda`; throws when that mode is requested but not fully configured. */
export function loadLambdaRuntimeConfig(env: Record<string, string | undefined>): LambdaRuntimeConfig | null {
  if (env["EASIER_DYNAMIC_RUNTIME"] !== "lambda") return null;
  const required = [
    "EASIER_DEFAULT_ENV_ID",
    "EASIER_ENV_ROLE_ARN",
    "EASIER_ENV_EXTERNAL_ID",
    "EASIER_BUILD_PROJECT",
    "EASIER_ECR_REPOSITORY_URI",
    "EASIER_S3_BUCKET",
    "EASIER_APP_BOUNDARY_ARN",
  ] as const;
  const missing = required.filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`EASIER_DYNAMIC_RUNTIME=lambda requires ${missing.join(", ")}`);
  const roleArn = env["EASIER_ENV_ROLE_ARN"]!;
  const accountId = /^arn:aws:iam::(\d{12}):role\/.+$/.exec(roleArn)?.[1];
  if (!accountId) throw new Error("EASIER_ENV_ROLE_ARN must be an IAM role ARN");
  const envId = env["EASIER_DEFAULT_ENV_ID"]!;
  if (envId === "local") throw new Error("EASIER_DYNAMIC_RUNTIME=lambda needs a real EASIER_DEFAULT_ENV_ID");
  return {
    envId,
    region: env["AWS_REGION"] || "eu-west-1",
    accountId,
    envRoleArn: roleArn,
    envExternalId: env["EASIER_ENV_EXTERNAL_ID"]!,
    buildProject: env["EASIER_BUILD_PROJECT"]!,
    ecrRepositoryUri: env["EASIER_ECR_REPOSITORY_URI"]!,
    dataBucket: env["EASIER_S3_BUCKET"]!,
    appBoundaryArn: env["EASIER_APP_BOUNDARY_ARN"]!,
  };
}

export interface FunctionSpec {
  readonly functionName: string;
  readonly roleArn: string;
  readonly imageUri: string;
  readonly memoryMb: number;
  readonly timeoutSeconds: number;
  readonly environment: Readonly<Record<string, string>>;
  readonly logGroupName: string;
}

/** The AWS operations the runtime needs, all performed as the environment role (faked in tests). */
export interface RuntimeAws {
  uploadBuildSource(key: string, body: Uint8Array): Promise<void>;
  startBuild(input: { readonly appId: string; readonly releaseId: string; readonly sourceS3Key: string }): Promise<{
    readonly buildId: string;
  }>;
  getBuilds(buildIds: readonly string[]): Promise<readonly ContainerBuildStatus[]>;
  ensureExecutionRole(input: {
    readonly roleName: string;
    readonly appId: string;
    readonly logGroupName: string;
  }): Promise<{ readonly roleArn: string }>;
  /** Creates or updates the function and waits until the change is live. */
  deployFunction(spec: FunctionSpec): Promise<{ readonly functionArn: string }>;
}

const LAMBDA_ENV_KEY = /^[A-Za-z][A-Za-z0-9_]+$/;
const LAMBDA_ENV_LIMIT_BYTES = 4 * 1024;
const MEMORY_MB: Record<string, number> = { "128mb": 128, "256mb": 256, "512mb": 512, "1gb": 1024, "2gb": 2048 };
const DEFAULT_MEMORY_MB = 512;
const FUNCTION_TIMEOUT_SECONDS = 60;

/** Keys Lambda reserves or the platform sets; the Lambda Web Adapter's own AWS_LWA_* settings stay configurable. */
function isReservedKey(key: string): boolean {
  if (key.startsWith("AWS_LWA_")) return false;
  return key.startsWith("AWS_") || key.startsWith("LAMBDA_") || key === "PORT" || key === "EASIER_APP_ID";
}

/**
 * The function's environment: config, then secrets (secrets win), then the platform's values, mirroring the IAP's
 * local runtime. Keys Lambda would reject are skipped. The Lambda Web Adapter forwards requests to $PORT.
 */
export function lambdaEnvironment(
  appId: string,
  config: Readonly<Record<string, string>>,
  secrets: Readonly<Record<string, string>>,
): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const source of [config, secrets]) {
    for (const [key, value] of Object.entries(source)) {
      if (LAMBDA_ENV_KEY.test(key) && !isReservedKey(key)) vars[key] = value;
    }
  }
  vars["PORT"] = "8080";
  vars["EASIER_APP_ID"] = appId;
  const size = Object.entries(vars).reduce((n, [k, v]) => n + Buffer.byteLength(k) + Buffer.byteLength(v), 0);
  if (size > LAMBDA_ENV_LIMIT_BYTES) {
    throw new DomainError(
      "lambda_environment_too_large",
      422,
      `Config and secrets total ${size} bytes, but AWS Lambda allows at most 4 KB of environment variables`,
    );
  }
  return vars;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Error text from AWS is shown to users and audited; make sure no secret value can ride along. */
function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 4) out = out.split(secret).join("***");
  return out.slice(0, 500);
}

export interface LambdaRuntimeOptions {
  readonly pollIntervalMs?: number;
  /** Lease on an app's function; renewed while held, so a crashed task's work resumes after this long. */
  readonly leaseMs?: number;
  /** Builds queued/building (or deploying) longer than this are failed. */
  readonly buildTimeoutMs?: number;
}

class LeaseLost extends Error {}

/**
 * Runs dynamic releases on AWS Lambda. A deploy stages the release and starts a container build; a reconcile loop in
 * every control-plane task then drives builds to completion:
 *
 * - polls running builds and claims each finished one with a conditional UPDATE (building → deploying / failed);
 * - rolls a built image out under the app's function lease (one task at a time per function), then commits
 *   build succeeded + lambda_arn + release activation in one transaction, conditional on the build still deploying
 *   (a newer deploy or a rollback supersedes it) and on the lease still being held;
 * - re-syncs functions whose config/secrets changed or whose app was rolled back to another built release.
 *
 * All state lives in the database, so any task can resume work a crashed or restarted one left behind.
 */
export class LambdaRuntime {
  private readonly pollIntervalMs: number;
  private readonly leaseMs: number;
  private readonly buildTimeoutMs: number;
  /** Per-app operations running in this process (at most one per app). */
  private readonly ops = new Map<string, Promise<void>>();
  private ticking: Promise<void> | null = null;
  private rerun = false;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly store: ControlPlaneStore,
    private readonly sse: IapSseHub,
    private readonly aws: RuntimeAws,
    private readonly config: Pick<LambdaRuntimeConfig, "envId" | "ecrRepositoryUri">,
    options: LambdaRuntimeOptions = {},
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.leaseMs = options.leaseMs ?? 90_000;
    this.buildTimeoutMs = options.buildTimeoutMs ?? 30 * 60_000;
  }

  /** Function and execution role name; within the env role's `easier-<env>-app-*` scope. */
  functionName(app: Pick<AppRecord, "short_id">): string {
    return `easier-${this.config.envId}-app-${app.short_id}`;
  }

  /** Under `_staging/`, which the builder may read and which expires after a day. */
  static buildSourceKey(appId: string, releaseId: string): string {
    return `_staging/builds/${appId}/${releaseId}.zip`;
  }

  private logGroupName(appId: string): string {
    return `/easier/${this.config.envId}/apps/${appId}`;
  }

  /** The builder tags images `<app>-<release>` in an immutable repository. */
  private imageUri(build: Pick<BuildRecord, "app_id" | "release_id">): string {
    return `${this.config.ecrRepositoryUri}:${build.app_id}-${build.release_id}`;
  }

  /** Starts the container build of a staged dynamic release. On failure the caller discards the release. */
  async startBuild(
    app: AppRecord,
    release: ReleaseRecord,
    files: DeployFiles,
    actor: UserRecord,
    actorType: "human" | "agent" | "git",
  ): Promise<BuildRecord> {
    if (app.env_id !== this.config.envId) {
      throw new DomainError("dynamic_runtime_unavailable", 422, "Server apps can't run in this app's environment yet.");
    }
    const sourceS3Key = LambdaRuntime.buildSourceKey(app.id, release.id);
    await this.store.builds.create(app.id, release.id);
    try {
      await this.aws.uploadBuildSource(sourceS3Key, createZip(files));
      const { buildId } = await this.aws.startBuild({ appId: app.id, releaseId: release.id, sourceS3Key });
      await this.store.builds.markBuilding(release, buildId);
    } catch (err) {
      console.error(`[lambda-runtime] could not start the build of ${release.id}:`, err);
      throw new DomainError("build_start_failed", 502, "Could not start the build. Try again in a moment.");
    }
    await this.store.audit.record(
      app.id,
      actor.email,
      actorType,
      "app.build.started",
      `Building release #${release.seq_num} for AWS Lambda`,
      { release_id: release.id },
    );
    return (await this.store.builds.get(release.id))!;
  }

  /** Rollback guard: a server release can only go live again from its built image. Supersedes running builds. */
  async beforeRollback(app: AppRecord, target: ReleaseRecord): Promise<void> {
    if (target.runtime_tier !== "static") {
      const build = await this.store.builds.get(target.id);
      if (build?.status !== "succeeded" || !build.image_uri) {
        throw new DomainError(
          "release_not_built",
          409,
          "That release has no container image for AWS Lambda; redeploy it instead.",
        );
      }
    }
    await this.store.builds.supersedeAll(app.id, `Superseded by rollback to release #${target.seq_num}`);
  }

  /** Asks for a reconcile pass soon (e.g. after secrets changed); a no-op unless the loop is running. */
  kick(): void {
    if (this.running) void this.tick();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  /** Stops the loop and waits up to `timeoutMs` for running work; leases left behind expire and are resumed elsewhere. */
  async stop(timeoutMs = 5_000): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await Promise.race([Promise.allSettled([this.ticking, ...this.ops.values()]), Bun.sleep(timeoutMs)]);
  }

  /** Resolves once every operation started by previous ticks has finished. */
  async idle(): Promise<void> {
    while (this.ops.size > 0) await Promise.allSettled([...this.ops.values()]);
  }

  /** One reconcile pass; concurrent calls coalesce into one extra pass. */
  tick(): Promise<void> {
    if (this.ticking) {
      this.rerun = true;
      return this.ticking;
    }
    this.ticking = (async () => {
      try {
        do {
          this.rerun = false;
          await this.tickOnce();
        } while (this.rerun);
      } finally {
        this.ticking = null;
      }
    })();
    return this.ticking;
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      await this.tick();
      this.schedule(this.pollIntervalMs);
    }, delayMs);
  }

  private async tickOnce(): Promise<void> {
    await this.step("build timeouts", () => this.expireStuckBuilds());
    await this.step("build polling", () => this.pollBuilds());
    await this.step("deploys", async () => {
      for (const build of await this.store.builds.listByStatus(["deploying"])) {
        this.launch(build.app_id, () => this.deployBuild(build.release_id));
      }
    });
    await this.step("function sync", async () => {
      for (const appId of await this.store.lambdaFunctions.dueForSync(Date.now())) {
        this.launch(appId, () => this.syncFunction(appId));
      }
    });
  }

  private async step(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      console.error(`[lambda-runtime] ${name} failed:`, err);
    }
  }

  private launch(appId: string, op: () => Promise<void>): void {
    if (this.ops.has(appId)) return;
    const run = op()
      .catch((err: unknown) => console.error(`[lambda-runtime] operation on ${appId} failed:`, err))
      .finally(() => this.ops.delete(appId));
    this.ops.set(appId, run);
  }

  private async expireStuckBuilds(): Promise<void> {
    const minutes = Math.round(this.buildTimeoutMs / 60_000);
    const cutoff = new Date(Date.now() - this.buildTimeoutMs).toISOString();
    for (const build of await this.store.builds.stuck(cutoff)) {
      await this.failBuild(build, [build.status], `Build timed out after ${minutes} minutes`);
    }
  }

  private async pollBuilds(): Promise<void> {
    const building = (await this.store.builds.listByStatus(["building"])).filter((b) => b.build_id);
    if (building.length === 0) return;
    const statuses = new Map((await this.aws.getBuilds(building.map((b) => b.build_id))).map((s) => [s.id, s]));
    for (const build of building) {
      const status = statuses.get(build.build_id);
      if (!status || status.status === "IN_PROGRESS") continue;
      if (status.status === "SUCCEEDED") {
        await this.store.builds.markImageReady(build.release_id, this.imageUri(build));
      } else {
        await this.failBuild(build, ["building"], status.reason ?? "Build failed");
      }
    }
  }

  /** Fails the build if it is still in `from`; only the task whose update matched records the audit event. */
  private async failBuild(build: BuildRecord, from: BuildRecord["status"][], reason: string): Promise<void> {
    if (!(await this.store.builds.markFailed(build.release_id, from, reason))) return;
    const release = await this.store.releases.get(build.app_id, build.release_id);
    await this.store.audit.record(
      build.app_id,
      "system",
      "system",
      "app.build.failed",
      `Build of release #${release?.seq_num ?? "?"} failed: ${reason}`,
      { release_id: build.release_id, build_id: build.build_id },
    );
  }

  private async withLease(appId: string, fn: (owner: string) => Promise<void>): Promise<void> {
    const owner = makeId("lease");
    if (!(await this.store.lambdaFunctions.acquireLease(appId, owner, Date.now(), this.leaseMs))) return;
    const heartbeat = setInterval(
      () => {
        this.store.lambdaFunctions.renewLease(appId, owner, Date.now() + this.leaseMs).then(
          (held) => held || console.warn(`[lambda-runtime] lost the function lease of ${appId}`),
          (err: unknown) => console.error(`[lambda-runtime] renewing the function lease of ${appId} failed:`, err),
        );
      },
      Math.max(1_000, Math.floor(this.leaseMs / 3)),
    );
    try {
      await fn(owner);
    } finally {
      clearInterval(heartbeat);
      await this.store.lambdaFunctions.releaseLease(appId, owner).catch((err: unknown) => {
        console.error(`[lambda-runtime] releasing the function lease of ${appId} failed:`, err);
      });
    }
  }

  /**
   * Brings the app's function to `release`'s image with the current config and secrets. Returns the env generation
   * read BEFORE the config/secrets, so a change racing this call leaves the function marked out of sync.
   */
  private async applyFunction(
    appId: string,
    release: ReleaseRecord,
    imageUri: string,
  ): Promise<{ readonly functionArn: string; readonly envGen: number }> {
    const envGen = (await this.store.lambdaFunctions.get(appId))?.env_gen ?? 0;
    const app = await this.store.apps.getById(appId);
    if (!app) throw new Error("App not found");
    const secrets = await this.store.documents.read(ControlDocs.appSecrets(appId));
    try {
      // The config the release will see once active: its own env schema with the app's current overrides.
      const config = this.store.appConfig.runtimeConfig({ ...app, env_schema_json: release.env_schema_json });
      const environment = lambdaEnvironment(appId, config, secrets);
      const memory = (JSON.parse(release.manifest_json ?? "{}") as { resources?: { memory?: string } }).resources
        ?.memory;
      const logGroupName = this.logGroupName(appId);
      const functionName = this.functionName(app);
      const { roleArn } = await this.aws.ensureExecutionRole({ roleName: functionName, appId, logGroupName });
      const { functionArn } = await this.aws.deployFunction({
        functionName,
        roleArn,
        imageUri,
        memoryMb: (memory && MEMORY_MB[memory]) || DEFAULT_MEMORY_MB,
        timeoutSeconds: FUNCTION_TIMEOUT_SECONDS,
        environment,
        logGroupName,
      });
      if (!functionArn) throw new Error("AWS Lambda returned no function ARN");
      return { functionArn, envGen };
    } catch (err) {
      throw new Error(redact(describeError(err), Object.values(secrets)));
    }
  }

  private async deployBuild(releaseId: string): Promise<void> {
    const build = await this.store.builds.get(releaseId);
    if (build?.status !== "deploying") return;
    const app = await this.store.apps.getById(build.app_id);
    if (!app || app.state === "deleted") {
      await this.failBuild(build, ["deploying"], "The app was deleted");
      return;
    }
    await this.store.lambdaFunctions.ensure(app.id);
    await this.withLease(app.id, async (owner) => {
      // Re-read under the lease: another task may have finished it, or a newer deploy superseded it.
      const current = await this.store.builds.get(releaseId);
      const release = await this.store.releases.get(app.id, releaseId);
      if (current?.status !== "deploying" || !release) return;

      let result: { readonly functionArn: string; readonly envGen: number };
      try {
        result = await this.applyFunction(app.id, release, current.image_uri);
      } catch (err) {
        // The function may be half-updated: have the sync loop restore whatever release is live.
        await this.store.lambdaFunctions.markDiverged(app.id, owner, "");
        await this.failBuild(current, ["deploying"], `Deploying to AWS Lambda failed: ${describeError(err)}`);
        return;
      }

      let activated: boolean;
      try {
        activated = await this.store.db.transaction(async (tx) => {
          if (!(await this.store.builds.markSucceeded(tx, release.id))) return false;
          if (!(await this.store.lambdaFunctions.markSynced(tx, app.id, owner, release.id, result.envGen))) {
            throw new LeaseLost();
          }
          await this.store.apps.setLambdaArn(tx, app.id, result.functionArn);
          await this.store.releases.markActive(tx, app, release);
          return true;
        });
      } catch (err) {
        // Whoever holds the lease now redeploys the build; nothing was committed.
        if (err instanceof LeaseLost) return;
        throw err;
      }
      if (!activated) {
        // Superseded while rolling out: the function runs an image that isn't live; the sync loop restores it.
        await this.store.lambdaFunctions.markDiverged(app.id, owner, release.id);
        return;
      }

      const actor = (await this.store.users.getById(release.created_by)) ?? {
        id: "system",
        email: "system",
        display_name: "system",
        org_domain: "",
        session_ver: 1,
      };
      const updated = await this.store.releases.afterActivate(app.id, release, actor, release.actor_type, "deployed");
      this.sse.broadcast({ type: "route.upsert", route: this.store.dataplane.routeRecord(updated) }, updated.env_id);
      this.sse.broadcast({ type: "acl.upsert", acl: await this.store.dataplane.aclRecord(updated) }, updated.env_id);
      this.sse.broadcast({ type: "app.secrets", app_id: updated.id }, updated.env_id);
    });
  }

  private async syncFunction(appId: string): Promise<void> {
    await this.withLease(appId, async (owner) => {
      const app = await this.store.apps.getById(appId);
      const fn = await this.store.lambdaFunctions.get(appId);
      if (!app || !fn || app.state === "deleted" || app.runtime_tier !== "serverless" || !app.lambda_arn) return;
      if (fn.deployed_release_id === app.active_release_id && fn.synced_env_gen >= fn.env_gen) return;
      try {
        const release = await this.store.releases.get(appId, app.active_release_id);
        const build = release ? await this.store.builds.get(release.id) : null;
        if (!release || build?.status !== "succeeded" || !build.image_uri) {
          throw new Error("The live release has no container image; redeploy the app");
        }
        const { envGen } = await this.applyFunction(appId, release, build.image_uri);
        await this.store.lambdaFunctions.markSynced(this.store.db, appId, owner, release.id, envGen);
      } catch (err) {
        const attempts = fn.sync_attempts + 1;
        const retryAt = Date.now() + Math.min(10_000 * 2 ** (attempts - 1), 10 * 60_000);
        await this.store.lambdaFunctions.markSyncFailed(appId, owner, describeError(err), retryAt);
        console.error(
          `[lambda-runtime] syncing the function of ${appId} failed (attempt ${attempts}):`,
          describeError(err),
        );
      }
    });
  }
}
