import { randomBytes } from "node:crypto";
import type { ContainerBuildStatus, PresignedUpload } from "@easier/aws-reconciler";
import { publishAppChangeInTx } from "./app-events.ts";
import type { DbQueries } from "./db/adapter.ts";
import { DomainError } from "./errors.ts";
import { ReleaseBudget, type DeployFiles } from "./files.ts";
import { LIMITS } from "./limits.ts";
import { lambdaEnvironment, redact, redactSecrets } from "./lambda-env.ts";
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
import { createZip, extractZip } from "./zip.ts";
import { STALE_FENCE_MESSAGE, type TxGuard } from "./store/deploy-fence.ts";
import { ORPHAN_DEADLINE_MS } from "./store/quotas.ts";
import { withGeneratedRequirements } from "./store/python-requirements.ts";
import { pythonFrameworks, serverImageLang, type ServerImageLang } from "./store/server-release.ts";

/** The activation found the deploy's fence stale (store/deploy-fence.ts). */
const STALE_FENCE = Symbol("stale-fence");

/** Production wiring for stateless server apps on AWS Lambda (`EASIER_DYNAMIC_RUNTIME=lambda`). */
export interface LambdaRuntimeConfig {
  readonly envId: string;
  readonly region: string;
  readonly accountId: string;
  /** The data plane's EasierControlPlaneRole, assumed for every AWS call made on the environment's behalf. */
  readonly envRoleArn: string;
  readonly envExternalId: string;
  readonly buildProject: string;
  /**
   * EASIER_STATIC_BUILD_PROJECT: the CodeBuild project that builds static sites with a build script ('' leaves them
   * refused in production, as before it existed). It is a project of its own: its role can't touch app images.
   */
  readonly staticBuildProject: string;
  readonly ecrRepositoryUri: string;
  readonly dataBucket: string;
  readonly appBoundaryArn: string;
  /** EASIER_RUNTIME_SHIM_VERSION: every build is wrapped with this shim ('' leaves the builder's default). */
  readonly runtimeShimVersion: string;
  /** Where runtime shim images are (the data plane's runtime-shim repository). */
  readonly runtimeShimRepositoryUri: string;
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
  const runtimeShimVersion = env["EASIER_RUNTIME_SHIM_VERSION"] ?? "";
  if (runtimeShimVersion && !/^\d+\.\d+\.\d+$/.test(runtimeShimVersion)) {
    throw new Error("EASIER_RUNTIME_SHIM_VERSION must be a version like 0.2.0");
  }
  const ecrRepositoryUri = env["EASIER_ECR_REPOSITORY_URI"]!;
  return {
    envId,
    region: env["AWS_REGION"] || "eu-west-1",
    accountId,
    envRoleArn: roleArn,
    envExternalId: env["EASIER_ENV_EXTERNAL_ID"]!,
    buildProject: env["EASIER_BUILD_PROJECT"]!,
    staticBuildProject: env["EASIER_STATIC_BUILD_PROJECT"] ?? "",
    ecrRepositoryUri,
    dataBucket: env["EASIER_S3_BUCKET"]!,
    appBoundaryArn: env["EASIER_APP_BOUNDARY_ARN"]!,
    runtimeShimVersion,
    runtimeShimRepositoryUri:
      env["EASIER_RUNTIME_SHIM_REPOSITORY_URI"] || ecrRepositoryUri.replace(/\/apps$/, "/runtime-shim"),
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

/**
 * What a finished static build's output goes through to go live: the deploy pipeline's own publishing (its scans, limits,
 * upload and activation), plugged in by `createDeployPipeline`. `finishBuild` marks the build succeeded in the
 * activation's transaction and answers false when the build was superseded meanwhile (then nothing goes live).
 */
export type StaticBuildPublisher = (input: {
  readonly app: AppRecord;
  readonly release: ReleaseRecord;
  readonly files: DeployFiles;
  readonly actor: UserRecord;
  readonly actorType: "human" | "agent" | "git";
  readonly finishBuild: (tx: DbQueries) => Promise<boolean>;
  /**
   * Whether the build is still the one being published (not superseded by a newer deploy or a rollback, its deploy
   * fence still holding), read inside the transaction of each change the publisher makes to the app or the release
   * before activation: a superseded build's output changes nothing. Each such transaction takes the guard's first lock
   * (`lockFirst`: a preview's PR row) before the owner's and the app's rows, as the fence's lock order requires.
   */
  readonly guard: TxGuard;
}) => Promise<void>;

/** Called right before every AWS write; throws when the caller no longer holds the app's function lease. */
export type Fence = () => Promise<void>;

/** The AWS operations the runtime needs, all performed as the environment role (faked in tests). */
export interface RuntimeAws {
  uploadBuildSource(key: string, body: Uint8Array): Promise<void>;
  startBuild(input: {
    readonly appId: string;
    readonly releaseId: string;
    readonly sourceS3Key: string;
    readonly shimImage?: string;
    /** What the control plane decided to build (`serverImageLang`); the builder's `EASIER_APP_LANG`. */
    readonly appLang?: ServerImageLang;
    /** The web frameworks the Python files import (`pythonFrameworks`); the builder's `EASIER_PY_FRAMEWORKS`. */
    readonly appFrameworks?: readonly string[];
  }): Promise<{
    readonly buildId: string;
  }>;
  /**
   * Builds a static site in its own CodeBuild project (absent: this environment has none, and static sites with a build
   * script are refused): reads the source archive at `sourceS3Key` and writes the built site's archive to `outputS3Key`.
   * `outputDir` names the folder to publish (default: the first of the usual ones with an index.html).
   */
  startStaticBuild?(input: {
    readonly appId: string;
    readonly releaseId: string;
    readonly sourceS3Key: string;
    readonly outputS3Key: string;
    readonly outputDir?: string;
    /** Presigned (`presignStaticBuild`): what the build reads its source from and writes its output to. */
    readonly sourceUrl: string;
    readonly outputUpload: PresignedUpload;
  }): Promise<{ readonly buildId: string }>;
  /**
   * The URLs a static build uses instead of S3 access of its own (absent with `startStaticBuild`: the environment has no
   * static builder): a GET for exactly `sourceS3Key`, and a POST for exactly `outputS3Key` taking 1..`maxOutputBytes`
   * bytes, both valid for `expiresInSeconds` and signed with credentials that last that long.
   */
  presignStaticBuild?(input: {
    readonly sourceS3Key: string;
    readonly outputS3Key: string;
    readonly expiresInSeconds: number;
    readonly maxOutputBytes: number;
    /** The release id: named in the STS session that signs, for CloudTrail. */
    readonly sessionLabel: string;
  }): Promise<{ readonly sourceUrl: string; readonly outputUpload: PresignedUpload }>;
  /**
   * The archive a static build wrote (null: none), refused when larger than `maxBytes`. Always available (it only needs
   * the environment role's S3 access), so builds in flight when static builds are turned off still finish.
   */
  readBuildOutput(key: string, maxBytes: number): Promise<Uint8Array | null>;
  stopBuild(buildId: string): Promise<void>;
  getBuilds(buildIds: readonly string[]): Promise<readonly ContainerBuildStatus[]>;
  /** The last lines of a finished build's log (oldest first); [] when it has none. */
  getBuildLogTail(build: ContainerBuildStatus): Promise<readonly string[]>;
  ensureExecutionRole(
    input: { readonly roleName: string; readonly appId: string; readonly logGroupName: string },
    fence: Fence,
  ): Promise<{ readonly roleArn: string }>;
  /**
   * Brings `$LATEST` to `spec` and publishes it as an immutable version (pinned to the observed RevisionId), returning
   * the version-qualified ARN. What existing versions serve never changes.
   */
  deployFunction(spec: FunctionSpec, fence: Fence): Promise<{ readonly versionArn: string }>;
}

/**
 * How long a static build's presigned URLs last: its queue wait (`QueuedTimeoutInMinutes`, 15) plus its run
 * (`TimeoutInMinutes`, 10) plus a margin, as set in the data-plane template's StaticBuilderProject. The URLs are only
 * read when the build runs, but a build may start the moment before the queue gives up.
 */
export const STATIC_BUILD_QUEUE_MINUTES = 15;
export const STATIC_BUILD_RUN_MINUTES = 10;
export const STATIC_BUILD_URL_MARGIN_MINUTES = 5;
export const STATIC_BUILD_URL_EXPIRY_SECONDS =
  (STATIC_BUILD_QUEUE_MINUTES + STATIC_BUILD_RUN_MINUTES + STATIC_BUILD_URL_MARGIN_MINUTES) * 60;

const MEMORY_MB: Record<string, number> = { "128mb": 128, "256mb": 256, "512mb": 512, "1gb": 1024, "2gb": 2048 };
const DEFAULT_MEMORY_MB = 512;
const FUNCTION_TIMEOUT_SECONDS = 60;
const LOG_TAIL_MAX_LINE = 1_000;
const MAX_DEPLOY_ATTEMPTS = 5;
const CONCURRENT_CHANGE_FAILURE = "the function was changed concurrently; deploy again";
const LOG_TAIL_MAX_BYTES = 8 * 1024;
const LOG_TAIL_LINES = 50;
const FAILED_PHASE = /^\[Container\] .* Phase complete: \w+ State: FAILED/;

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A refusal's message with what it names (the files of a scan finding, never their contents), capped for the build's error. */
function describeDomainError(err: unknown): string {
  const message = describeError(err);
  const findings = err instanceof DomainError ? err.details?.["findings"] : undefined;
  if (!Array.isArray(findings) || findings.length === 0) return message;
  const listed = findings
    .slice(0, 5)
    .map((f: { file?: unknown; pattern?: unknown; line?: unknown }) => `${String(f.file)} (${String(f.pattern)}, line ${String(f.line)})`)
    .join("; ");
  return `${message} Found in: ${listed}`;
}

export interface LambdaRuntimeOptions {
  /** How long to wait before re-reading an empty failed-build log once (CloudWatch delivery lag). */
  readonly logRetryDelayMs?: number;
  readonly pollIntervalMs?: number;
  /** Lease on an app's function; renewed while held, so a crashed task's work resumes after this long. */
  readonly leaseMs?: number;
  /** Builds queued/building (or deploying) longer than this are failed. */
  readonly buildTimeoutMs?: number;
}

class LeaseLost extends Error {
  constructor() {
    super("lost the function lease");
  }
}

/**
 * A static build was started in CodeBuild but couldn't be tracked, and stopping it failed too: it may still be running,
 * so its release and build row stay, marked `may_still_run` with its CodeBuild id: its reservation holds (even if a
 * newer deploy supersedes the row) until the reconcile loop sees it end or its deadline passes.
 */
export class BuildMayStillRun extends DomainError {
  constructor() {
    super("build_start_failed", 502, "Could not start the build. Try again in a moment.");
  }
}

/** A static build's output that can never be published (too large, no files, not an archive): fails the build. */
class StaticOutputRefused extends Error {}

/** What a build whose output couldn't be published after all its attempts says (details are in the logs only). */
const PUBLISH_FAILED_MESSAGE = "Publishing the build output failed. Deploy again in a moment.";

/** How long before a build that may still be running unseen is asked to stop again. */
const STOP_RETRY_MS = 2 * 60_000;

/** The rollout was overtaken (a rollback or newer activation changed the live release); nothing to commit. */
class Overtaken extends Error {}

/**
 * Another writer changed the function mid-rollout (a Lambda precondition failed); nothing was published. The reconciler
 * retries with backoff: a deploying build up to MAX_DEPLOY_ATTEMPTS times, a config sync indefinitely (its backoff is
 * capped at 10 minutes, since a secrets change must eventually reach the function).
 */
export class ConcurrentChange extends Error {
  constructor() {
    super("the function was changed concurrently; retrying");
  }
}

interface Lease {
  readonly appId: string;
  readonly owner: string;
  lost: boolean;
}

const SYSTEM_ACTOR: UserRecord = {
  id: "system",
  email: "system",
  display_name: "system",
  org_domain: "",
  session_ver: 1,
};

/**
 * Runs dynamic releases on AWS Lambda. A deploy stages the release and starts a container build; a reconcile loop in
 * every control-plane task then drives builds to completion:
 *
 * - polls running builds and claims each finished one with a conditional UPDATE (building → deploying / failed);
 * - under the app's function lease (one task at a time per function, re-checked before every AWS write) it brings
 *   `$LATEST` to the image and config, and publishes an immutable version. The IAP invokes exactly the version ARN in
 *   `apps.lambda_arn`, so nothing served changes until one transaction commits build succeeded + `lambda_arn` +
 *   activation + the IAP sync events, conditional on the build still deploying and the lease still being held;
 * - republishes the live release when config/secrets change (or a rollback found no version) and swaps `lambda_arn`
 *   the same way, conditional on that release still being live.
 *
 * All state lives in the database, so any task can resume work a crashed or restarted one left behind.
 */
export class LambdaRuntime {
  private readonly pollIntervalMs: number;
  private readonly leaseMs: number;
  private readonly buildTimeoutMs: number;
  private readonly logRetryDelayMs: number;
  /**
   * Failed builds whose log read empty, by release id, with when that was first seen. In memory: a restarted task only
   * retries the read once more.
   */
  private readonly emptyLogSince = new Map<string, number>();
  /** When each unseen build (by CodeBuild id) was last asked to stop (`settleUnseenBuilds`). */
  private readonly stopAskedAt = new Map<string, number>();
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
    private readonly config: Pick<LambdaRuntimeConfig, "envId" | "ecrRepositoryUri"> &
      Partial<Pick<LambdaRuntimeConfig, "runtimeShimVersion" | "runtimeShimRepositoryUri">>,
    options: LambdaRuntimeOptions = {},
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.leaseMs = options.leaseMs ?? 90_000;
    this.buildTimeoutMs = options.buildTimeoutMs ?? 30 * 60_000;
    this.logRetryDelayMs = options.logRetryDelayMs ?? 5_000;
  }

  /** Function and execution role name; within the env role's `easier-<env>-app-*` scope. */
  functionName(app: Pick<AppRecord, "short_id">): string {
    return `easier-${this.config.envId}-app-${app.short_id}`;
  }

  /**
   * Where a static site's build reads its source and writes its output: under `_staging/static-builds/` (expires after
   * a day), in a folder named by 128 random bits. The static builder's role can read and write that prefix but never
   * list it, so one build can't reach another's objects without knowing their key.
   */
  static staticBuildKeys(appId: string): { readonly source: string; readonly output: string } {
    const dir = `_staging/static-builds/${appId}/${randomBytes(16).toString("hex")}`;
    return { source: `${dir}/source.zip`, output: `${dir}/output.zip` };
  }

  private static staticSourceKey(outputKey: string): string {
    return outputKey.replace(/output\.zip$/, "source.zip");
  }

  /** Under `_staging/builds/`, which the builder may read and which expires after a day. */
  static buildSourceKey(appId: string, releaseId: string): string {
    return `_staging/builds/${appId}/${releaseId}.zip`;
  }

  private staticPublisher: StaticBuildPublisher | null = null;

  /** The deploy pipeline plugs in how a finished static build's output is published (createDeployPipeline). */
  setStaticBuildPublisher(publisher: StaticBuildPublisher): void {
    this.staticPublisher = publisher;
  }

  /** Whether a static site of `app` with a build script can be built here (a static build project is configured). */
  canBuildStatic(app: Pick<AppRecord, "env_id">): boolean {
    return Boolean(this.aws.startStaticBuild) && app.env_id === this.config.envId;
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
    // The control plane's configuration decides which runtime shim wraps the image, and the build records it.
    const shimVersion = this.config.runtimeShimVersion ?? "";
    const shimImage =
      shimVersion && this.config.runtimeShimRepositoryUri
        ? `${this.config.runtimeShimRepositoryUri}:runtime-shim-${shimVersion}`
        : undefined;
    // The same decision that made this a server release also picks the image, so the builder doesn't guess again.
    const appLang = serverImageLang(files);
    const appFrameworks = appLang === "python" ? pythonFrameworks(files) : [];
    // A Python project with a pyproject.toml and no requirements.txt gets its pip requirements as a generated file in the
    // build's archive only (store/python-requirements.ts); a refusal (a dependency the builder can't install) is raised
    // here, before the release's build row exists (the deploy checks it earlier still).
    const buildFiles = appLang === "python" ? withGeneratedRequirements(files) : files;
    await this.store.builds.create(app.id, release.id, shimImage ? shimVersion : "");
    let marked: { readonly started: boolean; readonly superseded: readonly string[] };
    let buildId: string;
    try {
      await this.aws.uploadBuildSource(sourceS3Key, createZip(buildFiles));
      buildId = (
        await this.aws.startBuild({
          appId: app.id,
          releaseId: release.id,
          sourceS3Key,
          ...(shimImage ? { shimImage } : {}),
          ...(appLang ? { appLang } : {}),
          ...(appFrameworks.length > 0 ? { appFrameworks } : {}),
        })
      ).buildId;
      marked = await this.store.builds.markBuilding(release, buildId);
    } catch (err) {
      console.error(`[lambda-runtime] could not start the build of ${release.id}:`, err);
      throw new DomainError("build_start_failed", 502, "Could not start the build. Try again in a moment.");
    }
    // One build in flight per app: stop the ones this release replaced, or this one if a newer deploy won the race.
    await this.stopBuilds(marked.started ? marked.superseded : [buildId]);
    await this.store.audit.record(
      app.id,
      actor.email,
      actorType,
      "app.build.started",
      `Building release #${release.seq_num} for ${release.runtime_tier === "container" ? "Amazon ECS" : "AWS Lambda"}`,
      { release_id: release.id },
    );
    return (await this.store.builds.get(release.id))!;
  }

  /**
   * Starts the CodeBuild build of a static release created with its build (`Releases.create` with `staticBuild`),
   * `files` being the site's source. On failure the caller discards the release (its build row goes with it). The app
   * keeps serving its current release until the output is published.
   */
  async startStaticBuild(
    app: AppRecord,
    release: ReleaseRecord,
    files: DeployFiles,
    actor: UserRecord,
    actorType: "human" | "agent" | "git",
    options: { readonly outputDir?: string | null } = {},
  ): Promise<BuildRecord> {
    const build = await this.store.builds.get(release.id);
    if (!this.aws.startStaticBuild || !this.aws.presignStaticBuild || !build?.output_key) {
      throw new DomainError("build_start_failed", 502, "Could not start the build. Try again in a moment.");
    }
    const sourceS3Key = LambdaRuntime.staticSourceKey(build.output_key);
    let marked: { readonly started: boolean; readonly superseded: readonly string[] };
    let buildId: string | undefined;
    try {
      await this.aws.uploadBuildSource(sourceS3Key, createZip(files));
      // The build gets one object to read and one to write, and no S3 access of its own. The URLs go to CodeBuild as
      // environment variables and nowhere else: they are never logged (a build's log ends up in the app's log tail).
      const urls = await this.aws.presignStaticBuild({
        sourceS3Key,
        outputS3Key: build.output_key,
        expiresInSeconds: STATIC_BUILD_URL_EXPIRY_SECONDS,
        maxOutputBytes: LIMITS.releaseBytes,
        sessionLabel: release.id,
      });
      buildId = (
        await this.aws.startStaticBuild({
          appId: app.id,
          releaseId: release.id,
          sourceS3Key,
          outputS3Key: build.output_key,
          sourceUrl: urls.sourceUrl,
          outputUpload: urls.outputUpload,
          ...(options.outputDir ? { outputDir: options.outputDir } : {}),
        })
      ).buildId;
      marked = await this.store.builds.markBuilding(release, buildId);
    } catch (err) {
      // Name and message only: an error may carry the request it failed on, and that holds the presigned URLs.
      console.error(`[lambda-runtime] could not start the static build of ${release.id}:`, describeError(err));
      // CodeBuild accepted it but it isn't tracked: it must not run on unseen. When it can't be stopped, the release and
      // its build row stay (the caller keeps them), and the reservation holds until the loop sees the build end, or its
      // deadline passes.
      if (buildId && !(await this.stopOrRetain(release.id, buildId))) throw new BuildMayStillRun();
      throw new DomainError("build_start_failed", 502, "Could not start the build. Try again in a moment.");
    }
    // From here on the build is tracked: nothing below may make the caller discard its release.
    if (marked.started) {
      await this.stopBuilds(marked.superseded);
    } else {
      // A newer deploy superseded this build's row while it was starting: stop it, and when that fails it keeps its
      // reservation like any untracked build (its row is no longer queued, so only the mark says it may run).
      await this.stopOrRetain(release.id, buildId);
    }
    await this.store.audit
      .record(
        app.id,
        actor.email,
        actorType,
        "app.build.started",
        `Building release #${release.seq_num} (static site)`,
        { release_id: release.id },
      )
      .catch((err: unknown) => console.error(`[lambda-runtime] recording the build start failed:`, describeError(err)));
    const tracked = await this.store.builds.get(release.id).catch(() => null);
    return tracked ?? { ...build, status: marked.started ? "building" : build.status, build_id: buildId };
  }

  /** Fails and stops every in-flight build of the app (a rollback decides what goes live). */
  async supersedeAll(appId: string, reason: string): Promise<void> {
    await this.stopBuilds(await this.store.builds.supersedeAll(appId, reason));
  }

  /** Best-effort stop of CodeBuild builds that are no longer wanted. */
  stopBuildsById(buildIds: readonly string[]): Promise<void> {
    return this.stopBuilds(buildIds);
  }

  /** A non-server release of `seqNum` goes live: older builds must not follow it, so they are failed and stopped. */
  async supersedeOlder(appId: string, seqNum: number): Promise<void> {
    await this.stopBuilds(
      await this.store.builds.supersedeOlder(this.store.db, appId, seqNum, `Superseded by release #${seqNum}`),
    );
  }

  /**
   * Rollback hooks. A server release can only go live again from its built image; when its Lambda version still
   * exists, the switch is part of the activation transaction (instant), otherwise the sync loop republishes it.
   */
  rollbackHooks(app: AppRecord): {
    readonly beforeActivate: (target: ReleaseRecord) => Promise<void>;
    readonly duringActivate: (tx: DbQueries, target: ReleaseRecord) => Promise<void>;
  } {
    return {
      beforeActivate: async (target) => {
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
        await this.stopBuilds(
          await this.store.builds.supersedeAll(app.id, `Superseded by rollback to release #${target.seq_num}`),
        );
      },
      duringActivate: async (tx, target) => {
        if (target.runtime_tier === "static") return;
        const build = await this.store.builds.get(target.id, tx);
        if (!build?.version_arn) return;
        await this.store.apps.setLambdaArn(tx, app.id, build.version_arn);
        await this.store.lambdaFunctions.setServing(tx, app.id, target.id, build.version_env_gen);
      },
    };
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
    // While no build is in flight (most passes), one query stands in for the three below.
    let builds = true;
    await this.step("build check", async () => {
      builds = await this.store.builds.anyInFlight();
    });
    if (builds) await this.buildSteps();
    else this.emptyLogSince.clear();
    await this.step("function sync", async () => {
      for (const appId of await this.store.lambdaFunctions.dueForSync(Date.now())) {
        this.launch(appId, () => this.syncFunction(appId));
      }
    });
  }

  private async buildSteps(): Promise<void> {
    await this.step("build timeouts", () => this.expireStuckBuilds());
    await this.step("unseen builds", () => this.settleUnseenBuilds());
    await this.step("build polling", () => this.pollBuilds());
    await this.step("deploys", async () => {
      const now = Date.now();
      // Container releases are rolled out by the ContainerRuntime.
      for (const build of await this.store.builds.listDeploying("serverless")) {
        if (build.next_attempt_at > now) continue;
        // A static site's output is published (scanned, uploaded, activated); a server image is rolled out to Lambda.
        this.launch(build.app_id, () =>
          build.output_key ? this.publishStaticBuild(build.release_id) : this.deployBuild(build.release_id),
        );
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

  /**
   * Stops a static build that isn't tracked (or whose row was superseded while it started). Its id and the fact that it
   * may still run go on the row first (a minimal write, whatever made tracking fail), so a supersession can't release
   * its reservation while it runs and the reconcile loop can find and stop it (`settleUnseenBuilds`); the mark is
   * dropped once the stop succeeded. Returns whether it did.
   */
  private async stopOrRetain(releaseId: string, buildId: string): Promise<boolean> {
    await this.store.builds
      .markMayStillRun(releaseId, buildId)
      .catch((err: unknown) =>
        console.error(`[lambda-runtime] recording the untracked build ${buildId} failed:`, describeError(err)),
      );
    try {
      await this.aws.stopBuild(buildId);
    } catch (err) {
      console.error(`[lambda-runtime] stopping the untracked build ${buildId} failed:`, describeError(err));
      return false;
    }
    await this.store.builds.clearMayStillRun(releaseId).catch(() => {});
    return true;
  }

  /** Best-effort: a build we no longer want only wastes builder time if it keeps running. */
  private async stopBuilds(buildIds: readonly string[]): Promise<void> {
    for (const buildId of buildIds) {
      await this.aws.stopBuild(buildId).catch((err: unknown) => {
        console.error(`[lambda-runtime] stopping build ${buildId} failed:`, describeError(err));
      });
    }
  }

  private async expireStuckBuilds(): Promise<void> {
    const minutes = Math.round(this.buildTimeoutMs / 60_000);
    const cutoff = new Date(Date.now() - this.buildTimeoutMs).toISOString();
    for (const build of await this.store.builds.stuck(cutoff)) {
      // A container rollout has its own deadlines (and may wait for the op ahead of it): never timed out here.
      if (build.status === "deploying" && (await this.isContainerRelease(build))) continue;
      const failed = await this.failBuild(build, [build.status], `Build timed out after ${minutes} minutes`);
      if (failed && build.status !== "deploying" && build.build_id) await this.stopBuilds([build.build_id]);
    }
  }

  /**
   * Static builds CodeBuild accepted that couldn't be tracked, and whose stop failed (`may_still_run`): each is stopped
   * again while it runs, and once CodeBuild reports it ended (or no longer knows it) its reservation follows its row
   * again; a row still queued then is failed (nothing tracks that build's output). After `ORPHAN_DEADLINE_MS` (its queue
   * wait and timeout in CodeBuild, plus a margin) the mark is dropped whatever CodeBuild says (even when it can't be
   * asked). The stop is asked again at most every `STOP_RETRY_MS`, not on every pass.
   */
  private async settleUnseenBuilds(): Promise<void> {
    const now = Date.now();
    const unseen: BuildRecord[] = [];
    for (const build of await this.store.builds.listMayStillRun()) {
      if (now - Date.parse(build.created_at) < ORPHAN_DEADLINE_MS) {
        unseen.push(build);
        continue;
      }
      await this.store.builds.clearMayStillRun(build.release_id);
      await this.failBuild(build, ["queued"], "The build could not be tracked and was stopped.");
    }
    for (const id of this.stopAskedAt.keys()) {
      if (!unseen.some((b) => b.build_id === id)) this.stopAskedAt.delete(id);
    }
    if (unseen.length === 0) return;
    // When CodeBuild can't be asked the marks stay (the step logs it); the deadline above still ends them.
    const statuses = new Map((await this.aws.getBuilds(unseen.map((b) => b.build_id))).map((s) => [s.id, s]));
    for (const build of unseen) {
      if (statuses.get(build.build_id)?.status === "IN_PROGRESS") {
        if (now - (this.stopAskedAt.get(build.build_id) ?? 0) < STOP_RETRY_MS) continue;
        this.stopAskedAt.set(build.build_id, now);
        await this.stopBuilds([build.build_id]); // confirmed ended on a later pass
        continue;
      }
      await this.store.builds.clearMayStillRun(build.release_id);
      await this.failBuild(build, ["queued"], "The build could not be tracked and was stopped.");
    }
  }

  private async isContainerRelease(build: BuildRecord): Promise<boolean> {
    return (await this.store.releases.get(build.app_id, build.release_id))?.runtime_tier === "container";
  }

  private async pollBuilds(): Promise<void> {
    const building = (await this.store.builds.listByStatus(["building"])).filter((b) => b.build_id);
    const buildingIds = new Set(building.map((b) => b.release_id));
    for (const releaseId of this.emptyLogSince.keys()) {
      if (!buildingIds.has(releaseId)) this.emptyLogSince.delete(releaseId);
    }
    if (building.length === 0) return;
    const statuses = new Map((await this.aws.getBuilds(building.map((b) => b.build_id))).map((s) => [s.id, s]));
    for (const build of building) {
      const status = statuses.get(build.build_id);
      if (!status || status.status === "IN_PROGRESS") continue;
      if (status.status === "SUCCEEDED") {
        // A static site's build has no image: its output is picked up next (`publishStaticBuild`).
        await this.store.builds.markImageReady(build.release_id, build.output_key ? "" : this.imageUri(build));
        continue;
      }
      const logTail = await this.buildLogTail(build, status);
      // CloudWatch may not have the last events yet: look again on a later pass (once) before recording the failure.
      const firstEmpty = this.emptyLogSince.get(build.release_id);
      if (!logTail && firstEmpty === undefined) {
        this.emptyLogSince.set(build.release_id, Date.now());
        continue;
      }
      if (!logTail && Date.now() - firstEmpty! < this.logRetryDelayMs) continue;
      this.emptyLogSince.delete(build.release_id);
      await this.failBuild(build, ["building"], status.reason ?? "Build failed", "", logTail);
    }
  }

  /**
   * The end of a failed build's log for its editors: best-effort, the app's secrets redacted (a build has no access
   * to them, but its output may echo them), each line and the whole capped (the newest lines kept).
   */
  private async buildLogTail(build: BuildRecord, status: ContainerBuildStatus): Promise<string> {
    try {
      const all = await this.aws.getBuildLogTail(status);
      // CodeBuild's own bookkeeping follows the failed phase; the useful part ends there.
      const failedAt = all.findIndex((l) => FAILED_PHASE.test(l));
      const lines = (failedAt >= 0 ? all.slice(0, failedAt + 1) : all).slice(-LOG_TAIL_LINES);
      const secrets = Object.values(await this.store.documents.read(ControlDocs.appSecrets(build.app_id)));
      // Redact the whole text first: truncating first could cut a secret so its remaining part no longer matches.
      const text = redactSecrets(lines.join("\n"), secrets)
        .split("\n")
        .map((l) => l.slice(0, LOG_TAIL_MAX_LINE))
        .join("\n");
      const bytes = Buffer.from(text);
      return bytes.byteLength <= LOG_TAIL_MAX_BYTES
        ? text
        : bytes
            .subarray(bytes.byteLength - LOG_TAIL_MAX_BYTES)
            .toString()
            .replace(/^[^\n]*\n/, "");
    } catch (err) {
      console.error(`[lambda-runtime] reading the log of build ${build.build_id} failed:`, describeError(err));
      return "";
    }
  }

  /**
   * Fails the build if it is still in `from` and (when deploying) nobody else holds the app's function lease; only the
   * task whose update matched records the audit event.
   */
  private async failBuild(
    build: BuildRecord,
    from: BuildRecord["status"][],
    reason: string,
    leaseOwner = "",
    logTail = "",
  ): Promise<boolean> {
    const failed = await this.store.builds.markFailed(
      build.release_id,
      from,
      reason,
      { owner: leaseOwner, now: Date.now() },
      logTail,
    );
    if (!failed) return false;
    const release = await this.store.releases.get(build.app_id, build.release_id);
    await this.store.audit.record(
      build.app_id,
      "system",
      "system",
      "app.build.failed",
      `Build of release #${release?.seq_num ?? "?"} failed: ${reason}`,
      { release_id: build.release_id, build_id: build.build_id },
    );
    return true;
  }

  private async withLease(appId: string, fn: (lease: Lease) => Promise<void>): Promise<void> {
    const lease: Lease = { appId, owner: makeId("lease"), lost: false };
    if (!(await this.store.lambdaFunctions.acquireLease(appId, lease.owner, Date.now(), this.leaseMs))) return;
    // A failed renewal aborts the rollout at its next AWS write (see `fence`); it never just logs and carries on.
    const heartbeat = setInterval(
      () => {
        this.store.lambdaFunctions.renewLease(appId, lease.owner, Date.now() + this.leaseMs).then(
          (held) => {
            if (!held) lease.lost = true;
          },
          (err: unknown) => {
            lease.lost = true;
            console.error(`[lambda-runtime] renewing the function lease of ${appId} failed:`, err);
          },
        );
      },
      Math.max(1_000, Math.floor(this.leaseMs / 3)),
    );
    try {
      await fn(lease);
    } catch (err) {
      if (!(err instanceof LeaseLost) && !(err instanceof Overtaken)) throw err;
      if (err instanceof LeaseLost) console.warn(`[lambda-runtime] lost the function lease of ${appId}; aborted`);
    } finally {
      clearInterval(heartbeat);
      await this.store.lambdaFunctions.releaseLease(appId, lease.owner).catch((err: unknown) => {
        console.error(`[lambda-runtime] releasing the function lease of ${appId} failed:`, err);
      });
    }
  }

  private async fence(lease: Lease): Promise<void> {
    if (!lease.lost && (await this.store.lambdaFunctions.holdsLease(lease.appId, lease.owner, Date.now()))) return;
    lease.lost = true;
    throw new LeaseLost();
  }

  /**
   * Publishes a Lambda version of `release`'s image with the current config and secrets. Returns the env generation
   * read BEFORE the config/secrets, so a change racing this call leaves the function marked out of sync. Throws
   * LeaseLost when the lease was lost on the way.
   */
  private async publishVersion(
    lease: Lease,
    release: ReleaseRecord,
    imageUri: string,
  ): Promise<{ readonly versionArn: string; readonly envGen: number }> {
    const appId = lease.appId;
    const envGen = (await this.store.lambdaFunctions.get(appId))?.env_gen ?? 0;
    const app = await this.store.apps.getById(appId);
    if (!app) throw new Error("App not found");
    const secrets = await this.store.documents.read(ControlDocs.appSecrets(appId));
    const fence = () => this.fence(lease);
    try {
      // The config the release will see once active: its own env schema with the app's current overrides.
      const config = this.store.appConfig.runtimeConfig({ ...app, env_schema_json: release.env_schema_json });
      const environment = lambdaEnvironment(appId, config, secrets);
      const memory = (JSON.parse(release.manifest_json ?? "{}") as { resources?: { memory?: string } }).resources
        ?.memory;
      const logGroupName = this.logGroupName(appId);
      const functionName = this.functionName(app);
      const { roleArn } = await this.aws.ensureExecutionRole({ roleName: functionName, appId, logGroupName }, fence);
      const { versionArn } = await this.aws.deployFunction(
        {
          functionName,
          roleArn,
          imageUri,
          memoryMb: (memory && MEMORY_MB[memory]) || DEFAULT_MEMORY_MB,
          timeoutSeconds: FUNCTION_TIMEOUT_SECONDS,
          environment,
          logGroupName,
        },
        fence,
      );
      if (!versionArn.startsWith("arn:aws:lambda:") || !/:\d+$/.test(versionArn)) {
        throw new Error("AWS Lambda returned no version ARN");
      }
      return { versionArn, envGen };
    } catch (err) {
      if (lease.lost) throw new LeaseLost();
      if (err instanceof ConcurrentChange) throw err;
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
    await this.withLease(app.id, async (lease) => {
      // Re-read under the lease: another task may have finished it, or a newer deploy superseded it.
      const current = await this.store.builds.get(releaseId);
      const release = await this.store.releases.get(app.id, releaseId);
      if (current?.status !== "deploying" || !release) return;
      if (!(await this.store.releases.fenceHolds(this.store.db, release))) {
        await this.failBuild(current, ["deploying"], `Not activated: ${STALE_FENCE_MESSAGE}`, lease.owner);
        return;
      }
      const actor = (await this.store.users.getById(release.created_by)) ?? SYSTEM_ACTOR;

      let published: { readonly versionArn: string; readonly envGen: number };
      try {
        published = await this.publishVersion(lease, release, current.image_uri);
      } catch (err) {
        if (err instanceof LeaseLost) throw err;
        if (err instanceof ConcurrentChange) {
          const attempts = current.deploy_attempts + 1;
          if (attempts >= MAX_DEPLOY_ATTEMPTS) {
            await this.failBuild(current, ["deploying"], CONCURRENT_CHANGE_FAILURE, lease.owner);
          } else {
            // 10s, 20s, 40s, 80s
            await this.store.builds.markDeployRetry(release.id, attempts, Date.now() + 10_000 * 2 ** (attempts - 1));
            console.warn(
              `[lambda-runtime] the function of ${app.id} changed during rollout ${attempts}; retrying later`,
            );
          }
          return;
        }
        // Nothing served changed: the live release keeps its own version.
        await this.failBuild(
          current,
          ["deploying"],
          `Deploying to AWS Lambda failed: ${describeError(err)}`,
          lease.owner,
        );
        return;
      }

      const updated = await this.store.db.transaction(async (tx) => {
        // A deploy from GitHub replaced by a newer push or PR update, or unlinked, while it built: never goes live. The
        // app's row is locked before the fence is read (as on the static path), and the read locks the fence's rows on
        // Postgres, so an unlink or newer claim waits for this commit or makes it see the change.
        await this.store.releases.lockForActivation(tx, release);
        if (!(await this.store.releases.fenceHolds(tx, release))) return STALE_FENCE;
        if (!(await this.store.builds.markSucceeded(tx, release.id, published.versionArn, published.envGen))) {
          return null; // superseded while rolling out
        }
        if (!(await this.store.lambdaFunctions.markSynced(tx, app.id, lease.owner, release.id, published.envGen))) {
          throw new LeaseLost();
        }
        await this.store.apps.setLambdaArn(tx, app.id, published.versionArn);
        const next = await this.store.releases.markActive(tx, app, release);
        await this.store.releases.recordActivated(tx, next, release, actor, release.actor_type, "deployed");
        await publishAppChangeInTx(this.store, this.sse, tx, app.id, { acl: true });
        return next;
      });
      if (updated === STALE_FENCE) {
        // The version just published is never served: the app keeps its current one (`lambda_arn`).
        await this.failBuild(current, ["deploying"], `Not activated: ${STALE_FENCE_MESSAGE}`, lease.owner);
        return;
      }
      if (updated) await this.store.appConfig.writeRuntimeConfig(updated);
    });
  }

  /**
   * A finished static build's output goes live through the deploy pipeline's publishing (`StaticBuildPublisher`),
   * under the app's lease like a server rollout: whichever scans, limits or fence refuse it fail the build with their
   * reason, and nothing goes live. The output is never trusted more than an upload.
   */
  private async publishStaticBuild(releaseId: string): Promise<void> {
    const build = await this.store.builds.get(releaseId);
    if (build?.status !== "deploying" || !build.output_key) return;
    const app = await this.store.apps.getById(build.app_id);
    if (!app || app.state === "deleted") {
      await this.failBuild(build, ["deploying"], "The app was deleted");
      return;
    }
    await this.store.lambdaFunctions.ensure(app.id);
    await this.withLease(app.id, async (lease) => {
      const current = await this.store.builds.get(releaseId);
      const release = await this.store.releases.get(app.id, releaseId);
      if (current?.status !== "deploying" || !release) return;
      const fail = (reason: string) => this.failBuild(current, ["deploying"], reason, lease.owner);
      // A failure that may pass (S3, the database, the network) is tried again with backoff, as a server rollout's is;
      // after the last attempt the build fails with a generic message. What went wrong is in the logs only.
      const retryLater = async (what: string, err: unknown) => {
        console.error(`[lambda-runtime] ${what} of the static build ${releaseId} failed:`, describeError(err));
        const attempts = current.deploy_attempts + 1;
        if (attempts >= MAX_DEPLOY_ATTEMPTS) {
          await fail(PUBLISH_FAILED_MESSAGE);
          return;
        }
        // 10s, 20s, 40s, 80s
        await this.store.builds.markDeployRetry(release.id, attempts, Date.now() + 10_000 * 2 ** (attempts - 1));
      };
      if (!this.staticPublisher) {
        await fail("Publishing static builds isn't configured");
        return;
      }
      // A deploy from GitHub replaced (or unlinked) while it built: its output is never read, let alone published.
      if (!(await this.store.releases.fenceHolds(this.store.db, release))) {
        await fail(`Not activated: ${STALE_FENCE_MESSAGE}`);
        return;
      }
      let files: DeployFiles;
      try {
        files = await this.readStaticOutput(current);
      } catch (err) {
        if (err instanceof LeaseLost) throw err;
        if (err instanceof StaticOutputRefused) await fail(err.message);
        else await retryLater("reading the output", err);
        return;
      }
      const actor = (await this.store.users.getById(release.created_by)) ?? SYSTEM_ACTOR;
      try {
        await this.staticPublisher({
          app,
          release,
          files,
          actor,
          actorType: release.actor_type as "human" | "agent" | "git",
          finishBuild: (tx) => this.store.builds.markSucceeded(tx, release.id, "", 0),
          guard: {
            lockFirst: (tx) => this.store.releases.lockFenceHead(tx, release),
            holds: async (tx) =>
              (await this.store.builds.isDeploying(tx, release.id)) && (await this.store.releases.fenceHolds(tx, release)),
          },
        });
      } catch (err) {
        if (err instanceof LeaseLost) throw err;
        if (err instanceof DomainError && err.code === "deploy_superseded") {
          await fail(`Not activated: ${STALE_FENCE_MESSAGE}`);
        } else if (err instanceof DomainError && err.status < 500) {
          await fail(`Build output refused: ${describeDomainError(err)}`);
        } else {
          // Not a refusal of the output: an upload that timed out, or something unexpected.
          await retryLater("publishing the output", err);
        }
      }
    });
  }

  /** The build's output archive as files, within the same release limits as an upload (zip.ts's budget). */
  private async readStaticOutput(build: BuildRecord): Promise<DeployFiles> {
    let bytes: Uint8Array | null;
    try {
      bytes = await this.aws.readBuildOutput(build.output_key, LIMITS.releaseBytes);
    } catch (err) {
      if (describeError(err).includes("BuildOutputTooLarge")) {
        throw new StaticOutputRefused(
          `The build's output is larger than the ${LIMITS.releaseBytes / 1024 / 1024} MB a release may be`,
        );
      }
      throw err; // S3 or credentials: may pass, tried again
    }
    if (!bytes) throw new StaticOutputRefused("The build finished but wrote no output.");
    let files: DeployFiles;
    try {
      files = extractZip(bytes, new ReleaseBudget());
    } catch (err) {
      throw new StaticOutputRefused(
        `The build's output is unusable: ${err instanceof DomainError ? describeDomainError(err) : "it isn't a valid archive"}`,
      );
    }
    if (Object.keys(files).length === 0) throw new StaticOutputRefused("The build's output has no files.");
    return files;
  }

  private async syncFunction(appId: string): Promise<void> {
    await this.withLease(appId, async (lease) => {
      const app = await this.store.apps.getById(appId);
      const fn = await this.store.lambdaFunctions.get(appId);
      if (!app || !fn || app.state === "deleted" || app.runtime_tier !== "serverless" || !app.lambda_arn) return;
      if (fn.deployed_release_id === app.active_release_id && fn.synced_env_gen >= fn.env_gen) return;
      let published: { readonly versionArn: string; readonly envGen: number };
      let release: ReleaseRecord;
      try {
        const live = await this.store.releases.get(appId, app.active_release_id);
        const build = live ? await this.store.builds.get(live.id) : null;
        if (!live || build?.status !== "succeeded" || !build.image_uri) {
          throw new Error("The live release has no container image; redeploy the app");
        }
        release = live;
        published = await this.publishVersion(lease, live, build.image_uri);
      } catch (err) {
        if (err instanceof LeaseLost) throw err;
        const attempts = fn.sync_attempts + 1;
        const retryAt = Date.now() + Math.min(10_000 * 2 ** (attempts - 1), 10 * 60_000);
        await this.store.lambdaFunctions.markSyncFailed(appId, lease.owner, describeError(err), retryAt);
        console.error(
          `[lambda-runtime] syncing the function of ${appId} failed (attempt ${attempts}):`,
          describeError(err),
        );
        return;
      }

      await this.store.db.transaction(async (tx) => {
        if (!(await this.store.lambdaFunctions.markSynced(tx, appId, lease.owner, release.id, published.envGen))) {
          throw new LeaseLost();
        }
        // Only while the release is still live: a rollback meanwhile already chose what to serve.
        const { changes } = await tx.run(
          "UPDATE apps SET lambda_arn = ? WHERE id = ? AND active_release_id = ? AND runtime_tier = 'serverless'",
          published.versionArn,
          appId,
          release.id,
        );
        if (changes !== 1) throw new Overtaken();
        await this.store.builds.setVersion(tx, release.id, published.versionArn, published.envGen);
        await publishAppChangeInTx(this.store, this.sse, tx, appId, { acl: false });
      });
    });
  }
}
