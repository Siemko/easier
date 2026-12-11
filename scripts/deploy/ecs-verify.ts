#!/usr/bin/env bun
// Confirms an ECS service finished rolling out the expected image: one deployment, COMPLETED, running = desired, and
// every running task's container on that image. On failure prints the rollout reason and recent stopped tasks.
// Reads tasks, never task definitions (the control plane's carries secrets in its environment).
//
// Usage: bun scripts/deploy/ecs-verify.ts --cluster <name> --service <name> --container <name> --image <uri>
//          [--timeout-minutes 15]
import { appendFileSync } from "node:fs";

class VerifyFailure extends Error {}

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const value = i >= 0 ? process.argv[i + 1] : fallback;
  if (value === undefined) throw new VerifyFailure(`--${name} is required`);
  return value;
}

function aws(args: string[]): Record<string, unknown> {
  const p = Bun.spawnSync(["aws", ...args, "--output", "json"], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new VerifyFailure(`aws ${args.slice(0, 2).join(" ")}: ${p.stderr.toString().trim()}`);
  return JSON.parse(p.stdout.toString() || "{}") as Record<string, unknown>;
}

type Deployment = {
  status: string;
  rolloutState?: string;
  rolloutStateReason?: string;
  runningCount: number;
  desiredCount: number;
  failedTasks?: number;
};
type Task = {
  taskArn: string;
  lastStatus?: string;
  stoppedReason?: string;
  stoppedAt?: string;
  containers?: { name: string; image?: string; reason?: string; exitCode?: number }[];
};

function describeTasks(cluster: string, service: string, desiredStatus: "RUNNING" | "STOPPED"): Task[] {
  const arns = (aws(["ecs", "list-tasks", "--cluster", cluster, "--service-name", service, "--desired-status", desiredStatus])[
    "taskArns"
  ] as string[] | undefined) ?? [];
  if (arns.length === 0) return [];
  return (aws(["ecs", "describe-tasks", "--cluster", cluster, "--tasks", ...arns.slice(0, 100)])["tasks"] as Task[]) ?? [];
}

async function main(): Promise<void> {
  const cluster = arg("cluster");
  const service = arg("service");
  const container = arg("container");
  const image = arg("image");
  const deadline = Date.now() + Number(arg("timeout-minutes", "15")) * 60_000;

  let last = "";
  // A stable service on another image: ECS rolled back (circuit breaker) or the update never reached it.
  let stableOnOtherImage = 0;
  for (;;) {
    const svc = (aws(["ecs", "describe-services", "--cluster", cluster, "--services", service])["services"] as
      | { deployments?: Deployment[] }[]
      | undefined)?.[0];
    if (!svc) throw new VerifyFailure(`service ${service} not found`);
    const deployments = svc.deployments ?? [];
    const primary = deployments.find((d) => d.status === "PRIMARY");
    if (primary?.rolloutState === "FAILED") {
      throw new VerifyFailure(`${service} rollout FAILED: ${primary.rolloutStateReason ?? "no reason given"}`);
    }
    const state = `${primary?.rolloutState ?? "?"} running=${primary?.runningCount}/${primary?.desiredCount} deployments=${deployments.length}`;
    if (state !== last) console.log(`${service}: ${(last = state)}`);
    if (primary?.rolloutState === "COMPLETED" && deployments.length === 1 && primary.runningCount === primary.desiredCount) {
      const tasks = describeTasks(cluster, service, "RUNNING");
      const images = tasks.map((t) => t.containers?.find((c) => c.name === container)?.image ?? "?");
      const wrong = images.filter((i) => i !== image);
      if (tasks.length > 0 && wrong.length === 0) {
        console.log(`${service}: ${tasks.length} task(s) on ${image}`);
        const file = process.env["GITHUB_STEP_SUMMARY"];
        if (file) appendFileSync(file, `**${service}**: ${tasks.length} task(s) running \`${image}\`.\n`);
        return;
      }
      if (tasks.length > 0 && wrong.length === tasks.length && ++stableOnOtherImage >= 3) {
        throw new VerifyFailure(
          `${service} is stable on ${[...new Set(wrong)].join(", ")}, not ${image}: the rollout was rolled back or ` +
            "never reached the service" +
            (/circuit breaker/i.test(primary.rolloutStateReason ?? "") ? ` (${primary.rolloutStateReason})` : ""),
        );
      }
      if (Date.now() > deadline) throw new VerifyFailure(`${service} runs ${[...new Set(wrong)].join(", ")}, expected ${image}`);
    } else {
      stableOnOtherImage = 0;
    }
    if (Date.now() > deadline) throw new VerifyFailure(`${service} not stable: ${state}`);
    await Bun.sleep(10_000);
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`::error::${message}`);
  try {
    const cluster = arg("cluster");
    const service = arg("service");
    const stopped = describeTasks(cluster, service, "STOPPED")
      .sort((a, b) => (b.stoppedAt ?? "").localeCompare(a.stoppedAt ?? ""))
      .slice(0, 5);
    for (const t of stopped) {
      const reasons = (t.containers ?? []).map((c) => `${c.name} exit=${c.exitCode ?? "?"} ${c.reason ?? ""}`.trim());
      console.log(`  stopped ${t.taskArn.split("/").pop()} at ${t.stoppedAt}: ${t.stoppedReason ?? ""} [${reasons.join("; ")}]`);
    }
  } catch {
    // diagnostics only
  }
  process.exit(1);
});
