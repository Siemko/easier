import { Effect } from "effect";
import type { DefaultRuntimeMode, EgressPreset } from "@easier/schema";

export interface EasierHostedStackConfig {
  readonly stage: string;
  readonly region: string;
  readonly appDomain: string;
  readonly egressPreset: EgressPreset;
  readonly defaultRuntime: DefaultRuntimeMode;
}

export const defaultHostedStackConfig: EasierHostedStackConfig = {
  stage: process.env["STAGE"] ?? "dev",
  region: process.env["AWS_REGION"] ?? "us-east-1",
  appDomain: process.env["EASIER_HOSTED_APP_DOMAIN"] ?? "easierapps.dev",
  egressPreset: "lite-proxy",
  defaultRuntime: "auto",
};

/**
 * Entrypoint placeholder for Alchemy.run (Effect) provisioning of Easier's
 * Control Plane and Hosted Data Plane Environments (RFC-000 / RFC-001).
 */
export const planHostedStack = (config: EasierHostedStackConfig) =>
  Effect.succeed({
    stackName: `easier-hosted-${config.stage}`,
    ...config,
  });

if (import.meta.main) {
  const planned = await Effect.runPromise(planHostedStack(defaultHostedStackConfig));
  console.log(JSON.stringify(planned, null, 2));
}
