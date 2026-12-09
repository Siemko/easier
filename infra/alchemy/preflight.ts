#!/usr/bin/env bun
import { resolve } from "node:path";
import { Effect } from "effect";
import { defaultHostedStackConfig, planHostedStack } from "./alchemy.run.ts";

async function runAws(args: string[]): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  const proc = Bun.spawn(["aws", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() };
}

const profile = defaultHostedStackConfig.awsProfile;
const region = defaultHostedStackConfig.region;
const templatePath = resolve(import.meta.dir, "../byoc/cloudformation/easier-dataplane.yaml");

console.log(`=== Easier AWS Infrastructure Pre-Flight (profile=${profile}, region=${region}) ===`);

const idRes = await runAws(["sts", "get-caller-identity", "--profile", profile, "--output", "json"]);
if (!idRes.ok) {
  console.error("Failed to verify AWS caller identity:", idRes.stderr);
  process.exit(1);
}
const identity = JSON.parse(idRes.stdout) as { Account: string; Arn: string };
console.log(`1. AWS Identity OK: account=${identity.Account} arn=${identity.Arn}`);

const valRes = await runAws([
  "cloudformation",
  "validate-template",
  "--profile",
  profile,
  "--region",
  region,
  "--template-body",
  `file://${templatePath}`,
  "--output",
  "json",
]);
if (!valRes.ok) {
  console.error("CloudFormation template validation failed:", valRes.stderr);
  process.exit(1);
}
const valJson = JSON.parse(valRes.stdout) as { Parameters?: Array<{ ParameterKey: string }> };
console.log(
  `2. CloudFormation Template Valid: ${valJson.Parameters?.length ?? 0} parameters (${valJson.Parameters?.map((p) => p.ParameterKey).join(", ")})`,
);

const stacksRes = await runAws([
  "cloudformation",
  "list-stacks",
  "--profile",
  profile,
  "--region",
  region,
  "--stack-status-filter",
  "CREATE_COMPLETE",
  "UPDATE_COMPLETE",
  "CREATE_IN_PROGRESS",
  "UPDATE_IN_PROGRESS",
  "--output",
  "json",
]);
if (stacksRes.ok) {
  const parsed = JSON.parse(stacksRes.stdout) as { StackSummaries?: Array<{ StackName: string; StackStatus: string }> };
  const easierStacks = (parsed.StackSummaries ?? []).filter((s) => s.StackName.startsWith("easier-"));
  console.log(
    `3. Existing easier-* stacks in ${region}: ${easierStacks.length === 0 ? "none" : easierStacks.map((s) => `${s.StackName} (${s.StackStatus})`).join(", ")}`,
  );
} else {
  console.log(`3. Could not list stacks (non-fatal): ${stacksRes.stderr}`);
}

const plan = await Effect.runPromise(planHostedStack(defaultHostedStackConfig));
console.log("4. Planned Stack Summary:", JSON.stringify(plan, null, 2));
