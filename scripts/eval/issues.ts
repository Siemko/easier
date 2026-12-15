#!/usr/bin/env bun
// Turns failed prompts into GitHub issues (off by default): one open issue per prompt, titled `Agent eval: <id> fails`;
// a prompt that fails again gets a comment on its open issue instead of a new one.
//
//   GH_TOKEN=… GITHUB_REPOSITORY=owner/repo bun scripts/eval/issues.ts --results eval-out/results.json
//
// A separate step from the evaluation (in CI, a separate job): the GitHub token never coexists with a running agent.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { PromptResult } from "./harness.ts";
import { PROMPTS } from "./prompts.ts";
import { codeSpan, DETAIL_MAX, fenced, knownSecrets, redact } from "./redact.ts";
import { RESULTS_VERSION, type EvalResults } from "./report.ts";

/** Runs `gh` with `args`, returning stdout (throws on a non-zero exit). Injected in the tests. */
export type GhExec = (args: readonly string[]) => Promise<string>;

export const ghExec: GhExec = (args) =>
  new Promise((resolve, reject) => {
    const child = spawn("gh", [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`gh ${args[0]} ${args[1]}: ${err.trim()}`))));
  });

export const issueTitle = (id: string) => `Agent eval: ${id} fails`;

/** A failure detail for the issue body, at most DETAIL_MAX characters (results.json may predate the cap). */
const capped = (detail: string) => (detail.length > DETAIL_MAX ? `${detail.slice(0, DETAIL_MAX - 1)}…` : detail);

/**
 * The issue body. Every field the agent could have influenced (its last message, failure details quoting build errors
 * and app bodies, its status, tool names, the first deploy target) goes into a code span or a fence it can't close,
 * with `@` mentions and `#123` references broken (redact.ts `neutralize`): the issue is public and must not ping
 * anyone, link anything or render the agent's markdown. `result.id` is checked against the prompts by the caller.
 */
export function issueBody(result: PromptResult, prompt: string, run: EvalResults): string {
  const lines = [
    `The nightly agent evaluation's prompt ${codeSpan(result.id)} (${codeSpan(result.kind)}, ${codeSpan(result.category)}) ` +
      `failed on ${codeSpan(run.started_at.slice(0, 10))}.`,
    "",
    `- **Why:** ${codeSpan(result.failure?.reason ?? "?")}`,
    `- **Agent:** ${codeSpan(run.agent)}, model ${codeSpan(run.model)}, MCP ${codeSpan(run.mcp)}; ` +
      `status ${codeSpan(result.agent_status ?? "–")}, ${Number(result.turns)} turns, ${Number(result.tool_calls.total)} tool calls`,
    `- **Tools, in order:** ${codeSpan(result.tool_calls.sequence.slice(0, 40).join(" → ") || "none")}`,
    `- **First deploy attempt:** ${codeSpan(result.first_deploy ?? "none")}`,
    `- **Run:** ${codeSpan(run.run_url || "local")} (the \`agent-eval-results\` artifact has the transcript, ` +
      `${codeSpan(`transcripts/${result.id}.jsonl`)})`,
  ];
  if (result.failure?.detail) lines.push("", "**Detail:**", "", fenced(capped(result.failure.detail)));
  lines.push("", "<details><summary>Prompt</summary>", "", fenced(prompt), "", "</details>");
  if (result.final_text) {
    lines.push("", "<details><summary>The agent's last message</summary>", "", fenced(result.final_text), "", "</details>");
  }
  lines.push("", "Part of #11. Close this once the prompt passes again (a new failure opens a new issue).");
  return `${lines.join("\n")}\n`;
}

/** Files or updates one issue per failed (not skipped) prompt; returns what it did, for the log. */
export async function fileIssues(
  run: EvalResults,
  prompts: ReadonlyMap<string, string>,
  repo: string,
  gh: GhExec = ghExec,
): Promise<string[]> {
  const done: string[] = [];
  const failed = run.results.filter((r) => {
    if (r.ok || r.skipped) return false;
    // The id goes into the title, the body and a path: only the prompts this checkout knows (results.json was
    // written on a runner where the agent ran).
    if (typeof r.id !== "string" || !prompts.has(r.id)) {
      done.push(`skipped a result with an unknown prompt id`);
      return false;
    }
    return true;
  });
  if (failed.length === 0) return done;
  const open = JSON.parse(
    await gh([
      "issue",
      "list",
      "--repo",
      repo,
      "--state",
      "open",
      "--search",
      'in:title "Agent eval:"',
      "--limit",
      "200",
      "--json",
      "number,title",
    ]),
  ) as Array<{ number: number; title: string }>;
  for (const result of failed) {
    const title = issueTitle(result.id);
    // results.json is redacted already; the issue is public, so once more.
    const body = redact(issueBody(result, prompts.get(result.id)!, run), knownSecrets());
    const existing = open.find((i) => i.title === title);
    if (existing) {
      await gh(["issue", "comment", String(existing.number), "--repo", repo, "--body", body]);
      done.push(`commented on #${existing.number} (${result.id})`);
    } else {
      const url = (await gh(["issue", "create", "--repo", repo, "--title", title, "--body", body])).trim();
      done.push(`opened ${url} (${result.id})`);
    }
  }
  return done;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const i = args.indexOf("--results");
  const resultsPath = i >= 0 ? args[i + 1] : undefined;
  const repo = process.env["GITHUB_REPOSITORY"];
  if (!resultsPath || !repo) {
    console.error("usage: GITHUB_REPOSITORY=owner/repo issues.ts --results <results.json> (needs gh, signed in or GH_TOKEN)");
    process.exit(2);
  }
  const run = JSON.parse(readFileSync(resultsPath, "utf8")) as EvalResults;
  if (run.version !== RESULTS_VERSION) {
    console.error(`results.json is version ${String(run.version)}, expected ${RESULTS_VERSION}`);
    process.exit(2);
  }
  if (run.dry_run) {
    console.log("a dry run: no issues filed");
    process.exit(0);
  }
  for (const line of await fileIssues(run, new Map(PROMPTS.map((p) => [p.id, p.prompt])), repo)) console.log(`issue: ${line}`);
}
