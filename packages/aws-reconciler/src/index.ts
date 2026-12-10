import { extname, normalize } from "node:path";
import { CodeBuildClient, StartBuildCommand } from "@aws-sdk/client-codebuild";
import {
  CreateFunctionCommand,
  GetFunctionCommand,
  LambdaClient,
  UpdateFunctionCodeCommand,
} from "@aws-sdk/client-lambda";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { fromIni } from "@aws-sdk/credential-providers";
import { Context, Data, Effect, Layer } from "effect";
import type { DatabaseEngine, RuntimeTier } from "@easier/schema";

export class StsAssumeRoleError extends Data.TaggedError("StsAssumeRoleError")<{
  readonly roleArn: string;
  readonly reason: string;
}> {}

export class ReconcileError extends Data.TaggedError("ReconcileError")<{
  readonly appId: string;
  readonly reason: string;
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
}

export interface DeployLambdaImageInput {
  readonly env: EnvironmentCredentials;
  readonly functionName: string;
  readonly roleArn: string;
  readonly imageUri: string;
  readonly memoryMb?: number;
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

  readonly deployLambdaImage: (
    input: DeployLambdaImageInput,
  ) => Effect.Effect<{ readonly lambdaArn: string }, ReconcileError | StsAssumeRoleError>;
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

function assumeRoleCredentials(env: EnvironmentCredentials, sessionName: string) {
  return Effect.tryPromise({
    try: async () => {
      const sts = new STSClient({
        region: env.region,
        credentials: env.awsProfile ? fromIni({ profile: env.awsProfile }) : undefined,
      });
      const res = await sts.send(
        new AssumeRoleCommand({
          RoleArn: env.roleArn,
          RoleSessionName: sessionName,
          ExternalId: env.externalId,
          DurationSeconds: 900,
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
    Effect.gen(function* () {
      const creds = yield* assumeRoleCredentials(input.env, `easier-build-${input.appId.slice(0, 12)}`);
      const cb = new CodeBuildClient({
        region: input.env.region,
        credentials: {
          accessKeyId: creds.accessKeyId,
          secretAccessKey: creds.secretAccessKey,
          sessionToken: creds.sessionToken,
        },
      });
      const res = yield* Effect.tryPromise({
        try: () =>
          cb.send(
            new StartBuildCommand({
              projectName: input.projectName,
              environmentVariablesOverride: [
                { name: "APP_ID", value: input.appId, type: "PLAINTEXT" },
                { name: "RELEASE_ID", value: input.releaseId, type: "PLAINTEXT" },
                { name: "SOURCE_S3_KEY", value: input.sourceS3Key, type: "PLAINTEXT" },
              ],
            }),
          ),
        catch: (err) =>
          new ReconcileError({
            appId: input.appId,
            reason: err instanceof Error ? err.message : String(err),
          }),
      });
      return { buildId: res.build?.id ?? "" };
    }),

  deployLambdaImage: (input) =>
    Effect.gen(function* () {
      const creds = yield* assumeRoleCredentials(input.env, `easier-lambda-${input.functionName.slice(-12)}`);
      const lc = new LambdaClient({
        region: input.env.region,
        credentials: {
          accessKeyId: creds.accessKeyId,
          secretAccessKey: creds.secretAccessKey,
          sessionToken: creds.sessionToken,
        },
      });

      const arn = yield* Effect.tryPromise({
        try: async () => {
          try {
            await lc.send(new GetFunctionCommand({ FunctionName: input.functionName }));
            const updated = await lc.send(
              new UpdateFunctionCodeCommand({
                FunctionName: input.functionName,
                ImageUri: input.imageUri,
                Architectures: ["arm64"],
              }),
            );
            return updated.FunctionArn ?? "";
          } catch {
            const created = await lc.send(
              new CreateFunctionCommand({
                FunctionName: input.functionName,
                Role: input.roleArn,
                PackageType: "Image",
                Code: { ImageUri: input.imageUri },
                Architectures: ["arm64"],
                MemorySize: input.memoryMb ?? 512,
                Timeout: 60,
              }),
            );
            return created.FunctionArn ?? "";
          }
        },
        catch: (err) =>
          new ReconcileError({
            appId: input.functionName,
            reason: err instanceof Error ? err.message : String(err),
          }),
      });
      return { lambdaArn: arn };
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
  deployLambdaImage: (input) =>
    Effect.succeed({
      lambdaArn: `arn:aws:lambda:${input.env.region}:${input.env.accountId}:function:${input.functionName}`,
    }),
});
