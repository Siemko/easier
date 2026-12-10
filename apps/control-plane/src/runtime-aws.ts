import {
  AwsReconciler,
  AwsReconcilerLive,
  type EnvironmentCredentials,
  type ReconcileError,
  type StsAssumeRoleError,
} from "@easier/aws-reconciler";
import { Cause, Effect, Exit } from "effect";
import type { LambdaRuntimeConfig, RuntimeAws } from "./lambda-runtime.ts";

async function run<A>(effect: Effect.Effect<A, ReconcileError | StsAssumeRoleError>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  const err = Cause.squash(exit.cause) as { readonly reason?: string };
  throw new Error(err.reason ?? String(err));
}

/** The runtime's AWS operations, performed by the aws-reconciler as the environment's control-plane role. */
export function createRuntimeAws(config: LambdaRuntimeConfig): RuntimeAws {
  const reconciler = Effect.runSync(AwsReconciler.pipe(Effect.provide(AwsReconcilerLive)));
  const env: EnvironmentCredentials = {
    accountId: config.accountId,
    region: config.region,
    roleArn: config.envRoleArn,
    externalId: config.envExternalId,
  };
  return {
    uploadBuildSource: (key, body) =>
      run(reconciler.uploadBuildSource({ env, bucketName: config.dataBucket, key, body })),
    startBuild: (input) => run(reconciler.triggerContainerBuild({ env, projectName: config.buildProject, ...input })),
    stopBuild: (buildId) => run(reconciler.stopContainerBuild({ env, buildId })),
    getBuilds: (buildIds) => run(reconciler.getContainerBuilds({ env, buildIds })),
    ensureExecutionRole: (input, fence) =>
      run(
        reconciler.ensureAppExecutionRole({
          env,
          permissionsBoundaryArn: config.appBoundaryArn,
          ...input,
          beforeMutation: fence,
        }),
      ),
    deployFunction: (spec, fence) => run(reconciler.deployLambdaImage({ env, ...spec, beforeMutation: fence })),
  };
}
