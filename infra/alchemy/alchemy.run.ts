import { Effect } from "effect";
import type { DefaultRuntimeMode, EgressPreset } from "@easier/schema";

export interface EasierHostedStackConfig {
  readonly stage: string;
  readonly awsProfile: string;
  readonly region: string;
  readonly appDomain: string;
  readonly egressPreset: EgressPreset;
  readonly defaultRuntime: DefaultRuntimeMode;
}

export const defaultHostedStackConfig: EasierHostedStackConfig = {
  stage: process.env["STAGE"] ?? "dev",
  awsProfile: process.env["AWS_PROFILE"] ?? "private",
  region: process.env["AWS_REGION"] ?? "eu-west-1",
  appDomain: process.env["EASIER_HOSTED_APP_DOMAIN"] ?? "easierapps.online",
  egressPreset: "lite-proxy",
  defaultRuntime: "auto",
};

/**
 * Entrypoint for Alchemy.run (Effect) provisioning of Easier's
 * Control Plane and Hosted Data Plane Environments (RFC-000 / RFC-001).
 */
export const planHostedStack = (config: EasierHostedStackConfig) =>
  Effect.succeed({
    stackName: `easier-hosted-${config.stage}`,
    ...config,
    cloudformationTemplate: "infra/byoc/cloudformation/easier-dataplane.yaml",
    estimatedIdleMonthlyUsd: {
      bootstrapCoreOnly: 1.0, // KMS key ($1/mo); S3/ECR/EFS/VPC-S3-Gateway = $0 idle
      withAlwaysOnIapAlb: 28.0, // ALB + 1x 0.25vCPU Fargate IAP task (amortized across all apps)
    },
  });

if (import.meta.main) {
  const planned = await Effect.runPromise(planHostedStack(defaultHostedStackConfig));
  console.log(JSON.stringify(planned, null, 2));
}
