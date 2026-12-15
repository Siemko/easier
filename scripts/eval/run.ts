#!/usr/bin/env bun
// The nightly agent evaluation (issue #11): a coding agent with the Easier MCP server installed gets each prompt in an
// empty directory; we record whether its app went live, how fast, with which tools, and why not. Runbook:
// docs/operations/agent-eval.md.
//
//   bun scripts/eval/run.ts --dry-run                  # fake agent + fake Easier: no secrets, no network, no cost
//   EASIER_EVAL_TOKEN=eas_… ANTHROPIC_API_KEY=sk-ant-… bun scripts/eval/run.ts [--prompts express-api,intent]
//   EASIER_EVAL_TOKEN=eas_… bun scripts/eval/run.ts --cleanup-only   # delete every app the eval account owns
//
// Env: EASIER_EVAL_TOKEN (the eval account's token), ANTHROPIC_API_KEY (for Claude Code), EASIER_API_URL (default
// https://api.easier.sh), EVAL_MODEL (default below), CLAUDE_BIN (default `claude`), GITHUB_* (links). Filing issues
// is a separate step (issues.ts), so no GitHub token is around while an agent runs.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ClaudeCodeRunner, type AgentRunner, type McpServerConfig } from "./agent.ts";
import { EasierApi, EVAL_EMAIL, probeUrl } from "./easier-api.ts";
import { FakeAgent, startFakeBackend, type FakeBackend } from "./fake.ts";
import { cleanupOnly, runEval } from "./harness.ts";
import { PROMPTS, selectPrompts } from "./prompts.ts";
import { knownSecrets, redact } from "./redact.ts";
import { computeTotals, loadHistory, renderSummary, RESULTS_VERSION, type EvalResults } from "./report.ts";

/** The cheapest current Claude model (keeps the nightly cost low); override with --model or EVAL_MODEL. */
export const DEFAULT_MODEL = "claude-haiku-5-5";
const REPO_ROOT = resolve(import.meta.dir, "../..");
const MCP_PACKAGE = JSON.parse(await Bun.file(join(REPO_ROOT, "apps/mcp/package.json")).text()) as { version: string };

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    "dry-run": { type: "boolean", default: false },
    prompts: { type: "string", default: "" },
    model: { type: "string", default: process.env["EVAL_MODEL"] || DEFAULT_MODEL },
    concurrency: { type: "string", default: "3" },
    "max-turns": { type: "string", default: "40" },
    "max-budget-usd": { type: "string", default: "2" },
    "total-budget-usd": { type: "string", default: process.env["EVAL_TOTAL_BUDGET_USD"] || "30" },
    "timeout-min": { type: "string", default: "15" },
    "grace-sec": { type: "string", default: "240" },
    mcp: { type: "string", default: "repo" },
    out: { type: "string", default: "eval-out" },
    history: { type: "string" },
    "keep-apps": { type: "boolean", default: false },
    "cleanup-only": { type: "boolean", default: false },
    "no-bare": { type: "boolean", default: false },
    list: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.log(
    [
      "usage: bun scripts/eval/run.ts [options]",
      "  --dry-run               fake agent and fake Easier (no secrets, no network, no cost)",
      "  --prompts a,b           only these prompt ids, categories or kinds (deploy, intent)",
      `  --model ID              agent model (default ${DEFAULT_MODEL}, or EVAL_MODEL)`,
      "  --concurrency N         prompts at once (default 3)",
      "  --max-turns N           per prompt (default 40)",
      "  --max-budget-usd N      per prompt (default 2)",
      "  --total-budget-usd N    no new prompt starts past this (default 30, or EVAL_TOTAL_BUDGET_USD)",
      "  --timeout-min N         per prompt, then the agent is killed (default 15)",
      "  --grace-sec N           keep checking the URL after the agent ends (default 240)",
      "  --mcp repo|npm          the MCP server from this checkout (default) or the published easier-sh-mcp",
      "  --out DIR               results.json, summary.md, transcripts/ (default eval-out)",
      "  --history DIR           earlier results.json files, for the weekly trend",
      "  --keep-apps             don't delete the apps (debugging; a run without it deletes them)",
      "  --cleanup-only          only delete every app the eval account owns (after a timeout or cancel)",
      "  --no-bare               run Claude Code without --bare (picks up local settings: not for CI)",
      "  --list                  print the prompts and exit",
    ].join("\n"),
  );
  process.exit(0);
}

if (values.list) {
  for (const p of PROMPTS) console.log(`${p.id.padEnd(26)} ${p.kind.padEnd(7)} ${p.category}`);
  process.exit(0);
}

const num = (name: string, raw: string, min: number) => {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) {
    console.error(`--${name} must be a number ≥ ${min}`);
    process.exit(2);
  }
  return n;
};

const dryRun = values["dry-run"];

if (values["cleanup-only"]) {
  if (dryRun) {
    console.log("--cleanup-only: nothing to do in a dry run");
    process.exit(0);
  }
  const cleanupToken = process.env["EASIER_EVAL_TOKEN"] ?? "";
  if (!cleanupToken) {
    console.error("missing EASIER_EVAL_TOKEN; see docs/operations/agent-eval.md");
    process.exit(2);
  }
  const cleanupApi = new EasierApi((process.env["EASIER_API_URL"] || "https://api.easier.sh").replace(/\/+$/, ""), cleanupToken);
  try {
    const swept = await cleanupOnly(cleanupApi, EVAL_EMAIL);
    console.log(`cleanup: deleted ${swept.deleted} app(s) of the eval account`);
    for (const f of swept.failed) console.error(redact(`cleanup failed: ${f}`, [cleanupToken]));
    process.exit(swept.failed.length > 0 ? 1 : 0);
  } catch (err) {
    console.error(redact(`cleanup FAILED: ${err instanceof Error ? err.message : String(err)}`, [cleanupToken]));
    process.exit(1);
  }
}
const prompts = selectPrompts(values.prompts.split(",").map((s) => s.trim()).filter(Boolean));
const outDir = resolve(values.out);
const limits = {
  concurrency: num("concurrency", values.concurrency, 1),
  max_turns: num("max-turns", values["max-turns"], 1),
  max_budget_usd: num("max-budget-usd", values["max-budget-usd"], 0.01),
  total_budget_usd: num("total-budget-usd", values["total-budget-usd"], 0),
  timeout_s: num("timeout-min", values["timeout-min"], 1) * 60,
};
const graceMs = num("grace-sec", values["grace-sec"], 0) * 1000;

let backend: FakeBackend | undefined;
let apiUrl: string;
let token: string;
let agent: AgentRunner;
let mcp: McpServerConfig;
const anthropicKey = process.env["ANTHROPIC_API_KEY"] ?? "";

if (dryRun) {
  token = `eas_${"0".repeat(48)}`;
  backend = startFakeBackend({ token });
  apiUrl = backend.apiUrl;
  agent = new FakeAgent();
} else {
  token = process.env["EASIER_EVAL_TOKEN"] ?? "";
  apiUrl = (process.env["EASIER_API_URL"] || "https://api.easier.sh").replace(/\/+$/, "");
  const missing = [!token && "EASIER_EVAL_TOKEN", !anthropicKey && "ANTHROPIC_API_KEY"].filter(Boolean);
  if (missing.length > 0) {
    console.error(`missing ${missing.join(" and ")} (or run with --dry-run); see docs/operations/agent-eval.md`);
    process.exit(2);
  }
  const cacheDir = join(tmpdir(), "easier-eval-cache");
  mkdirSync(cacheDir, { recursive: true });
  agent = new ClaudeCodeRunner({
    bin: process.env["CLAUDE_BIN"] || "claude",
    apiKey: anthropicKey,
    bare: !values["no-bare"],
    cacheDir,
  });
}

if (values.mcp !== "repo" && values.mcp !== "npm") {
  console.error("--mcp must be repo or npm");
  process.exit(2);
}
mcp =
  values.mcp === "npm"
    ? { command: "npx", args: ["-y", "easier-sh-mcp@latest"], env: { EASIER_AGENT_TOKEN: token, EASIER_API_URL: apiUrl } }
    : {
        command: process.execPath,
        args: [join(REPO_ROOT, "apps/mcp/src/index.ts")],
        env: { EASIER_AGENT_TOKEN: token, EASIER_API_URL: apiUrl },
      };

const gitSha = (() => {
  if (process.env["GITHUB_SHA"]) return process.env["GITHUB_SHA"];
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
})();
const runUrl =
  process.env["GITHUB_SERVER_URL"] && process.env["GITHUB_REPOSITORY"] && process.env["GITHUB_RUN_ID"]
    ? `${process.env["GITHUB_SERVER_URL"]}/${process.env["GITHUB_REPOSITORY"]}/actions/runs/${process.env["GITHUB_RUN_ID"]}`
    : "";

const secrets = [...new Set([token, anthropicKey, ...knownSecrets()].filter((s) => s.length >= 8))];
/** Everything printed or written goes through this: the job log, the artifact and the job summary are public. */
const say = (line: string) => console.log(redact(line, secrets));

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const startedAt = new Date().toISOString();
const api = new EasierApi(apiUrl, token);
say(
  `agent eval: ${prompts.length} prompt(s) against ${apiUrl}${dryRun ? " (dry run)" : ""}, model ${values.model}, ` +
    `${limits.concurrency} at once, ≤ $${limits.max_budget_usd}/prompt, ≤ $${limits.total_budget_usd} total`,
);

let exitCode = 0;
try {
  const run = await runEval(
    {
      prompts,
      model: values.model,
      concurrency: limits.concurrency,
      maxTurns: limits.max_turns,
      maxBudgetUsd: limits.max_budget_usd,
      totalBudgetUsd: limits.total_budget_usd,
      timeoutMs: limits.timeout_s * 1000,
      graceMs: dryRun ? Math.min(graceMs, 2_000) : graceMs,
      probeIntervalMs: dryRun ? 50 : 5_000,
      keepApps: values["keep-apps"],
      expectEmail: EVAL_EMAIL,
      outDir,
      secrets,
      log: say,
    },
    { agent, api, mcp, probe: (url) => probeUrl(url, { apiUrl, token }) },
  );

  const results: EvalResults = {
    version: RESULTS_VERSION,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    dry_run: dryRun,
    api_url: apiUrl,
    agent: await agent.describe(),
    model: values.model,
    mcp: values.mcp === "npm" ? "easier-sh-mcp@latest (npm)" : `easier-sh-mcp ${MCP_PACKAGE.version} (this checkout)`,
    git_sha: gitSha,
    run_url: runUrl,
    limits,
    totals: computeTotals(run.results, run.costUsd),
    cleanup: run.cleanup,
    results: run.results,
  };
  // Every string in it (final texts, failure details, cleanup errors) is redacted once more as a whole; the
  // replacement has no characters JSON would escape, so the file stays valid.
  writeFileSync(join(outDir, "results.json"), redact(`${JSON.stringify(results, null, 2)}\n`, secrets));
  const summary = redact(renderSummary(results, values.history ? loadHistory(values.history) : []), secrets);
  writeFileSync(join(outDir, "summary.md"), summary);
  say(`\n${summary}`);
  say(`results: ${join(outDir, "results.json")}`);
} catch (err) {
  console.error(redact(`agent eval FAILED: ${err instanceof Error ? err.message : String(err)}`, secrets));
  exitCode = 1;
} finally {
  await backend?.stop();
}
process.exit(exitCode);
