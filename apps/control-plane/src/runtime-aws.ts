import {
  AwsReconciler,
  AwsReconcilerLive,
  CONCURRENT_CHANGE,
  purgeStepWith,
  type AwsApi,
  type EnvironmentCredentials,
  type PresignedUpload,
  type PurgeClients,
  type ReconcileError,
  type StsAssumeRoleError,
} from "@easier/aws-reconciler";
import { Cause, Effect, Exit } from "effect";
import type { AppPurgeAws } from "./app-purge.ts";
import { AwsRequestError, type ContainerAws, type ContainerRuntimeConfig } from "./container-runtime.ts";
import type { CostTagAws } from "./cost-tagger.ts";
import { ConcurrentChange, type LambdaRuntimeConfig, type RuntimeAws } from "./lambda-runtime.ts";

async function run<A>(effect: Effect.Effect<A, ReconcileError | StsAssumeRoleError>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  const failure = Cause.squash(exit.cause) as {
    readonly reason?: string;
    readonly httpStatus?: number;
    readonly code?: string;
  };
  const reason = failure.reason ?? "AWS call failed";
  if (reason.includes(CONCURRENT_CHANGE)) throw new ConcurrentChange();
  throw new AwsRequestError(reason, failure.httpStatus, failure.code);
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
    // Static sites with a build script build in their own project (see LambdaRuntime.startStaticBuild).
    ...(config.staticBuildProject
      ? {
          startStaticBuild: (input: {
            readonly appId: string;
            readonly releaseId: string;
            readonly sourceS3Key: string;
            readonly outputS3Key: string;
            readonly outputDir?: string;
            readonly sourceUrl: string;
            readonly outputUpload: PresignedUpload;
          }) =>
            run(
              reconciler.triggerContainerBuild({
                env,
                projectName: config.staticBuildProject,
                appId: input.appId,
                releaseId: input.releaseId,
                sourceS3Key: input.sourceS3Key,
                outputS3Key: input.outputS3Key,
                sourceUrl: input.sourceUrl,
                outputUpload: input.outputUpload,
                ...(input.outputDir ? { outputDir: input.outputDir } : {}),
              }),
            ),
          // Signed with a session of its own that outlives the URLs (the shared client's is 15 minutes).
          presignStaticBuild: (input: {
            readonly sourceS3Key: string;
            readonly outputS3Key: string;
            readonly expiresInSeconds: number;
            readonly maxOutputBytes: number;
            readonly sessionLabel: string;
          }) => run(reconciler.presignStaticBuild({ env, bucketName: config.dataBucket, ...input })),
        }
      : {}),
    // Always available, with or without a static build project: builds in flight when static builds are turned off
    // (control-plane `StaticBuilds=disabled`) still finish and publish. It needs only the env role's S3 access.
    readBuildOutput: (key, maxBytes) =>
      run(reconciler.readBuildOutput({ env, bucketName: config.dataBucket, key, maxBytes })),
    stopBuild: (buildId) => run(reconciler.stopContainerBuild({ env, buildId })),
    getBuilds: (buildIds) => run(reconciler.getContainerBuilds({ env, buildIds })),
    getBuildLogTail: async (build) =>
      build.logGroupName && build.logStreamName
        ? run(
            reconciler.getBuildLogTail({
              env,
              logGroupName: build.logGroupName,
              logStreamName: build.logStreamName,
              lines: 100,
            }),
          )
        : [],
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

/**
 * The purge of deleted apps' AWS resources (app-purge.ts), as the environment's control-plane role. AccessDenied (the
 * role predates the data plane's AppDataPurge permissions) comes back as an `AwsRequestError` with its code.
 */
export function createAppPurgeAws(config: Pick<LambdaRuntimeConfig, "accountId" | "region" | "envRoleArn" | "envExternalId">): AppPurgeAws {
  const reconciler = Effect.runSync(AwsReconciler.pipe(Effect.provide(AwsReconcilerLive)));
  const env: EnvironmentCredentials = {
    accountId: config.accountId,
    region: config.region,
    roleArn: config.envRoleArn,
    externalId: config.envExternalId,
  };
  return { purge: (appId, step) => run(reconciler.purgeAppResource({ env, appId, step })) };
}

/**
 * The purge's S3 deletes as the control plane's own credentials, for a deployment with a data bucket and no AWS runtime
 * (the runtime configuration that carries the environment role isn't set). Anything but object deletes is refused: the
 * resources the other steps remove only exist with that runtime. The task's role needs `s3:DeleteObject` on the prefixes.
 */
export function createBucketPurgeAws(s3: AwsApi): AppPurgeAws {
  return {
    async purge(_appId, step) {
      if (step.kind !== "objects") throw new Error(`cannot purge ${step.kind} without the AWS runtime configured`);
      await purgeStepWith({ s3 } as unknown as PurgeClients, step);
    },
  };
}

/** The CostTagger's writes, as the environment's control-plane role (names → ARNs). */
export function createCostTagAws(config: LambdaRuntimeConfig, cluster: string): CostTagAws {
  const reconciler = Effect.runSync(AwsReconciler.pipe(Effect.provide(AwsReconcilerLive)));
  const env: EnvironmentCredentials = {
    accountId: config.accountId,
    region: config.region,
    roleArn: config.envRoleArn,
    externalId: config.envExternalId,
  };
  const arn = (service: string, resource: string) => `arn:aws:${service}:${config.region}:${config.accountId}:${resource}`;
  return {
    tag: ({ tags, targets, beforeMutation, abortSignal }) =>
      run(
        reconciler.tagAppResources({
          env,
          tags,
          ...(targets.functionName ? { lambdaFunctionArn: arn("lambda", `function:${targets.functionName}`) } : {}),
          logGroupArn: arn("logs", `log-group:${targets.logGroupName}`),
          roleNames: targets.roleNames,
          ecsResourceArns: targets.serviceName ? [arn("ecs", `service/${cluster}/${targets.serviceName}`)] : [],
          ...(targets.accessPointId ? { accessPointId: targets.accessPointId } : {}),
          beforeMutation,
          abortSignal,
        }),
      ),
  };
}

/**
 * Writes one of an environment's secrets as its control-plane role (the IAP's data-plane token, see
 * ops/dataplane-token.ts); resolves to the new version's id.
 */
export function createEnvSecretWriter(
  env: EnvironmentCredentials,
): (secretId: string, value: string, abortSignal: AbortSignal) => Promise<string> {
  const reconciler = Effect.runSync(AwsReconciler.pipe(Effect.provide(AwsReconcilerLive)));
  return async (secretId, value, abortSignal) =>
    (await run(reconciler.putEnvironmentSecretValue({ env, secretId, value, abortSignal }))).versionId;
}

/** IAM needs a few seconds before ECS can assume a role it just created. */
const ROLE_PROPAGATION_MS = 10_000;

/**
 * The container runtime's AWS operations, performed by the aws-reconciler as the environment's control-plane role.
 * `tagDiscoveryServicesWithEnv`: new Cloud Map services also carry `easier:env` (the purge's delete grant checks it; the
 * data plane's AppDataPurge policy allows that tag, so it is sent only while the purge is on).
 */
export function createContainerAws(config: ContainerRuntimeConfig, options: { readonly tagDiscoveryServicesWithEnv?: boolean } = {}): ContainerAws {
  const reconciler = Effect.runSync(AwsReconciler.pipe(Effect.provide(AwsReconcilerLive)));
  const env: EnvironmentCredentials = {
    accountId: config.accountId,
    region: config.region,
    roleArn: config.envRoleArn,
    externalId: config.envExternalId,
  };
  const fileSystemArn = `arn:aws:elasticfilesystem:${config.region}:${config.accountId}:file-system/${config.fileSystemId}`;
  const cluster = config.cluster;
  return {
    async ensureAppResources(input, fence) {
      await run(reconciler.ensureLogGroup({ env, logGroupName: input.logGroupName, beforeMutation: fence }));
      const ap = await run(
        reconciler.ensureAppAccessPoint({
          env,
          appId: input.appId,
          fileSystemId: config.fileSystemId,
          accessPointId: input.accessPointId || undefined,
          costTags: input.costTags,
          beforeMutation: fence,
        }),
      );
      const role = await run(
        reconciler.ensureAppTaskRole({
          env,
          roleName: input.roleName,
          appId: input.appId,
          accountId: config.accountId,
          permissionsBoundaryArn: config.appBoundaryArn,
          fileSystemArn,
          accessPointArn: ap.accessPointArn,
          beforeMutation: fence,
        }),
      );
      if (role.created) await Bun.sleep(ROLE_PROPAGATION_MS);
      const discovery = input.discoveryServiceArn
        ? { serviceArn: input.discoveryServiceArn }
        : await run(
            reconciler.ensureAppDiscoveryService({
              env,
              appId: input.appId,
              name: input.discoveryName,
              namespaceId: config.namespaceId,
              ...(options.tagDiscoveryServicesWithEnv ? { envId: config.envId } : {}),
              beforeMutation: fence,
            }),
          );
      return { accessPointId: ap.accessPointId, taskRoleArn: role.roleArn, discoveryServiceArn: discovery.serviceArn };
    },
    registerTaskDefinition: (input, fence) =>
      run(
        reconciler.registerAppTaskDefinition({
          env,
          spec: {
            ...input,
            region: config.region,
            executionRoleArn: config.executionRoleArn,
            fileSystemId: config.fileSystemId,
          },
          beforeMutation: fence,
        }),
      ),
    ensureService: (input, fence) =>
      run(
        reconciler.ensureAppEcsService({
          env,
          cluster,
          subnets: config.subnets,
          securityGroups: [config.securityGroupId],
          ...input,
          beforeMutation: fence,
        }),
      ),
    updateService: (input, fence) =>
      run(reconciler.updateAppEcsService({ env, cluster, ...input, beforeMutation: fence })),
    describeService: (serviceName) => run(reconciler.describeAppEcsService({ env, cluster, serviceName })),
    listTasks: (serviceName) => run(reconciler.listAppEcsTasks({ env, cluster, serviceName })),
    describeTasks: (taskArns) => run(reconciler.describeEcsTasks({ env, cluster, taskArns })),
    discoveryHealth: (discoveryServiceArn) =>
      run(reconciler.getAppDiscoveryHealth({ env, serviceArn: discoveryServiceArn })),
    stopTask: (taskArn, reason, fence) =>
      run(reconciler.stopAppEcsTask({ env, cluster, taskArn, reason, beforeMutation: fence })),
    getLogTail: (logGroupName, logStreamName) =>
      run(reconciler.getBuildLogTail({ env, logGroupName, logStreamName, lines: 100 })),
  };
}
