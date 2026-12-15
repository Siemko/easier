// Turns failed prompts into GitHub issues (`--file-issues`, off by default): one open issue per prompt, titled
// `Agent eval: <id> fails`; a prompt that fails again gets a comment on its open issue instead of a new one.
import { spawn } from "node:child_process";
import type { PromptResult } from "./harness.ts";
import type { EvalResults } from "./report.ts";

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

export function issueBody(result: PromptResult, prompt: string, run: EvalResults): string {
  const lines = [
    `The nightly agent evaluation's prompt \`${result.id}\` (${result.kind}, ${result.category}) failed on ` +
      `${run.started_at.slice(0, 10)}.`,
    "",
    `- **Why:** \`${result.failure?.reason ?? "?"}\` ${result.failure?.detail ?? ""}`,
    `- **Agent:** ${run.agent}, model \`${run.model}\`, MCP ${run.mcp}; status ${result.agent_status ?? "–"}, ` +
      `${result.turns} turns, ${result.tool_calls.total} tool calls`,
    `- **Tools, in order:** ${result.tool_calls.sequence.slice(0, 40).join(" → ") || "none"}`,
    `- **First deploy attempt:** ${result.first_deploy ?? "none"}`,
    `- **Run:** ${run.run_url || "local"} (the \`agent-eval-results\` artifact has the transcript, ` +
      `\`transcripts/${result.id}.jsonl\`)`,
    "",
    "<details><summary>Prompt</summary>",
    "",
    "```text",
    prompt,
    "```",
    "",
    "</details>",
  ];
  if (result.final_text) {
    lines.push("", "<details><summary>The agent's last message</summary>", "", "```text", result.final_text, "```", "", "</details>");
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
  const failed = run.results.filter((r) => !r.ok && !r.skipped);
  if (failed.length === 0) return [];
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
  const done: string[] = [];
  for (const result of failed) {
    const title = issueTitle(result.id);
    const body = issueBody(result, prompts.get(result.id) ?? "", run);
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
