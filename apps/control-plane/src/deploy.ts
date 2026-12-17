import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { EasierManifest } from "@easier/schema";
import { checkCrons } from "./cron-rules.ts";
import { parseEnvSchema, scanTextForSecrets } from "@easier/varlock-bridge";
import { Either, Schema } from "effect";
import { publishAppChangeInTx } from "./app-events.ts";
import { describeScan, scanFingerprint, scanForPhishing } from "./content-scan.ts";
import { DomainError } from "./errors.ts";
import { fileText, mimeFor, type DeployFiles } from "./files.ts";
import { contentFlaggedError, isPublicLikeVisibility } from "./guardrails.ts";
import { isClearedFor } from "./store/abuse.ts";
import { deploySuperseded, type DeployFence } from "./store/deploy-fence.ts";
import type { ContainerRuntime } from "./container-runtime.ts";
import { BuildMayStillRun, LambdaRuntime } from "./lambda-runtime.ts";
import { runCommand } from "./process.ts";
import { ReleasePruner, s3ReleaseArtifacts } from "./release-pruning.ts";
import type { IapSseHub } from "./sse.ts";
import {
  isDynamicRelease,
  releaseDbEngine,
  releaseNeedsWebSockets,
  type AppRecord,
  type BuildRecord,
  type ControlPlaneStore,
  type ReleaseRecord,
  type UserRecord,
} from "./store/index.ts";
import { MANIFEST_REFERENCE_HINT, manifestProblems } from "./manifest-problems.ts";
import { pythonRequirements } from "./store/python-requirements.ts";
import { serverImageLang } from "./store/server-release.ts";

const CLONE_TIMEOUT_MS = 60_000;
/** A release's whole upload to the bucket, and each file's request. */
const UPLOAD_DEADLINE_MS = 15 * 60_000;
const UPLOAD_REQUEST_TIMEOUT_MS = 2 * 60_000;
const INSTALL_TIMEOUT_MS = 180_000;
const BUILD_TIMEOUT_MS = 300_000;

// Every problem at once (not only the first), so one refusal lists all a file needs fixed.
const decodeManifest = Schema.decodeUnknownEither(EasierManifest, { errors: "all" });

export function parseManifest(files: DeployFiles): EasierManifest | undefined {
  const raw = files["easier.toml"];
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(fileText(raw) ?? "");
  } catch (err) {
    throw new DomainError("invalid_manifest", 422, `easier.toml is not valid TOML: ${(err as Error).message}`);
  }
  const decoded = decodeManifest(parsed);
  if (Either.isLeft(decoded)) {
    // One plain line per field (issue #75), not the schema's dump: agents fix the file from this.
    const problems = manifestProblems(decoded.left);
    if (problems.length === 0) {
      throw new DomainError("invalid_manifest", 422, `easier.toml isn't valid.\n${MANIFEST_REFERENCE_HINT}`);
    }
    throw new DomainError(
      "invalid_manifest",
      422,
      `easier.toml has ${problems.length === 1 ? "a problem" : `${problems.length} problems`}:\n${problems
        .map((p) => `- ${p}`)
        .join("\n")}\n${MANIFEST_REFERENCE_HINT}`,
      { problems },
    );
  }
  return decoded.right;
}

export function scanFilesForSecrets(files: DeployFiles): void {
  const findings: Array<{ file: string; pattern: string; line: number }> = [];
  for (const [file, bytes] of Object.entries(files)) {
    const text = fileText(bytes);
    if (text === null) continue;
    for (const f of scanTextForSecrets(text)) findings.push({ file, pattern: f.pattern, line: f.line });
  }
  if (findings.length > 0) {
    throw new DomainError(
      "secret_leak_detected",
      422,
      "Hardcoded secret detected by Varlock scan. Move secrets to environment variables instead.",
      { findings },
    );
  }
}

/** Shallow-clones a public repo into `destDir` without blocking the event loop. */
export async function cloneRepo(repoUrl: string, destDir: string, branch?: string): Promise<void> {
  if (branch && !/^[A-Za-z0-9._/-]+$/.test(branch)) {
    throw new DomainError("invalid_branch", 400);
  }
  const args = ["git", "clone", "--depth", "1"];
  if (branch) args.push("--branch", branch);
  args.push("--", repoUrl, destDir);
  const res = await runCommand(args, {
    timeoutMs: CLONE_TIMEOUT_MS,
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: tmpdir(), GIT_TERMINAL_PROMPT: "0" },
  });
  if (res.exitCode !== 0) {
    throw new DomainError("git_clone_failed", 400, res.timedOut ? "git clone timed out" : res.stderr.slice(0, 400));
  }
}

/** Whether the files' root `package.json` has a `build` script. */
export function hasBuildScript(files: DeployFiles): boolean {
  const pkg = files["package.json"];
  if (!pkg) return false;
  try {
    return Boolean((JSON.parse(fileText(pkg) ?? "{}") as { scripts?: Record<string, string> }).scripts?.["build"]);
  } catch {
    return false;
  }
}

/** Builds run in this process only in development (EASIER_ALLOW_INPROCESS_BUILD=true). */
export function inProcessBuildsAllowed(): boolean {
  return process.env["EASIER_ALLOW_INPROCESS_BUILD"] === "true";
}

export const BUILDS_REFUSED_MESSAGE =
  "In-process builds are disabled in production for security, and isolated static builds (CodeBuild) aren't " +
  "available for this app in this environment. Upload the prebuilt output (e.g. the dist/ folder) instead.";

/** A build was asked for (`build = true`, or a request with `build: true`) but this app can't be built here. */
export const BUILD_UNAVAILABLE_MESSAGE =
  "Building on Easier isn't available for this app in this environment. Deploy the prebuilt output (e.g. the dist/ " +
  "folder) instead, or remove `build` from the request and from easier.toml.";

/** Most static builds an owner may have running at once (across their apps); more are refused until one ends. */
export const MAX_STATIC_BUILDS_PER_OWNER = 2;

/**
 * Where a deploy's files come from, and what it asked for: a git source (a linked repository, a push, a pull request's
 * preview, `deploy-github`) is built unless its easier.toml says `build = false`; an upload (dashboard, CLI, MCP,
 * API) is published as it is unless `build` is true (the request's, else easier.toml's `build = true`).
 */
export interface BuildChoice {
  readonly source?: "git" | "upload";
  readonly build?: boolean;
}

/** The files' easier.toml, or none when it is missing or invalid (publish refuses an invalid one itself). */
function manifestOrNone(files: DeployFiles): EasierManifest | undefined {
  try {
    return parseManifest(files);
  } catch {
    return undefined;
  }
}

/** Whether `choice` asks for the files' build script to run (before any check of whether it can here). */
export function wantsBuild(files: DeployFiles, choice: BuildChoice = {}): boolean {
  const manifest = manifestOrNone(files);
  if (choice.source === "git") return manifest?.build !== false;
  return choice.build ?? manifest?.build === true;
}

/**
 * What a repository's files need before `publish`: `publish` when they have no build script, easier.toml says
 * `build = false`, or they are a server release (published as they are: the container builder builds the image from
 * the source, and never runs a `build` script, so a `build_failed` from building it here would be wrong), `codebuild`
 * when `publish` builds them in isolated CodeBuild, and `local` otherwise (`buildProjectIfNeeded`: built in this
 * process in development, refused in production).
 */
export function gitBuildMode(
  deploys: Pick<DeployPipeline, "needsBuild">,
  app: Pick<AppRecord, "env_id" | "owner_email">,
  files: DeployFiles,
): "publish" | "codebuild" | "local" {
  if (!hasBuildScript(files) || isDynamicRelease(files) || manifestOrNone(files)?.build === false) return "publish";
  return deploys.needsBuild(app, files, { source: "git" }) ? "codebuild" : "local";
}

/** The folder easier.toml's `[static] output` names, normalised; null when it names none or isn't a plain relative folder. */
export function staticOutputDir(manifest: EasierManifest | undefined): string | null {
  const raw = manifest?.static?.output?.trim();
  if (!raw) return null;
  const dir = raw.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  // Any `..` is refused, not only a `..` segment: the buildspec's check (`*..*`, easier-dataplane.yaml) is the same rule.
  if (!/^[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/.test(dir) || dir.includes("..") || dir.split("/").some((part) => part === ".")) {
    throw new DomainError(
      "invalid_manifest",
      422,
      "easier.toml's [static] output must be a folder inside the project, like dist or build/client.",
    );
  }
  return dir;
}

/**
 * Runs `bun install && bun run build` for repos with a build script (dev only) and returns the directory to publish.
 * In production a build runs in isolated CodeBuild instead (`codeBuild`: the pipeline builds the source it is given, see
 * `DeployPipeline.publish`), so the repository itself is returned; without CodeBuild the build is refused.
 */
export async function buildProjectIfNeeded(repoDir: string, options: { readonly codeBuild?: boolean } = {}): Promise<string> {
  const pkgPath = join(repoDir, "package.json");
  if (!existsSync(pkgPath)) return repoDir;
  let pkg: { scripts?: Record<string, string> };
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
  } catch {
    return repoDir;
  }
  if (!pkg.scripts?.["build"]) return repoDir;

  // Never run untrusted builds inside the production Control Plane.
  if (!inProcessBuildsAllowed()) {
    if (options.codeBuild) return repoDir;
    throw new DomainError("build_failed", 422, BUILDS_REFUSED_MESSAGE);
  }

  // Zero-secret build env: never expose Control Plane secrets to user builds.
  const env = {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: repoDir,
    NODE_ENV: "production",
    CI: "true",
  };
  const install = await runCommand(["bun", "install"], { cwd: repoDir, env, timeoutMs: INSTALL_TIMEOUT_MS });
  if (install.exitCode !== 0) {
    throw new DomainError("build_failed", 422, `bun install failed:\n${install.stderr.slice(-1200)}`);
  }
  const build = await runCommand(["bun", "run", "build"], { cwd: repoDir, env, timeoutMs: BUILD_TIMEOUT_MS });
  if (build.exitCode !== 0) {
    throw new DomainError("build_failed", 422, `bun run build failed:\n${(build.stderr || build.stdout).slice(-1200)}`);
  }
  for (const candidate of ["dist", "build", "out", ".output/public", "public"]) {
    const full = join(repoDir, candidate);
    if (existsSync(join(full, "index.html"))) return full;
  }
  return repoDir;
}

export interface PublishResult {
  readonly app: AppRecord;
  readonly release: ReleaseRecord;
  /**
   * Set when the release is being built (a server release for its runtime, or a static site in CodeBuild); it goes
   * live once the build is deployed or its output published.
   */
  readonly build?: BuildRecord;
}

export interface DeployPipeline {
  publish(
    app: AppRecord,
    actor: UserRecord,
    actorType: "human" | "agent" | "git",
    files: DeployFiles,
    options?: {
      /**
       * A deploy from GitHub's fence (store/deploy-fence.ts): checked when the release is created and again in the
       * transaction that activates it (here, or when its build is deployed): a stale one publishes nothing
       * (`deploy_superseded`).
       */
      readonly fence?: DeployFence;
    } & BuildChoice,
  ): Promise<PublishResult>;
  /** Keeps each app's last releases (release-pruning.ts); also run after an app is deleted. */
  readonly pruner: ReleasePruner;
  /**
   * Whether a static site of `app` with a build script is built in isolated CodeBuild here (in production: a static
   * build project is configured). Callers that fetch a repository then hand its source to `publish` unbuilt
   * (`buildProjectIfNeeded`'s `codeBuild`); `needsBuild` says which files `publish` builds.
   */
  buildsStatically(app: Pick<AppRecord, "env_id" | "owner_email">): boolean;
  /**
   * Whether `publish` builds `files` (a static site's source with a build script) rather than publishing them as they
   * are, for a deploy with `choice` (`BuildChoice`).
   */
  needsBuild(app: Pick<AppRecord, "env_id" | "owner_email">, files: DeployFiles, choice?: BuildChoice): boolean;
  /**
   * Which releases apps owned by `ownerEmail` may deploy here, by the same rules `publish` refuses with: `server`
   * (a server entrypoint), `sqlite` (a server app using SQLite) and `websockets` (Streamlit or Gradio). Lets a
   * caller say so before creating anything (the template gallery).
   */
  runtimeSupport(ownerEmail: string): RuntimeSupport;
}

export interface RuntimeSupport {
  readonly server: boolean;
  readonly sqlite: boolean;
  /** A server app that needs WebSockets (Streamlit, Gradio), which only the container tier serves. */
  readonly websockets: boolean;
}

/** Rejects with the signal's reason once it's aborted. */
function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** Comma-separated owner emails; `*` is everyone, empty or unset is nobody. */
export function ownerAllowlist(raw: string | undefined): (app: Pick<AppRecord, "owner_email">) => boolean {
  const allowed = new Set(
    (raw ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
  return (app) => allowed.has("*") || allowed.has(app.owner_email.toLowerCase());
}

/**
 * With `lambdaRuntime`, server releases are built and run on AWS Lambda, and with `containerRuntime` too, those using
 * SQLite run on ECS with their data on EFS; otherwise they activate right away.
 */
/** A flagged release whose app became public-like while it uploaded (see the static activation). */
class FlaggedAtActivation extends Error {
  constructor(readonly app: AppRecord) {
    super("content_flagged");
  }
}

/** The static build being published was superseded (failed by a newer deploy or a rollback) before it went live. */
class BuildSuperseded extends Error {
  constructor() {
    super("build_superseded");
  }
}

export function createDeployPipeline(
  store: ControlPlaneStore,
  sse: IapSseHub,
  lambdaRuntime?: LambdaRuntime,
  containerRuntime?: ContainerRuntime,
  /** The bucket releases are uploaded to (tests); default `EASIER_S3_BUCKET`. */
  bucket?: { readonly client: Pick<S3Client, "send">; readonly name: string; readonly uploadDeadlineMs?: number },
  /** Hooks for safety/abuse notifications when a deploy is refused by the static scan. */
  hooks?: {
    readonly onContentFlagged?: (app: AppRecord, summary: string) => Promise<string>;
    /**
     * Crons are scheduled (cron-scheduler.ts): a release's `[[crons]]` must be schedulable (422 `invalid_cron`) and
     * fit the owner's plan. Off, they're stored as written and only "Run now" runs them, as before scheduling.
     */
    readonly cronsScheduled?: boolean;
  },
): DeployPipeline {
  const s3Bucket = bucket?.name ?? process.env["EASIER_S3_BUCKET"] ?? "";
  const s3 = bucket?.client ?? (s3Bucket ? new S3Client({ region: process.env["AWS_REGION"] ?? "eu-west-1" }) : null);
  const dynamicRuntimeEnabled =
    process.env["EASIER_DYNAMIC_RUNTIME"] === "true" || process.env["NODE_ENV"] !== "production";
  // App owners allowed to deploy server releases, and (among them) SQLite apps on ECS.
  const lambdaAllowed = ownerAllowlist(process.env["EASIER_DYNAMIC_RUNTIME_ALLOWLIST"]);
  // Owners whose static sites are built on Easier while that rolls out (empty or unset: nobody).
  const staticBuildAllowed = ownerAllowlist(process.env["EASIER_STATIC_BUILD_ALLOWLIST"]);
  const containerAllowed = ownerAllowlist(process.env["EASIER_CONTAINER_RUNTIME_ALLOWLIST"]);
  const pruner = new ReleasePruner(store, s3 ? s3ReleaseArtifacts(s3, s3Bucket) : null);

  // Uploads have a deadline (and each file's request a timeout), well within the hour after which the pruner removes
  // an upload's files even if it was never marked settled (UNPUBLISHED_GRACE_MS, store/releases.ts).
  const uploadDeadlineMs = bucket?.uploadDeadlineMs ?? UPLOAD_DEADLINE_MS;
  const uploadRelease = async (appId: string, release: ReleaseRecord, files: DeployFiles) => {
    if (!s3) return;
    const prefix = release.runtime_tier === "static" ? "static" : "releases";
    const deadline = AbortSignal.timeout(uploadDeadlineMs);
    for (const [path, bytes] of Object.entries(files)) {
      const request = AbortSignal.timeout(Math.min(UPLOAD_REQUEST_TIMEOUT_MS, uploadDeadlineMs));
      const signal = AbortSignal.any([deadline, request]);
      try {
        signal.throwIfAborted();
        const put = s3.send(
          new PutObjectCommand({
            Bucket: s3Bucket,
            Key: `apps/${appId}/${prefix}/${release.id}/${path}`,
            Body: bytes,
            ContentType: mimeFor(path),
          }),
          { abortSignal: signal as never },
        );
        // The SDK looks at the signal only once it has credentials, so the wait is bounded here, credential lookup
        // included. A PUT that still completes after this lands as a late write, which the pruner's second look
        // removes (release-pruning.ts).
        put.catch(() => {});
        await Promise.race([put, rejectOnAbort(signal)]);
      } catch (err) {
        if (!deadline.aborted && !request.aborted) throw err;
        throw new DomainError(
          "upload_timed_out",
          504,
          "Uploading the release's files took too long, so nothing was published. Large folders or a slow connection " +
            "can cause this: try again, or deploy fewer or smaller files.",
        );
      }
    }
  };

  /**
   * Static sites with a build script build in isolated CodeBuild where the runtime has a static build project and the
   * app's owner is on the rollout allowlist, unless builds may run in this process (development).
   */
  const buildsStatically = (app: Pick<AppRecord, "env_id" | "owner_email">): boolean =>
    Boolean(lambdaRuntime?.canBuildStatic(app)) && !inProcessBuildsAllowed() && staticBuildAllowed(app);
  const needsBuild = (app: Pick<AppRecord, "env_id" | "owner_email">, files: DeployFiles, choice: BuildChoice = {}): boolean =>
    buildsStatically(app) && !isDynamicRelease(files) && hasBuildScript(files) && wantsBuild(files, choice);

  // A finished static build's output goes through the same publishing as an upload (LambdaRuntime.publishStaticBuild
  // calls this under the app's lease): the secret and phishing scans, the release limits (already applied to the
  // archive), the owner's storage, the upload, the GitHub fence and the activation. The output is never trusted more
  // than uploaded files; whatever refuses it fails the build and nothing goes live.
  lambdaRuntime?.setStaticBuildPublisher(async ({ app, release, files, actor, actorType, finishBuild, guard }) => {
    scanFilesForSecrets(files);
    const scan = scanForPhishing(files);
    const finding = scan.flagged ? { summary: describeScan(scan), fingerprint: scanFingerprint(scan) } : null;
    const refuseFlagged = async (flaggedApp: AppRecord, summary: string) => {
      const reportId = await hooks?.onContentFlagged?.(flaggedApp, summary);
      return contentFlaggedError({ summary, context: "deploy", reportId });
    };
    // The build may be superseded at any moment (a newer deploy, a rollback, a newer push): every change to the app or
    // the release below is made only while `guard` holds, checked inside the transaction that makes it. A
    // superseded build's output changes nothing (it never flags an app that serves a newer, clean release).
    if (finding) {
      const flag = await store.abuse.flagReleaseBeforePublish(app.id, finding, actor.email, guard);
      if (flag.superseded) return;
      if (flag.refused) throw await refuseFlagged(flag.app, finding.summary);
      const staged = await store.releases.setContentFlag(release, finding, guard).catch(async (err: unknown) => {
        if (err instanceof DomainError && err.code === "content_flagged") {
          throw await refuseFlagged((await store.apps.getById(app.id)) ?? app, finding.summary);
        }
        throw err;
      });
      if (!staged) return;
    }
    const built = await store.releases.replaceFiles(app, release, files, actor, guard);
    if (!built) return;
    try {
      await store.releases.markUploading(built.id);
      let uploaded = false;
      try {
        await uploadRelease(app.id, built, files);
        uploaded = true;
      } finally {
        await store.releases.markUploadSettled(built.id, uploaded);
      }
      if (!(await store.releases.fenceHolds(store.db, built))) throw deploySuperseded();
      // An older release still building must not go live after this one.
      await lambdaRuntime!.supersedeOlder(app.id, Number(built.seq_num));
      const updated = await store.releases.activate(app, built, actor, actorType, "deployed", async (tx) => {
        // The build itself ends first: superseded meanwhile, nothing goes live (the activation rolls back, and no
        // report is filed for output that was never going to be served).
        if (!(await finishBuild(tx))) throw new BuildSuperseded();
        if (!(await store.releases.fenceHolds(tx, built))) throw deploySuperseded();
        if (finding) {
          const now = await store.apps.getById(app.id, tx);
          if (now && !isClearedFor(now, finding.fingerprint) && isPublicLikeVisibility(now.visibility, now.org_domain)) {
            throw new FlaggedAtActivation(now);
          }
        }
        await containerRuntime?.leaveTierInTx(tx, app.id, actor);
        await publishAppChangeInTx(store, sse, tx, app.id, { acl: true, secrets: false });
      });
      containerRuntime?.kick();
      sse.broadcast({ type: "app.secrets", app_id: updated.id }, updated.env_id);
    } catch (err) {
      if (err instanceof BuildSuperseded) return;
      if (err instanceof FlaggedAtActivation && finding) throw await refuseFlagged(err.app, finding.summary);
      throw err;
    } finally {
      // Published, or its files (if any went up) are cleaned up as a pruned release's.
      pruner.pruneLater(app.id);
    }
  });

  return {
    pruner,
    buildsStatically,
    needsBuild,
    runtimeSupport(ownerEmail) {
      const owner = { owner_email: ownerEmail };
      // Mirrors publish's refusals below: with Lambda, the allowlists decide (SQLite also needs the container runtime);
      // without it, server releases run only where the dynamic runtime is enabled (dev, or EASIER_DYNAMIC_RUNTIME).
      if (!lambdaRuntime) {
        return { server: dynamicRuntimeEnabled, sqlite: dynamicRuntimeEnabled, websockets: dynamicRuntimeEnabled };
      }
      const server = lambdaAllowed(owner);
      const containers = server && Boolean(containerRuntime) && containerAllowed(owner);
      return { server, sqlite: containers, websockets: containers };
    },
    async publish(app, actor, actorType, files, options = {}) {
      scanFilesForSecrets(files);
      // A static site's source that is built here isn't scanned for phishing: what it builds is (below, and again
      // when its output is published), which is what gets served.
      const choice: BuildChoice = { ...(options.source ? { source: options.source } : {}), ...(options.build !== undefined ? { build: options.build } : {}) };
      const building = needsBuild(app, files, choice);
      const scan = building ? null : scanForPhishing(files);
      const finding = scan?.flagged ? { summary: describeScan(scan), fingerprint: scanFingerprint(scan) } : null;
      const manifest = parseManifest(files);
      // A build an upload asked for (not a git source's default) that can't run here is refused, never skipped. That
      // holds in development too: an upload isn't built in this process (only a git checkout is, `buildProjectIfNeeded`),
      // so with in-process builds allowed it is refused all the same, not published unbuilt.
      const asked = choice.source !== "git" && (choice.build ?? manifest?.build) === true;
      if (asked && !building && hasBuildScript(files) && !isDynamicRelease(files)) {
        throw new DomainError("build_unavailable", 422, BUILD_UNAVAILABLE_MESSAGE);
      }
      const outputDir = building ? staticOutputDir(manifest) : null;
      // Checked before anything else changes; counted against the plan when the release is created.
      const crons = hooks?.cronsScheduled ? checkCrons(manifest?.crons) : null;
      const dynamic = isDynamicRelease(files);
      if (dynamic && lambdaRuntime && !lambdaAllowed(app)) {
        throw new DomainError(
          "dynamic_runtime_unavailable",
          422,
          "Server apps are in limited preview in this environment. Deploy prebuilt static files for now.",
        );
      }
      // Two things send a server release to the container tier (ECS): SQLite (its data lives on EFS) and WebSockets
      // (Streamlit, Gradio: Lambda can't serve them). An app already there stays there: nothing but a static deploy
      // stops its task (a Lambda release would leave it running), and a rollback across the tiers is refused.
      const usesSqlite = dynamic && releaseDbEngine(app, files) === "sqlite";
      const usesWebSockets = dynamic && releaseNeedsWebSockets(files);
      const containerAvailable = Boolean(lambdaRuntime && containerRuntime && containerAllowed(app));
      const container = dynamic && containerAvailable && (usesSqlite || usesWebSockets || app.runtime_tier === "container");
      if (dynamic && lambdaRuntime && app.runtime_tier === "container" && !container) {
        // A Lambda release would leave the app's ECS task (and its capacity slot) running: Lambda activation never
        // stops a container task, only a static deploy does. So it isn't moved silently. Checked first: for an app
        // already on containers this is the accurate reason, whatever the release uses.
        throw new DomainError(
          "container_runtime_unavailable",
          422,
          "This app runs on Amazon ECS (containers: a database, Streamlit or Gradio), and containers aren't available for it right now (they're not enabled for its owner here). Deploying a server release to AWS Lambda instead would leave its container running, so this deploy is refused. Ask the owner to get containers enabled again, or deploy a static release to stop the container first.",
        );
      }
      if (usesSqlite && lambdaRuntime && !container) {
        throw new DomainError(
          "persistent_storage_unavailable",
          422,
          "This app uses SQLite, which needs persistent storage. Apps using SQLite will run on ECS with persistent storage soon; for now only stateless server apps can be deployed here.",
        );
      }
      if (usesWebSockets && lambdaRuntime && !container) {
        throw new DomainError(
          "websocket_runtime_unavailable",
          422,
          "This app uses Streamlit or Gradio, which need WebSockets, and only apps on Amazon ECS (containers) serve those: AWS Lambda can't, so its page would never connect. Containers aren't enabled for this account here yet. For now, deploy an app that doesn't need WebSockets (a static site, or a server app with plain HTTP requests).",
        );
      }
      if (dynamic && !lambdaRuntime && !dynamicRuntimeEnabled) {
        throw new DomainError(
          "dynamic_runtime_unavailable",
          422,
          "This environment only serves static releases (no server runtime is configured). Remove what makes this a server app (a root server.ts, index.ts, server.js, index.js or app.py; a package.json with no build script that lists a server framework such as express or hono in dependencies and has a start script or a main file, or whose start script is node <file>; Next.js in server mode; a top-level .py file that imports flask, fastapi, streamlit or another web framework) or deploy prebuilt static files.",
        );
      }
      // A Python project's pyproject.toml is turned into pip requirements for the build (store/python-requirements.ts);
      // one that pins a dependency where the builder can't install it from is refused now (422), before any build.
      if (dynamic && lambdaRuntime && serverImageLang(files) === "python") pythonRequirements(files);
      const envSchemaFile = files[".env.schema"];
      const envSchemaText = envSchemaFile ? fileText(envSchemaFile) : null;
      const parsedEnvSchema = envSchemaText ? parseEnvSchema(envSchemaText) : undefined;

      if (building) {
        // The site's source is built in CodeBuild; its output is published when the build succeeds (the app keeps
        // serving its current release until then). The release is created with its build: its minutes are reserved.
        const staticRelease = await store.releases.create(app, actor, files, {
          actorType,
          parsedEnvSchema,
          manifest,
          staticBuild: {
            outputKey: LambdaRuntime.staticBuildKeys(app.id).output,
            maxInFlightOfOwner: MAX_STATIC_BUILDS_PER_OWNER,
          },
          ...(options.fence ? { fence: options.fence } : {}),
          ...(crons
            ? {
                crons: {
                  count: crons.length,
                  shortestMinutes: crons.length ? Math.min(...crons.map((c) => c.schedule.minIntervalMinutes)) : null,
                },
              }
            : {}),
        });
        try {
          const build = await lambdaRuntime!.startStaticBuild(app, staticRelease, files, actor, actorType, {
            outputDir,
          });
          pruner.pruneLater(app.id);
          return { app: (await store.apps.getById(app.id)) ?? app, release: staticRelease, build };
        } catch (err) {
          // A build that may still be running with nothing stopping it keeps its release: its build row tracks it
          // (and its reservation) until the reconcile loop fails it as stuck.
          if (!(err instanceof BuildMayStillRun)) {
            await store.releases
              .discard(staticRelease)
              .catch((cleanupErr) => console.error("[deploy] discard failed:", cleanupErr));
          }
          throw err;
        }
      }

      // Stage → upload → activate: the app never points at a release whose artifacts are missing. Creating the release
      // admits the deploy (the owner's quotas, under their account's lock); a refused one changes nothing.
      // Releases built for a runtime aren't uploaded here; the others' files go to the bucket, recorded as uploading
      // from the release's creation on, so no cleanup removes them while files may still arrive.
      const uploads = Boolean(s3) && !(dynamic && lambdaRuntime);
      // A flagged release (once the deploy is otherwise valid) flags its app before anything is uploaded — under the
      // owner's lock, so a widening racing this deploy either sees the flag or is seen here — and is refused when the
      // app is public-like.
      if (finding) {
        const flag = await store.abuse.flagReleaseBeforePublish(app.id, finding, actor.email);
        if (flag.refused) {
          const reportId = await hooks?.onContentFlagged?.(flag.app, finding.summary);
          throw contentFlaggedError({ summary: finding.summary, context: "deploy", reportId });
        }
      }
      // The findings are kept on the release (its activation and a rollback to it follow them) and applied to the
      // app again with its creation: a clean release going live since the check above never leaves the app
      // unflagged while this one may still go live.
      const release = await store.releases
        .create(app, actor, files, {
          actorType,
          parsedEnvSchema,
          manifest,
          uploading: uploads,
          ...(container ? { serverTier: "container" as const } : {}),
          ...(finding ? { contentFlag: finding } : {}),
          ...(options.fence ? { fence: options.fence } : {}),
          ...(crons
            ? {
                crons: {
                  count: crons.length,
                  shortestMinutes: crons.length ? Math.min(...crons.map((c) => c.schedule.minIntervalMinutes)) : null,
                },
              }
            : {}),
        })
        .catch(async (err: unknown) => {
          if (finding && err instanceof DomainError && err.code === "content_flagged") {
            const now = (await store.apps.getById(app.id)) ?? app;
            const reportId = await hooks?.onContentFlagged?.(now, finding.summary);
            throw contentFlaggedError({ summary: finding.summary, context: "deploy", reportId });
          }
          throw err;
        });
      if (container) {
        // A container app holds a capacity slot from its first deploy on: refused when none is left, and then the
        // release goes too (it was never published).
        try {
          await containerRuntime!.reserveCapacity(app, actor);
        } catch (err) {
          await store.releases
            .discard(release)
            .catch((cleanupErr) => console.error("[deploy] discard failed:", cleanupErr));
          throw err;
        }
      }
      if (dynamic && lambdaRuntime) {
        try {
          // The app keeps serving its current release until the build is deployed (see LambdaRuntime and
          // ContainerRuntime).
          const build = await lambdaRuntime.startBuild(app, release, files, actor, actorType);
          // Admitted for good (its build row protects it): older releases beyond the kept ones can go.
          pruner.pruneLater(app.id);
          return { app: (await store.apps.getById(app.id)) ?? app, release, build };
        } catch (err) {
          await store.releases
            .discard(release)
            .catch((cleanupErr) => console.error("[deploy] discard failed:", cleanupErr));
          throw err;
        }
      }
      let updated: AppRecord;
      try {
        let uploaded = false;
        try {
          await uploadRelease(app.id, release, files);
          uploaded = true;
        } finally {
          if (uploads) await store.releases.markUploadSettled(release.id, uploaded);
        }
        // A deploy from GitHub replaced (or unlinked) while it uploaded supersedes nothing and never goes live.
        if (options.fence && !(await store.releases.fenceHolds(store.db, release))) throw deploySuperseded();
        // An older release still building must not go live after this one.
        if (lambdaRuntime) await lambdaRuntime.supersedeOlder(app.id, Number(release.seq_num));
        // A container app leaving the container tier: its task stops once this commits. The IAPs' route and ACL events
        // commit with the activation.
        updated = await store.releases.activate(app, release, actor, actorType, "deployed", async (tx) => {
          // Checked again where it counts: in the transaction that makes it live.
          if (!(await store.releases.fenceHolds(tx, release))) throw deploySuperseded();
          // A flagged release checked before its upload may meet a different app now (a clean release went live
          // meanwhile, lifting the flag, and the app was widened): refused again if the app is public-like now.
          if (finding) {
            const now = await store.apps.getById(app.id, tx);
            if (now && !isClearedFor(now, finding.fingerprint) && isPublicLikeVisibility(now.visibility, now.org_domain)) {
              throw new FlaggedAtActivation(now);
            }
          }
          await containerRuntime?.leaveTierInTx(tx, app.id, actor);
          await publishAppChangeInTx(store, sse, tx, app.id, { acl: true, secrets: false });
        });
      } catch (err) {
        // Never leave a half-published release behind as a rollback target. One with files in the bucket is kept as
        // their cleanup record (pruned), and the pruner removes them now.
        await store.releases
          .discard(release)
          .catch((cleanupErr) => console.error("[deploy] discard failed:", cleanupErr));
        pruner.pruneLater(app.id);
        if (err instanceof FlaggedAtActivation && finding) {
          const reportId = await hooks?.onContentFlagged?.(err.app, finding.summary);
          throw contentFlaggedError({ summary: finding.summary, context: "deploy", reportId });
        }
        throw err;
      }

      containerRuntime?.kick();
      // Published: older releases beyond the kept ones can go (never before: a refused deploy prunes nothing).
      pruner.pruneLater(app.id);
      // Activation rewrote the runtime config from the release's env schema (after its commit): cached copies go now.
      sse.broadcast({ type: "app.secrets", app_id: updated.id }, updated.env_id);
      return { app: updated, release };
    },
  };
}
