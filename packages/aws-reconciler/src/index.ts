import { extname, normalize } from "node:path";
import {
  CloudWatchLogsClient,
  CreateLogGroupCommand,
  GetLogEventsCommand,
  PutRetentionPolicyCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import {
  BatchGetBuildsCommand,
  CodeBuildClient,
  StartBuildCommand,
  StopBuildCommand,
  type Build,
} from "@aws-sdk/client-codebuild";
import { CreateRoleCommand, GetRoleCommand, IAMClient, PutRolePolicyCommand, type Role } from "@aws-sdk/client-iam";
import {
  CreateFunctionCommand,
  GetFunctionCommand,
  LambdaClient,
  UpdateFunctionCodeCommand,
  PublishVersionCommand,
  UpdateFunctionConfigurationCommand,
  type FunctionConfiguration,
} from "@aws-sdk/client-lambda";
import { ECRClient } from "@aws-sdk/client-ecr";
import { ECSClient } from "@aws-sdk/client-ecs";
import { EFSClient } from "@aws-sdk/client-efs";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PutSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { ServiceDiscoveryClient } from "@aws-sdk/client-servicediscovery";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { fromIni, fromTemporaryCredentials } from "@aws-sdk/credential-providers";
import { Cause, Context, Data, Effect, Exit, Layer } from "effect";
import type { DatabaseEngine, RuntimeTier } from "@easier/schema";
import {
  describeEcsServiceWith,
  describeTasksWith,
  ensureAccessPointWith,
  ensureDiscoveryServiceWith,
  ensureEcsServiceWith,
  ensureTaskRoleWith,
  getInstancesHealthWith,
  listServiceTasksWith,
  registerTaskDefinitionWith,
  stopTaskWith,
  updateEcsServiceWith,
  type AccessPointRef,
  type AppTaskDefinitionSpec,
  type EnsureAccessPointInput,
  type EnsureDiscoveryServiceInput,
  type EnsureEcsServiceInput,
  type EnsureTaskRoleInput,
  type ServiceObservation,
  type TaskObservation,
  type UpdateEcsServiceInput,
} from "./containers.ts";
import { purgeStepWith, type PurgeStep } from "./purge.ts";
import { tagAppResourcesWith, type TagAppResourcesInput, type TagAppResourcesResult } from "./tags.ts";

export * from "./containers.ts";
export * from "./purge.ts";
export * from "./tags.ts";

export class StsAssumeRoleError extends Data.TaggedError("StsAssumeRoleError")<{
  readonly roleArn: string;
  readonly reason: string;
}> {}

export class ReconcileError extends Data.TaggedError("ReconcileError")<{
  readonly appId: string;
  readonly reason: string;
  /** HTTP status of AWS's answer; absent when there was none (timeout, network error) or it wasn't an AWS error. */
  readonly httpStatus?: number;
  /** AWS error name (e.g. AccessDeniedException). */
  readonly code?: string;
}> {}

export interface EnvironmentCredentials {
  readonly accountId: string;
  readonly region: string;
  readonly roleArn: string;
  readonly externalId: string;
  readonly awsProfile?: string;
}

export interface ReconcileAppInput {
  readonly env: EnvironmentCredentials;
  readonly appId: string;
  readonly shortId: string;
  readonly runtimeTier: RuntimeTier;
  readonly dbEngine: DatabaseEngine;
  readonly releaseId: string;
  readonly artifactRef: string;
}

export interface UploadStaticReleaseInput {
  readonly env: EnvironmentCredentials;
  readonly bucketName: string;
  readonly appId: string;
  readonly releaseId: string;
  readonly files: Record<string, string>;
}

export interface UploadStaticReleaseResult {
  readonly s3Prefix: string;
  readonly uploadedCount: number;
}

export interface TriggerContainerBuildInput {
  readonly env: EnvironmentCredentials;
  readonly projectName: string;
  readonly appId: string;
  readonly releaseId: string;
  readonly sourceS3Key: string;
  /** Overrides the project's SHIM_IMAGE (the runtime shim image every app image is wrapped with). */
  readonly shimImage?: string;
  /**
   * The control plane's decision of what image to build (`EASIER_APP_LANG`), so the builder doesn't guess it again from
   * the files. Absent: the builder sniffs the files (what it did before this existed).
   */
  readonly appLang?: "go" | "python" | "node" | "next";
  /**
   * The web frameworks the app's Python files import (`EASIER_PY_FRAMEWORKS`, space-separated): what the Python image
   * installs when the app has no requirements.txt or pyproject.toml. Absent: the builder greps the files for them.
   */
  readonly appFrameworks?: readonly string[];
  /** A static site's build (its own project): the bucket key the project writes the built site's archive to. */
  readonly outputS3Key?: string;
  /** A static site's build: the folder to publish (validated by the control plane; default: the usual ones). */
  readonly outputDir?: string;
  /**
   * A static site's build: presigned URLs (`presignStaticBuild`) for the source archive and the output archive. With
   * them the project needs no S3 access of its own; without, it falls back to its role's (`aws s3 cp`).
   */
  readonly sourceUrl?: string;
  readonly outputUpload?: PresignedUpload;
}

/** A presigned POST (S3 browser-based upload): the URL, and the form fields to send before the `file` field. */
export interface PresignedUpload {
  readonly url: string;
  readonly fields: Readonly<Record<string, string>>;
}

export interface PresignStaticBuildInput {
  readonly env: EnvironmentCredentials;
  readonly bucketName: string;
  /** The one object the source URL may read. */
  readonly sourceS3Key: string;
  /** The one object the output upload may write. */
  readonly outputS3Key: string;
  /** How long both are valid, in seconds. */
  readonly expiresInSeconds: number;
  /** The output upload is refused above this many bytes (and for an empty body). */
  readonly maxOutputBytes: number;
  /** The release (or build) id: part of the STS session name, so CloudTrail ties each URL's signer to its build. */
  readonly sessionLabel?: string;
}

export interface PresignedStaticBuild {
  readonly sourceUrl: string;
  readonly outputUpload: PresignedUpload;
}

export interface GetContainerBuildsInput {
  readonly env: EnvironmentCredentials;
  readonly buildIds: readonly string[];
}

export interface ContainerBuildStatus {
  readonly id: string;
  /** Builds CodeBuild no longer knows about are reported as FAILED. */
  readonly status: "IN_PROGRESS" | "SUCCEEDED" | "FAILED";
  /** Short failure description (the failed phase and its message); never contains build environment values. */
  readonly reason?: string;
  /** Where CodeBuild wrote the build's log. */
  readonly logGroupName?: string;
  readonly logStreamName?: string;
}

export interface GetBuildLogTailInput {
  readonly env: EnvironmentCredentials;
  readonly logGroupName: string;
  readonly logStreamName: string;
  readonly lines: number;
}

export interface StopContainerBuildInput {
  readonly env: EnvironmentCredentials;
  readonly buildId: string;
}

export interface UploadBuildSourceInput {
  readonly env: EnvironmentCredentials;
  readonly bucketName: string;
  readonly key: string;
  readonly body: Uint8Array;
}

export interface ReadBuildOutputInput {
  readonly env: EnvironmentCredentials;
  readonly bucketName: string;
  readonly key: string;
  /** Larger objects are refused (`BuildOutputTooLarge`) before their body is read. */
  readonly maxBytes: number;
}

export interface EnsureAppExecutionRoleInput {
  readonly env: EnvironmentCredentials;
  readonly roleName: string;
  readonly appId: string;
  readonly permissionsBoundaryArn: string;
  /** The app's CloudWatch log group (created here); the role may only write to it. */
  readonly logGroupName: string;
  readonly logRetentionDays?: number;
  /** Called right before every AWS mutation; throwing aborts (e.g. the caller lost its lease). */
  readonly beforeMutation?: () => Promise<void>;
}

export interface DeployLambdaImageInput {
  readonly env: EnvironmentCredentials;
  readonly functionName: string;
  readonly roleArn: string;
  readonly imageUri: string;
  readonly memoryMb: number;
  readonly timeoutSeconds: number;
  readonly environment: Readonly<Record<string, string>>;
  readonly logGroupName: string;
  /** How long to wait for the function to become ready after each change. */
  readonly waitTimeoutMs?: number;
  /** Called right before every AWS mutation; throwing aborts (e.g. the caller lost its lease). */
  readonly beforeMutation?: () => Promise<void>;
}

/** Inputs of the container-app operations, performed as the environment role. */
type WithEnv<T> = T & { readonly env: EnvironmentCredentials };

export interface EcsServiceRef {
  readonly env: EnvironmentCredentials;
  readonly cluster: string;
  readonly serviceName: string;
}

export interface AwsReconcilerService {
  readonly verifyEnvironmentRole: (
    env: EnvironmentCredentials,
  ) => Effect.Effect<{ readonly verified: true; readonly assumedRoleArn?: string }, StsAssumeRoleError>;

  readonly reconcileApp: (
    input: ReconcileAppInput,
  ) => Effect.Effect<{ readonly releaseId: string }, ReconcileError | StsAssumeRoleError>;

  readonly uploadStaticRelease: (
    input: UploadStaticReleaseInput,
  ) => Effect.Effect<UploadStaticReleaseResult, ReconcileError | StsAssumeRoleError>;

  readonly triggerContainerBuild: (
    input: TriggerContainerBuildInput,
  ) => Effect.Effect<{ readonly buildId: string }, ReconcileError | StsAssumeRoleError>;

  /** Stops a running build; builds that already finished are left alone. */
  readonly stopContainerBuild: (
    input: StopContainerBuildInput,
  ) => Effect.Effect<void, ReconcileError | StsAssumeRoleError>;

  readonly getContainerBuilds: (
    input: GetContainerBuildsInput,
  ) => Effect.Effect<readonly ContainerBuildStatus[], ReconcileError | StsAssumeRoleError>;

  /** The last `lines` log events of a build (oldest first). */
  readonly getBuildLogTail: (
    input: GetBuildLogTailInput,
  ) => Effect.Effect<readonly string[], ReconcileError | StsAssumeRoleError>;

  readonly uploadBuildSource: (
    input: UploadBuildSourceInput,
  ) => Effect.Effect<void, ReconcileError | StsAssumeRoleError>;

  /**
   * The URLs a static build reads its source from and writes its output to, so its role needs no S3 or KMS access:
   * a GET for exactly `sourceS3Key` and a POST policy for exactly `outputS3Key` with a 1..`maxOutputBytes` body. Signed
   * with a session that outlives `expiresInSeconds` (the environment role's cached 15-minute one would cut them short).
   */
  readonly presignStaticBuild: (
    input: PresignStaticBuildInput,
  ) => Effect.Effect<PresignedStaticBuild, ReconcileError | StsAssumeRoleError>;

  /**
   * A finished static build's output archive, or null when the build wrote none. Fails (reason `BuildOutputTooLarge`)
   * for one over `maxBytes`, without reading it.
   */
  readonly readBuildOutput: (
    input: ReadBuildOutputInput,
  ) => Effect.Effect<Uint8Array | null, ReconcileError | StsAssumeRoleError>;

  /** Creates (or verifies) the app's Lambda execution role under the permissions boundary, plus its log group. */
  readonly ensureAppExecutionRole: (
    input: EnsureAppExecutionRoleInput,
  ) => Effect.Effect<{ readonly roleArn: string }, ReconcileError | StsAssumeRoleError>;

  /**
   * Brings `$LATEST` to the given image and configuration (the environment is replaced as a whole), then publishes it
   * as an immutable version and returns that version's ARN. Nothing invoking an existing version is affected.
   */
  readonly deployLambdaImage: (
    input: DeployLambdaImageInput,
  ) => Effect.Effect<{ readonly versionArn: string }, ReconcileError | StsAssumeRoleError>;

  /** Creates (or keeps) a log group with the given retention. */
  readonly ensureLogGroup: (
    input: WithEnv<{
      readonly logGroupName: string;
      readonly retentionDays?: number;
      readonly beforeMutation?: () => Promise<void>;
    }>,
  ) => Effect.Effect<void, ReconcileError | StsAssumeRoleError>;

  /** The app's EFS access point (created once, idempotently), once it is available. */
  readonly ensureAppAccessPoint: (
    input: WithEnv<EnsureAccessPointInput>,
  ) => Effect.Effect<AccessPointRef, ReconcileError | StsAssumeRoleError>;

  /** The app's ECS task role, allowed on its own access point only. */
  readonly ensureAppTaskRole: (
    input: WithEnv<EnsureTaskRoleInput>,
  ) => Effect.Effect<{ readonly roleArn: string; readonly created: boolean }, ReconcileError | StsAssumeRoleError>;

  readonly ensureAppDiscoveryService: (
    input: WithEnv<EnsureDiscoveryServiceInput>,
  ) => Effect.Effect<{ readonly serviceArn: string }, ReconcileError | StsAssumeRoleError>;

  /** Cloud Map's health of the app's instances, by instance id (= ECS task id). */
  readonly getAppDiscoveryHealth: (
    input: WithEnv<{ readonly serviceArn: string }>,
  ) => Effect.Effect<Readonly<Record<string, string>>, ReconcileError | StsAssumeRoleError>;

  readonly registerAppTaskDefinition: (
    input: WithEnv<{ readonly spec: AppTaskDefinitionSpec; readonly beforeMutation?: () => Promise<void> }>,
  ) => Effect.Effect<{ readonly taskDefinitionArn: string }, ReconcileError | StsAssumeRoleError>;

  /** Creates the app's ECS service at desired 0 unless it exists. */
  readonly ensureAppEcsService: (
    input: WithEnv<EnsureEcsServiceInput>,
  ) => Effect.Effect<{ readonly serviceArn: string }, ReconcileError | StsAssumeRoleError>;

  readonly updateAppEcsService: (
    input: WithEnv<UpdateEcsServiceInput>,
  ) => Effect.Effect<{ readonly deploymentId: string }, ReconcileError | StsAssumeRoleError>;

  /** Null when the service doesn't exist (or is INACTIVE). */
  readonly describeAppEcsService: (
    input: EcsServiceRef,
  ) => Effect.Effect<ServiceObservation | null, ReconcileError | StsAssumeRoleError>;

  /** Every task of the service ECS still reports, running or stopped. */
  readonly listAppEcsTasks: (
    input: EcsServiceRef,
  ) => Effect.Effect<readonly TaskObservation[], ReconcileError | StsAssumeRoleError>;

  /** Tasks of the cluster by ARN (e.g. the IAP's, for its membership); `missing` are those ECS no longer knows. */
  readonly describeEcsTasks: (
    input: WithEnv<{ readonly cluster: string; readonly taskArns: readonly string[] }>,
  ) => Effect.Effect<
    { readonly tasks: readonly TaskObservation[]; readonly missing: readonly string[] },
    ReconcileError | StsAssumeRoleError
  >;

  readonly stopAppEcsTask: (
    input: WithEnv<{
      readonly cluster: string;
      readonly taskArn: string;
      readonly reason: string;
      readonly beforeMutation?: () => Promise<void>;
    }>,
  ) => Effect.Effect<void, ReconcileError | StsAssumeRoleError>;

  /**
   * Stores `value` as the new current version of one of the environment's secrets (the IAP's data-plane token,
   * `easier/<env>/dataplane-token`). Write-only: the role can't read the secret back.
   */
  readonly putEnvironmentSecretValue: (
    input: WithEnv<{ readonly secretId: string; readonly value: string; readonly abortSignal?: AbortSignal }>,
  ) => Effect.Effect<{ readonly versionId: string }, ReconcileError | StsAssumeRoleError>;

  /** Adds the cost allocation tags to an app's resources; best effort (failures are in the result, not raised). */
  readonly tagAppResources: (
    input: WithEnv<TagAppResourcesInput>,
  ) => Effect.Effect<TagAppResourcesResult, ReconcileError | StsAssumeRoleError>;

  /**
   * One step of purging a deleted app's AWS resources (see `PurgeStep`). Idempotent: what is already gone is done.
   * AccessDenied (the role predates the purge permissions) and every other error is raised.
   */
  readonly purgeAppResource: (
    input: WithEnv<{ readonly appId: string; readonly step: PurgeStep }>,
  ) => Effect.Effect<void, ReconcileError | StsAssumeRoleError>;
}

export class AwsReconciler extends Context.Tag("@easier/AwsReconciler")<
  AwsReconciler,
  AwsReconcilerService
>() {}

function contentTypeFor(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".html":
    case ".htm":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "application/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".txt":
      return "text/plain; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

function assumeRoleCredentials(env: EnvironmentCredentials, sessionName: string, durationSeconds = 900) {
  return Effect.tryPromise({
    try: async () => {
      const sts = new STSClient({
        region: env.region,
        credentials: env.awsProfile ? fromIni({ profile: env.awsProfile }) : undefined,
        // The SDK has no default timeout (see envClients): a hung AssumeRole would stall the deploy that asked for it.
        requestHandler: { connectionTimeout: 5_000, requestTimeout: 60_000 },
      });
      const res = await sts.send(
        new AssumeRoleCommand({
          RoleArn: env.roleArn,
          RoleSessionName: sessionName,
          ExternalId: env.externalId,
          DurationSeconds: durationSeconds,
        }),
      );
      const c = res.Credentials;
      if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) {
        throw new Error("STS AssumeRole returned incomplete credentials");
      }
      return {
        accessKeyId: c.AccessKeyId,
        secretAccessKey: c.SecretAccessKey,
        sessionToken: c.SessionToken,
        expiration: c.Expiration,
        assumedRoleArn: res.AssumedRoleUser?.Arn,
      };
    },
    catch: (err) =>
      new StsAssumeRoleError({
        roleArn: env.roleArn,
        reason: err instanceof Error ? err.message : String(err),
      }),
  });
}

interface EnvClients {
  readonly codebuild: CodeBuildClient;
  readonly ecr: ECRClient;
  readonly ecs: ECSClient;
  readonly efs: EFSClient;
  readonly sd: ServiceDiscoveryClient;
  readonly lambda: LambdaClient;
  readonly iam: IAMClient;
  readonly logs: CloudWatchLogsClient;
  readonly s3: S3Client;
  readonly secrets: SecretsManagerClient;
}

const envClientCache = new Map<string, EnvClients>();

/** Clients acting as the environment role; the assumed-role credentials are cached and refreshed by the SDK. */
function envClients(env: EnvironmentCredentials): EnvClients {
  const key = JSON.stringify([env.roleArn, env.externalId, env.region, env.awsProfile ?? ""]);
  let clients = envClientCache.get(key);
  if (!clients) {
    const credentials = fromTemporaryCredentials({
      params: {
        RoleArn: env.roleArn,
        ExternalId: env.externalId,
        RoleSessionName: "easier-control-plane",
        DurationSeconds: 900,
      },
      masterCredentials: env.awsProfile ? fromIni({ profile: env.awsProfile }) : undefined,
      clientConfig: { region: env.region },
    });
    // The SDK has no default timeout; a hung call would stall the reconciler.
    const config = {
      region: env.region,
      credentials,
      requestHandler: { connectionTimeout: 5_000, requestTimeout: 60_000 },
    };
    clients = {
      codebuild: new CodeBuildClient(config),
      ecr: new ECRClient(config),
      ecs: new ECSClient(config),
      efs: new EFSClient(config),
      sd: new ServiceDiscoveryClient(config),
      lambda: new LambdaClient(config),
      iam: new IAMClient(config),
      logs: new CloudWatchLogsClient(config),
      s3: new S3Client(config),
      secrets: new SecretsManagerClient(config),
    };
    envClientCache.set(key, clients);
  }
  return clients;
}

/**
 * A static build's output archive from the bucket: null when there is none (`NoSuchKey`), `BuildOutputTooLarge` when its
 * declared length, or the bytes actually streamed, exceed `maxBytes` (the declared length is not trusted either).
 */
export async function readBuildOutputWith(
  s3: Pick<S3Client, "send">,
  input: { readonly bucketName: string; readonly key: string; readonly maxBytes: number },
): Promise<Uint8Array | null> {
  let res;
  try {
    res = await s3.send(new GetObjectCommand({ Bucket: input.bucketName, Key: input.key }));
  } catch (err) {
    if (errorName(err) === "NoSuchKey") return null;
    throw err;
  }
  if ((res.ContentLength ?? 0) > input.maxBytes) throw new Error("BuildOutputTooLarge");
  if (!res.Body) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of res.Body as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > input.maxBytes) throw new Error("BuildOutputTooLarge");
    chunks.push(chunk);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** A presigned URL stops working when the credentials that signed it expire: the session must outlive the URLs. */
export const PRESIGN_SESSION_MARGIN_SECONDS = 10 * 60;
/** STS's floor for a session, and the ceiling of a chained one (the control plane's task role assumes the env role). */
const MIN_SESSION_SECONDS = 900;
const MAX_CHAINED_SESSION_SECONDS = 3600;

const PRESIGN_SESSION_PREFIX = "easier-presign-";

/**
 * The STS session name of a presign: the prefix plus the release (or build) id, so CloudTrail shows whose URLs a signer
 * made. RoleSessionName is 2..64 characters of `[\w+=,.@-]`: anything else becomes `-`, and it is cut to fit.
 */
export function presignSessionName(label?: string): string {
  const clean = (label ?? "").replace(/[^\w+=,.@-]/g, "-");
  return `${PRESIGN_SESSION_PREFIX}${clean}`.slice(0, 64).replace(/-+$/, "") || "easier-presign";
}

export interface SigningSession {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken: string;
  readonly expiration?: Date | undefined;
}

/**
 * The presigned URLs of a static build (see `presignStaticBuild`), signed with a session of their own asked to last
 * `expiresInSeconds` plus a margin, and checked to: when STS (or a role's maximum session duration) cut it shorter than
 * the URLs, this fails rather than hand out URLs that die early. `now` is for tests.
 */
export async function presignStaticBuildWith(
  deps: {
    readonly region: string;
    readonly session: (durationSeconds: number) => Promise<SigningSession>;
    readonly now?: () => number;
  },
  input: Omit<PresignStaticBuildInput, "env">,
): Promise<PresignedStaticBuild> {
  const { expiresInSeconds } = input;
  const duration = Math.min(
    MAX_CHAINED_SESSION_SECONDS,
    Math.max(MIN_SESSION_SECONDS, expiresInSeconds + PRESIGN_SESSION_MARGIN_SECONDS),
  );
  const session = await deps.session(duration);
  const remainingSeconds = session.expiration ? (session.expiration.getTime() - (deps.now ?? Date.now)()) / 1000 : 0;
  if (remainingSeconds < expiresInSeconds) {
    throw new Error("The signing session would expire before the presigned URLs do");
  }
  const s3 = new S3Client({
    region: deps.region,
    credentials: {
      accessKeyId: session.accessKeyId,
      secretAccessKey: session.secretAccessKey,
      sessionToken: session.sessionToken,
      ...(session.expiration ? { expiration: session.expiration } : {}),
    },
  });
  const sourceUrl = await getSignedUrl(s3, new GetObjectCommand({ Bucket: input.bucketName, Key: input.sourceS3Key }), {
    expiresIn: expiresInSeconds,
  });
  // The policy pins the bucket and the exact key; the bucket's default KMS encryption applies, so no SSE fields are
  // needed from the client. The signer's own S3 and KMS permissions are what count when the object is written.
  const post = await createPresignedPost(s3, {
    Bucket: input.bucketName,
    Key: input.outputS3Key,
    Expires: expiresInSeconds,
    Conditions: [["content-length-range", 1, input.maxOutputBytes]],
  });
  return { sourceUrl, outputUpload: { url: post.url, fields: post.fields } };
}

/**
 * The environment a build gets from `StartBuild`. A static build's presigned URLs are PLAINTEXT: each grants one object
 * (the source's read, the output's write) until it expires, and the buildspec never echoes them.
 */
export function buildEnvironmentOverrides(input: TriggerContainerBuildInput) {
  return [
    { name: "APP_ID", value: input.appId, type: "PLAINTEXT" as const },
    { name: "RELEASE_ID", value: input.releaseId, type: "PLAINTEXT" as const },
    { name: "SOURCE_S3_KEY", value: input.sourceS3Key, type: "PLAINTEXT" as const },
    ...(input.outputS3Key ? [{ name: "OUTPUT_S3_KEY", value: input.outputS3Key, type: "PLAINTEXT" as const }] : []),
    ...(input.outputDir ? [{ name: "OUTPUT_DIR", value: input.outputDir, type: "PLAINTEXT" as const }] : []),
    ...(input.shimImage ? [{ name: "SHIM_IMAGE", value: input.shimImage, type: "PLAINTEXT" as const }] : []),
    ...(input.appLang ? [{ name: "EASIER_APP_LANG", value: input.appLang, type: "PLAINTEXT" as const }] : []),
    ...(input.appFrameworks && input.appFrameworks.length > 0
      ? [{ name: "EASIER_PY_FRAMEWORKS", value: input.appFrameworks.join(" "), type: "PLAINTEXT" as const }]
      : []),
    ...(input.sourceUrl ? [{ name: "SOURCE_URL", value: input.sourceUrl, type: "PLAINTEXT" as const }] : []),
    ...(input.outputUpload
      ? [
          { name: "OUTPUT_UPLOAD_URL", value: input.outputUpload.url, type: "PLAINTEXT" as const },
          { name: "OUTPUT_UPLOAD_FIELDS", value: JSON.stringify(input.outputUpload.fields), type: "PLAINTEXT" as const },
        ]
      : []),
  ];
}

function errorName(err: unknown): string | undefined {
  return (err as { name?: string } | null)?.name;
}

function describeAwsError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.name && err.name !== "Error" ? `${err.name}: ${err.message}` : err.message;
}

function awsCall<A>(appId: string, fn: () => Promise<A>): Effect.Effect<A, ReconcileError> {
  return Effect.tryPromise({
    try: fn,
    catch: (err) => {
      const httpStatus = (err as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
      const code = errorName(err);
      return new ReconcileError({
        appId,
        reason: describeAwsError(err),
        ...(httpStatus ? { httpStatus } : {}),
        ...(code && code !== "Error" ? { code } : {}),
      });
    },
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function buildFailureReason(build: Build): string {
  const failed = build.phases?.find(
    (p) => p.phaseStatus && p.phaseStatus !== "SUCCEEDED" && p.phaseStatus !== "IN_PROGRESS",
  );
  const message = failed?.contexts?.find((c) => c.message)?.message;
  const status = build.buildStatus ?? "FAILED";
  if (!failed) return `Build ${status.toLowerCase()}`;
  return `${failed.phaseType ?? "BUILD"} phase ${failed.phaseStatus?.toLowerCase()}${message ? `: ${message}` : ""}`.slice(
    0,
    500,
  );
}

const LAMBDA_TRUST_POLICY = JSON.stringify({
  Version: "2012-10-17",
  Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }],
});

/** Throws unless an existing role is one this control plane created for `appId`. */
function assertOwnedAppRole(role: Role, appId: string, boundaryArn: string): void {
  if (role.PermissionsBoundary?.PermissionsBoundaryArn !== boundaryArn) {
    throw new Error(`role ${role.RoleName} exists without the app permissions boundary`);
  }
  if (role.Tags?.find((t) => t.Key === "easier-app-id")?.Value !== appId) {
    throw new Error(`role ${role.RoleName} belongs to a different app`);
  }
}

/** The part of `LambdaClient` the rollout uses (lets tests simulate Lambda's revision semantics). */
export interface LambdaApi {
  send(command: any): Promise<any>;
}

/** Message of errors meaning another writer changed the function mid-rollout; the caller retries later. */
export const CONCURRENT_CHANGE = "the function was changed concurrently";

const CONCURRENCY_ERRORS = new Set(["PreconditionFailedException", "ResourceConflictException"]);

interface FunctionState {
  readonly config: FunctionConfiguration;
  readonly imageUri?: string;
}

async function getFunction(lambda: LambdaApi, name: string, qualifier?: string): Promise<FunctionState | null> {
  try {
    const res = await lambda.send(new GetFunctionCommand({ FunctionName: name, Qualifier: qualifier }));
    return { config: res.Configuration ?? {}, imageUri: res.Code?.ImageUri };
  } catch (err) {
    if (errorName(err) === "ResourceNotFoundException") return null;
    throw err;
  }
}

/**
 * Waits until no update is in progress. With `requireSuccess`, a failed state or update is an error (checked after our
 * own change); without it, a failure left over from an earlier change is ignored (our change supersedes it). Only
 * Lambda's reason *codes* are reported: the free-text reasons may quote configuration values.
 */
async function waitForFunction(
  lambda: LambdaApi,
  name: string,
  deadline: number,
  requireSuccess: boolean,
  qualifier?: string,
): Promise<FunctionState> {
  for (;;) {
    const fn = await getFunction(lambda, name, qualifier);
    if (!fn) throw new Error(`function ${name} disappeared`);
    const cfg = fn.config;
    if (requireSuccess && cfg.State === "Failed") {
      throw new Error(`the function failed to start (${cfg.StateReasonCode ?? "unknown"})`);
    }
    if (requireSuccess && cfg.LastUpdateStatus === "Failed") {
      throw new Error(`the function update failed (${cfg.LastUpdateStatusReasonCode ?? "unknown"})`);
    }
    if (cfg.State !== "Pending" && cfg.LastUpdateStatus !== "InProgress") return fn;
    if (Date.now() > deadline) throw new Error(`timed out waiting for function ${name} to become ready`);
    await sleep(2_000);
  }
}

/** A revision precondition failed or another update was in progress: someone else is writing this function. */
async function conditional<A>(fn: () => Promise<A>): Promise<A> {
  try {
    return await fn();
  } catch (err) {
    if (CONCURRENCY_ERRORS.has(errorName(err) ?? "")) throw new Error(CONCURRENT_CHANGE);
    throw err;
  }
}

/**
 * Errors from calls carrying the function's configuration are replaced by a fixed message: Lambda's validation errors
 * can quote environment variable values (secrets).
 */
export async function sendConfiguration<A>(fn: () => Promise<A>): Promise<A> {
  return conditional(async () => {
    try {
      return await fn();
    } catch (err) {
      if (CONCURRENCY_ERRORS.has(errorName(err) ?? "")) throw err;
      throw new Error(`AWS Lambda rejected the function configuration (${errorName(err) ?? "Error"})`);
    }
  });
}

type DesiredConfiguration = {
  readonly Role: string;
  readonly MemorySize: number;
  readonly Timeout: number;
  readonly Environment: { readonly Variables: Record<string, string> };
  readonly LoggingConfig: { readonly LogFormat: "Text"; readonly LogGroup: string };
};

/** Whether `$LATEST` holds exactly what this rollout wrote: its code and its configuration. */
function isOurs(fn: FunctionState, imageUri: string, codeSha256: string, desired: DesiredConfiguration): boolean {
  const cfg = fn.config;
  const vars = cfg.Environment?.Variables ?? {};
  const want = desired.Environment.Variables;
  return (
    fn.imageUri === imageUri &&
    cfg.CodeSha256 === codeSha256 &&
    cfg.Role === desired.Role &&
    cfg.MemorySize === desired.MemorySize &&
    cfg.Timeout === desired.Timeout &&
    cfg.LoggingConfig?.LogGroup === desired.LoggingConfig.LogGroup &&
    Object.keys(vars).length === Object.keys(want).length &&
    Object.entries(want).every(([k, v]) => vars[k] === v)
  );
}

/**
 * The rollout, with every write conditional so a concurrent writer (e.g. a worker that lost its lease) can never get
 * its change published by us:
 *
 * - UpdateFunctionCode / UpdateFunctionConfiguration carry the RevisionId this rollout observed (at its start, then
 *   after its own previous update completed); any change in between fails them with a precondition error.
 * - PublishVersion carries the CodeSha256 returned by this rollout's own code update (or create), and the RevisionId
 *   read once its configuration update completed, after checking `$LATEST` holds exactly its code and configuration.
 *   (Lambda assigns a new RevisionId when an update *completes*, so the one an update call returns can't be used.)
 *
 * Any concurrent change surfaces as an error with message CONCURRENT_CHANGE and nothing is published.
 */
export async function deployFunctionWith(lambda: LambdaApi, input: DeployLambdaImageInput): Promise<string> {
  const fence = input.beforeMutation ?? (async () => {});
  const deadline = Date.now() + (input.waitTimeoutMs ?? 5 * 60_000);
  const desired: DesiredConfiguration = {
    Role: input.roleArn,
    MemorySize: input.memoryMb,
    Timeout: input.timeoutSeconds,
    Environment: { Variables: { ...input.environment } },
    LoggingConfig: { LogFormat: "Text", LogGroup: input.logGroupName },
  };

  let codeSha256: string | undefined;
  const existing = await getFunction(lambda, input.functionName);
  if (!existing) {
    for (let attempt = 1; ; attempt++) {
      await fence();
      try {
        const created = await lambda.send(
          new CreateFunctionCommand({
            FunctionName: input.functionName,
            PackageType: "Image",
            Code: { ImageUri: input.imageUri },
            Architectures: ["arm64"],
            Publish: false,
            ...desired,
          }),
        );
        codeSha256 = created.CodeSha256;
        break;
      } catch (err) {
        // A freshly created execution role takes a few seconds to become assumable by Lambda.
        const propagating =
          errorName(err) === "InvalidParameterValueException" && /assume/i.test(String((err as Error).message));
        if (errorName(err) === "ResourceConflictException") throw new Error(CONCURRENT_CHANGE);
        if (!propagating || attempt >= 15) {
          throw new Error(`AWS Lambda rejected the function configuration (${errorName(err) ?? "Error"})`);
        }
        await sleep(2_000);
      }
    }
  } else {
    const start = await waitForFunction(lambda, input.functionName, deadline, false);
    let revision = start.config.RevisionId;
    codeSha256 = start.config.CodeSha256;
    if (start.imageUri !== input.imageUri) {
      await fence();
      const updated = await conditional(() =>
        lambda.send(
          new UpdateFunctionCodeCommand({
            FunctionName: input.functionName,
            ImageUri: input.imageUri,
            Architectures: ["arm64"],
            RevisionId: revision,
          }),
        ),
      );
      codeSha256 = updated.CodeSha256;
      const afterCode = await waitForFunction(lambda, input.functionName, deadline, true);
      if (afterCode.imageUri !== input.imageUri || afterCode.config.CodeSha256 !== codeSha256) {
        throw new Error(CONCURRENT_CHANGE);
      }
      revision = afterCode.config.RevisionId;
    }
    await fence();
    await sendConfiguration(() =>
      lambda.send(
        new UpdateFunctionConfigurationCommand({ FunctionName: input.functionName, ...desired, RevisionId: revision }),
      ),
    );
  }

  const latest = await waitForFunction(lambda, input.functionName, deadline, true);
  if (!codeSha256 || !isOurs(latest, input.imageUri, codeSha256, desired)) throw new Error(CONCURRENT_CHANGE);
  await fence();
  const published = await conditional(() =>
    lambda.send(
      new PublishVersionCommand({
        FunctionName: input.functionName,
        CodeSha256: codeSha256,
        RevisionId: latest.config.RevisionId,
      }),
    ),
  );
  if (!published.Version || !published.FunctionArn) throw new Error("AWS Lambda published no version");
  await waitForFunction(lambda, input.functionName, deadline, true, published.Version);
  return published.FunctionArn.endsWith(`:${published.Version}`)
    ? published.FunctionArn
    : `${published.FunctionArn}:${published.Version}`;
}

async function ensureAppExecutionRole(input: EnsureAppExecutionRoleInput): Promise<string> {
  const { iam, logs } = envClients(input.env);
  const fence = input.beforeMutation ?? (async () => {});
  await fence();
  try {
    await logs.send(new CreateLogGroupCommand({ logGroupName: input.logGroupName }));
  } catch (err) {
    if (errorName(err) !== "ResourceAlreadyExistsException") throw err;
  }
  await fence();
  await logs.send(
    new PutRetentionPolicyCommand({ logGroupName: input.logGroupName, retentionInDays: input.logRetentionDays ?? 14 }),
  );

  const getRole = async (): Promise<Role | null> => {
    try {
      return (await iam.send(new GetRoleCommand({ RoleName: input.roleName }))).Role ?? null;
    } catch (err) {
      if (errorName(err) === "NoSuchEntity" || errorName(err) === "NoSuchEntityException") return null;
      throw err;
    }
  };
  let role = await getRole();
  if (role) {
    assertOwnedAppRole(role, input.appId, input.permissionsBoundaryArn);
  } else {
    await fence();
    try {
      role =
        (
          await iam.send(
            new CreateRoleCommand({
              RoleName: input.roleName,
              AssumeRolePolicyDocument: LAMBDA_TRUST_POLICY,
              PermissionsBoundary: input.permissionsBoundaryArn,
              Description: `Easier app ${input.appId} (Lambda execution role)`,
              // The permissions boundary scopes the app's access by this tag.
              Tags: [
                { Key: "easier-app-id", Value: input.appId },
                { Key: "easier:managed", Value: "true" },
              ],
            }),
          )
        ).Role ?? null;
    } catch (err) {
      if (errorName(err) !== "EntityAlreadyExists" && errorName(err) !== "EntityAlreadyExistsException") throw err;
      role = await getRole();
      if (role) assertOwnedAppRole(role, input.appId, input.permissionsBoundaryArn);
    }
  }
  if (!role?.Arn) throw new Error(`could not create role ${input.roleName}`);

  const logGroupArn = `arn:aws:logs:${input.env.region}:${input.env.accountId}:log-group:${input.logGroupName}`;
  await fence();
  await iam.send(
    new PutRolePolicyCommand({
      RoleName: input.roleName,
      PolicyName: "easier-app-logs",
      PolicyDocument: JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          { Effect: "Allow", Action: ["logs:CreateLogStream", "logs:PutLogEvents"], Resource: `${logGroupArn}:*` },
        ],
      }),
    }),
  );
  return role.Arn;
}

export const AwsReconcilerLive = Layer.succeed(AwsReconciler, {
  verifyEnvironmentRole: (env) =>
    Effect.map(assumeRoleCredentials(env, "easier-verify-env"), (creds) => ({
      verified: true as const,
      assumedRoleArn: creds.assumedRoleArn,
    })),

  reconcileApp: (input) =>
    Effect.map(assumeRoleCredentials(input.env, `easier-reconcile-${input.shortId}`), () => ({
      releaseId: input.releaseId,
    })),

  uploadStaticRelease: (input) =>
    Effect.gen(function* () {
      const creds = yield* assumeRoleCredentials(input.env, `easier-static-${input.appId.slice(0, 12)}`);
      const s3 = new S3Client({
        region: input.env.region,
        credentials: {
          accessKeyId: creds.accessKeyId,
          secretAccessKey: creds.secretAccessKey,
          sessionToken: creds.sessionToken,
        },
      });

      const prefix = `apps/${input.appId}/static/${input.releaseId}/`;
      let uploadedCount = 0;

      yield* Effect.tryPromise({
        try: async () => {
          for (const [rawRel, content] of Object.entries(input.files)) {
            const cleaned = normalize(rawRel).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
            if (!cleaned || cleaned.includes("..")) continue;
            await s3.send(
              new PutObjectCommand({
                Bucket: input.bucketName,
                Key: `${prefix}${cleaned}`,
                Body: content,
                ContentType: contentTypeFor(cleaned),
              }),
            );
            uploadedCount++;
          }
        },
        catch: (err) =>
          new ReconcileError({
            appId: input.appId,
            reason: err instanceof Error ? err.message : String(err),
          }),
      });

      return {
        s3Prefix: `s3://${input.bucketName}/${prefix}`,
        uploadedCount,
      };
    }),

  triggerContainerBuild: (input) =>
    awsCall(input.appId, async () => {
      const res = await envClients(input.env).codebuild.send(
        new StartBuildCommand({
          projectName: input.projectName,
          environmentVariablesOverride: buildEnvironmentOverrides(input),
        }),
      );
      if (!res.build?.id) throw new Error("CodeBuild returned no build id");
      return { buildId: res.build.id };
    }),

  getContainerBuilds: (input) =>
    awsCall("", async () => {
      const out: ContainerBuildStatus[] = [];
      for (let i = 0; i < input.buildIds.length; i += 100) {
        const ids = input.buildIds.slice(i, i + 100);
        const res = await envClients(input.env).codebuild.send(new BatchGetBuildsCommand({ ids }));
        for (const build of res.builds ?? []) {
          if (!build.id) continue;
          const status = build.buildStatus;
          const log = { logGroupName: build.logs?.groupName, logStreamName: build.logs?.streamName };
          out.push(
            status === "IN_PROGRESS" || status === "SUCCEEDED"
              ? { id: build.id, status }
              : { id: build.id, status: "FAILED", reason: buildFailureReason(build), ...log },
          );
        }
        for (const id of res.buildsNotFound ?? []) out.push({ id, status: "FAILED", reason: "Build not found" });
      }
      return out;
    }),

  getBuildLogTail: (input) =>
    awsCall("", async () => {
      let res;
      try {
        res = await envClients(input.env).logs.send(
          new GetLogEventsCommand({
            logGroupName: input.logGroupName,
            logStreamName: input.logStreamName,
            limit: input.lines,
            startFromHead: false,
          }),
        );
      } catch (err) {
        // A task that never started has no log stream.
        if (errorName(err) === "ResourceNotFoundException") return [];
        throw err;
      }
      return (res.events ?? []).map((e) => (e.message ?? "").replace(/\r?\n$/, ""));
    }),

  uploadBuildSource: (input) =>
    awsCall("", async () => {
      await envClients(input.env).s3.send(
        new PutObjectCommand({
          Bucket: input.bucketName,
          Key: input.key,
          Body: input.body,
          ContentType: "application/zip",
        }),
      );
    }),

  presignStaticBuild: (input) =>
    awsCall("", () =>
      presignStaticBuildWith(
        {
          region: input.env.region,
          session: async (durationSeconds) => {
            const exit = await Effect.runPromiseExit(
              assumeRoleCredentials(input.env, presignSessionName(input.sessionLabel), durationSeconds),
            );
            if (Exit.isSuccess(exit)) return exit.value;
            const failure = Cause.squash(exit.cause) as { readonly reason?: string };
            throw new Error(failure.reason ?? "STS AssumeRole failed");
          },
        },
        input,
      ),
    ),

  readBuildOutput: (input) => awsCall("", () => readBuildOutputWith(envClients(input.env).s3, input)),

  ensureAppExecutionRole: (input) =>
    awsCall(input.appId, async () => ({ roleArn: await ensureAppExecutionRole(input) })),

  stopContainerBuild: (input) =>
    awsCall("", async () => {
      try {
        await envClients(input.env).codebuild.send(new StopBuildCommand({ id: input.buildId }));
      } catch (err) {
        // Stopping a build that already finished is not an error for us.
        if (errorName(err) !== "InvalidInputException") throw err;
      }
    }),

  deployLambdaImage: (input) =>
    awsCall(input.functionName, async () => ({
      versionArn: await deployFunctionWith(envClients(input.env).lambda, input),
    })),

  ensureLogGroup: (input) =>
    awsCall(input.logGroupName, async () => {
      const { logs } = envClients(input.env);
      await input.beforeMutation?.();
      try {
        await logs.send(new CreateLogGroupCommand({ logGroupName: input.logGroupName }));
      } catch (err) {
        if (errorName(err) !== "ResourceAlreadyExistsException") throw err;
      }
      await input.beforeMutation?.();
      await logs.send(
        new PutRetentionPolicyCommand({ logGroupName: input.logGroupName, retentionInDays: input.retentionDays ?? 14 }),
      );
    }),
  ensureAppAccessPoint: (input) => awsCall(input.appId, () => ensureAccessPointWith(envClients(input.env).efs, input)),
  ensureAppTaskRole: (input) => awsCall(input.appId, () => ensureTaskRoleWith(envClients(input.env).iam, input)),
  ensureAppDiscoveryService: (input) =>
    awsCall(input.appId, () => ensureDiscoveryServiceWith(envClients(input.env).sd, input)),
  getAppDiscoveryHealth: (input) =>
    awsCall(input.serviceArn, () => getInstancesHealthWith(envClients(input.env).sd, input)),
  registerAppTaskDefinition: (input) =>
    awsCall(input.spec.appId, () =>
      registerTaskDefinitionWith(envClients(input.env).ecs, input.spec, input.beforeMutation),
    ),
  ensureAppEcsService: (input) => awsCall(input.appId, () => ensureEcsServiceWith(envClients(input.env).ecs, input)),
  updateAppEcsService: (input) =>
    awsCall(input.serviceName, () => updateEcsServiceWith(envClients(input.env).ecs, input)),
  describeAppEcsService: (input) =>
    awsCall(input.serviceName, () => describeEcsServiceWith(envClients(input.env).ecs, input)),
  listAppEcsTasks: (input) => awsCall(input.serviceName, () => listServiceTasksWith(envClients(input.env).ecs, input)),
  describeEcsTasks: (input) => awsCall(input.cluster, () => describeTasksWith(envClients(input.env).ecs, input)),
  stopAppEcsTask: (input) => awsCall(input.taskArn, () => stopTaskWith(envClients(input.env).ecs, input)),

  // AWS errors name the secret, never the value.
  putEnvironmentSecretValue: (input) =>
    awsCall(input.secretId, async () => {
      // Aborted (the caller's deadline): never sent if it hadn't been yet, credential resolution included.
      const res = await envClients(input.env).secrets.send(
        new PutSecretValueCommand({ SecretId: input.secretId, SecretString: input.value }),
        { abortSignal: input.abortSignal },
      );
      return { versionId: res.VersionId ?? "" };
    }),

  tagAppResources: (input) => awsCall(input.tags.appId, () => tagAppResourcesWith(envClients(input.env), input)),

  purgeAppResource: (input) =>
    awsCall(input.appId, () => {
      const c = envClients(input.env);
      return purgeStepWith({ lambda: c.lambda, iam: c.iam, logs: c.logs, ecs: c.ecs, efs: c.efs, sd: c.sd, ecr: c.ecr, s3: c.s3 }, input.step);
    }),
});

export const AwsReconcilerStubLive = Layer.succeed(AwsReconciler, {
  verifyEnvironmentRole: (env) =>
    env.roleArn.startsWith("arn:aws:iam::")
      ? Effect.succeed({ verified: true as const })
      : Effect.fail(
          new StsAssumeRoleError({
            roleArn: env.roleArn,
            reason: "Invalid IAM Role ARN format",
          }),
        ),
  reconcileApp: (input) => Effect.succeed({ releaseId: input.releaseId }),
  uploadStaticRelease: (input) =>
    Effect.succeed({
      s3Prefix: `s3://${input.bucketName}/apps/${input.appId}/static/${input.releaseId}/`,
      uploadedCount: Object.keys(input.files).length,
    }),
  triggerContainerBuild: (input) =>
    Effect.succeed({
      buildId: `${input.projectName}:stub-${input.releaseId}`,
    }),
  stopContainerBuild: () => Effect.void,
  getContainerBuilds: (input) => Effect.succeed(input.buildIds.map((id) => ({ id, status: "SUCCEEDED" as const }))),
  getBuildLogTail: () => Effect.succeed([]),
  uploadBuildSource: () => Effect.void,
  presignStaticBuild: (input) =>
    Effect.succeed({
      sourceUrl: `https://${input.bucketName}.s3.${input.env.region}.amazonaws.com/${input.sourceS3Key}?stub`,
      outputUpload: { url: `https://${input.bucketName}.s3.${input.env.region}.amazonaws.com/`, fields: {} },
    }),
  readBuildOutput: () => Effect.succeed(null),
  ensureAppExecutionRole: (input) =>
    Effect.succeed({ roleArn: `arn:aws:iam::${input.env.accountId}:role/${input.roleName}` }),
  deployLambdaImage: (input) =>
    Effect.succeed({
      versionArn: `arn:aws:lambda:${input.env.region}:${input.env.accountId}:function:${input.functionName}:1`,
    }),
  ensureLogGroup: () => Effect.void,
  ensureAppAccessPoint: (input) =>
    Effect.succeed({
      accessPointId: "fsap-stub",
      accessPointArn: `arn:aws:elasticfilesystem:${input.env.region}:${input.env.accountId}:access-point/fsap-stub`,
    }),
  ensureAppTaskRole: (input) =>
    Effect.succeed({ roleArn: `arn:aws:iam::${input.env.accountId}:role/${input.roleName}`, created: false }),
  ensureAppDiscoveryService: (input) =>
    Effect.succeed({
      serviceArn: `arn:aws:servicediscovery:${input.env.region}:${input.env.accountId}:service/srv-stub`,
    }),
  getAppDiscoveryHealth: () => Effect.succeed({}),
  registerAppTaskDefinition: (input) =>
    Effect.succeed({
      taskDefinitionArn: `arn:aws:ecs:${input.env.region}:${input.env.accountId}:task-definition/${input.spec.family}:1`,
    }),
  ensureAppEcsService: (input) =>
    Effect.succeed({
      serviceArn: `arn:aws:ecs:${input.env.region}:${input.env.accountId}:service/${input.cluster}/${input.serviceName}`,
    }),
  updateAppEcsService: () => Effect.succeed({ deploymentId: "ecs-svc/stub" }),
  describeAppEcsService: () => Effect.succeed(null),
  listAppEcsTasks: () => Effect.succeed([]),
  describeEcsTasks: (input) => Effect.succeed({ tasks: [], missing: [...input.taskArns] }),
  stopAppEcsTask: () => Effect.void,
  putEnvironmentSecretValue: () => Effect.succeed({ versionId: "stub-version" }),
  tagAppResources: () => Effect.succeed({ tagged: [], failed: [], skipped: [], missing: [] }),
  purgeAppResource: () => Effect.void,
});
