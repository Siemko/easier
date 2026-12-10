#!/usr/bin/env bun
// Decides whether a scheduled smoke run alerts: on the first failure and on the first pass after failures, never
// while a Deploy run is in progress (it runs its own smoke test and alerts on its failure), and judging "first"
// against earlier runs that didn't overlap a deploy.
//
// Usage (in smoke.yml): bun scripts/deploy/smoke-alert.ts --outcome success|failure
// Env: GH_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID; writes notify=failing|recovered|"" to $GITHUB_OUTPUT.
import { appendFileSync } from "node:fs";

export type Run = { databaseId: number; status: string; conclusion: string; startedAt: string; updatedAt: string };
export type Decision = { notify: "" | "failing" | "recovered"; why: string };

type Window = { start: number; end: number };

// Longer than the deploy job's 90-minute timeout: a run still "in progress" after that is stuck (e.g. waiting for an
// approval or a runner) and doesn't silence alerts.
export const DEPLOY_MAX_MS = 100 * 60_000;

function window(run: Run, now: number, maxMs = Infinity): Window {
  const start = Date.parse(run.startedAt);
  return { start, end: run.status === "completed" ? Date.parse(run.updatedAt) : Math.min(now, start + maxMs) };
}

const deployActive = (d: Run, now: number) => d.status !== "completed" && now - Date.parse(d.startedAt) < DEPLOY_MAX_MS;

const overlaps = (a: Window, b: Window) => a.start <= b.end && b.start <= a.end;

export function decide(input: {
  outcome: string;
  runId: number;
  now: number;
  smokeRuns: readonly Run[];
  deployRuns: readonly Run[];
}): Decision {
  const { outcome, runId, now, smokeRuns, deployRuns } = input;
  if (outcome !== "success" && outcome !== "failure") return { notify: "", why: `smoke step ${outcome}` };
  if (deployRuns.some((d) => deployActive(d, now))) return { notify: "", why: "a Deploy run is in progress" };

  const deploys = deployRuns.map((d) => window(d, now, DEPLOY_MAX_MS));
  const self = smokeRuns.find((r) => r.databaseId === runId);
  const selfWindow = { start: self ? Date.parse(self.startedAt) : now, end: now };
  if (deploys.some((d) => overlaps(d, selfWindow))) return { notify: "", why: "a Deploy run overlapped this run" };

  const previous = smokeRuns
    .filter((r) => r.databaseId !== runId && r.status === "completed")
    .filter((r) => r.conclusion === "success" || r.conclusion === "failure")
    .filter((r) => !deploys.some((d) => overlaps(d, window(r, now))))
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
  const before = previous?.conclusion ?? "none";

  if (outcome === "failure" && before !== "failure") return { notify: "failing", why: `previous run: ${before}` };
  if (outcome === "success" && before === "failure") return { notify: "recovered", why: "previous run: failure" };
  return { notify: "", why: `previous run: ${before}, unchanged` };
}

function runs(workflow: string, extra: string[]): Run[] {
  const repo = process.env["GITHUB_REPOSITORY"] ?? "";
  const p = Bun.spawnSync(
    ["gh", "run", "list", "-R", repo, "--workflow", workflow, ...extra,
      "--json", "databaseId,status,conclusion,startedAt,updatedAt"],
    { stdout: "pipe", stderr: "pipe" },
  );
  const stderr = p.stderr.toString().trim();
  // A workflow that isn't on the default branch yet has no runs.
  if (p.exitCode !== 0 && /not found on the default branch/.test(stderr)) return [];
  if (p.exitCode !== 0) throw new Error(`gh run list ${workflow}: ${stderr}`);
  return JSON.parse(p.stdout.toString()) as Run[];
}

if (import.meta.main) {
  const i = process.argv.indexOf("--outcome");
  const outcome = i >= 0 ? (process.argv[i + 1] ?? "") : "";
  let decision: Decision;
  try {
    decision = decide({
      outcome,
      runId: Number(process.env["GITHUB_RUN_ID"]),
      now: Date.now(),
      smokeRuns: runs("smoke.yml", ["--branch", "main", "-L", "30"]),
      deployRuns: runs("deploy.yml", ["-L", "10"]),
    });
  } catch (err) {
    // Without history, a failure still alerts (a duplicate beats a missed outage).
    const why = `run history unavailable: ${err instanceof Error ? err.message : String(err)}`;
    decision = { notify: outcome === "failure" ? "failing" : "", why };
  }
  console.log(`smoke ${outcome}: alert ${decision.notify || "none"} (${decision.why})`);
  const out = process.env["GITHUB_OUTPUT"];
  if (out) appendFileSync(out, `notify=${decision.notify}\n`);
}
