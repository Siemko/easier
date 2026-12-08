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

export interface AwsReconcilerService {
  readonly verifyEnvironmentRole: (
    env: EnvironmentCredentials,
  ) => Effect.Effect<{ readonly verified: true }, StsAssumeRoleError>;

  readonly reconcileApp: (
    input: ReconcileAppInput,
  ) => Effect.Effect<{ readonly releaseId: string }, ReconcileError | StsAssumeRoleError>;
}

export class AwsReconciler extends Context.Tag("@easier/AwsReconciler")<
  AwsReconciler,
  AwsReconcilerService
>() {}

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
});
