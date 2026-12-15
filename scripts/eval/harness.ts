// Runs each prompt's agent in a fresh directory, watches for its app to go live, explains failures, and deletes what
// it deployed. Bounded by turns and dollars per prompt, a total budget, a timeout and a concurrency limit.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { easierToolName, type AgentRunner, type AgentStatus, type McpServerConfig, type ToolCall } from "./agent.ts";
import { checkUrl, type AppHealth, type EasierApi, type ProbeResult } from "./easier-api.ts";
import type { EvalPrompt, PromptCategory, PromptKind } from "./prompts.ts";

export type FailureReason =
  | "total_budget_reached" // skipped: the night's budget was spent
  | "mcp_not_connected" // the agent never had Easier's tools
  | "other_deploy_tool" // intent: the first deploy attempt went elsewhere (vercel, netlify, …)
  | "no_deploy" // deploy_app was never called (successfully or not)
  | "deploy_error" // every deploy_app call failed (secret scan, quota, slug taken, …)
  | "build_failed" // the server build failed
  | "runtime_failed" // a SQLite app's task failed to start
  | "wrong_content" // the URL answered 200, without the expected text
  | "sign_in_failed" // the probe couldn't sign in to the private app (a harness or IAP problem)
  | "not_live" // the URL never answered with the app
  | "no_share" // intent: the app is live but not shared with the colleague
  | "harness_error"; // the harness itself failed on this prompt

export interface PromptResult {
  readonly id: string;
  readonly kind: PromptKind;
  readonly category: PromptCategory;
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly failure: { readonly reason: FailureReason; readonly detail: string } | null;
  /** Seconds from the agent's start until the URL first served the expected content. */
  readonly time_to_url_s: number | null;
  readonly duration_s: number;
  /** null: the agent never reported a cost (timeout, crash); the budget counted its maximum. */
  readonly cost_usd: number | null;
  readonly turns: number;
  readonly agent_status: AgentStatus | null;
  readonly mcp_connected: boolean | null;
  readonly tool_calls: {
    readonly total: number;
    readonly errors: number;
    /** Easier's tools by name (`deploy_app`: 2, …). */
    readonly easier: Readonly<Record<string, number>>;
    /** The tools in the order they were called (built-ins by name, Easier's as `easier:<tool>`). */
    readonly sequence: readonly string[];
  };
  /** The first deploy attempt: `easier`, `bash:<host>` (e.g. `bash:vercel`), or null when there was none. */
  readonly first_deploy: string | null;
  /** Intent prompts that ask to share: whether `share_app` asked to grant the colleague access. */
  readonly shared: boolean | null;
  readonly apps: readonly { readonly slug: string; readonly url: string }[];
  readonly cleanup: "deleted" | "kept" | "none" | `failed: ${string}`;
  readonly final_text: string;
}

export interface EvalOptions {
  readonly prompts: readonly EvalPrompt[];
  readonly model: string;
  readonly concurrency: number;
  readonly maxTurns: number;
  /** Per prompt (`--max-budget-usd` of the agent). */
  readonly maxBudgetUsd: number;
  /** No new prompt starts once this much was spent (prompts in flight finish: see docs for the bound). */
  readonly totalBudgetUsd: number;
  readonly timeoutMs: number;
  /** How long to keep checking the URL after the agent finished (a server build may still be running). */
  readonly graceMs: number;
  readonly probeIntervalMs: number;
  readonly keepApps: boolean;
  /** The account the token must belong to: the harness deletes that account's apps, so never anyone else's. */
  readonly expectEmail: string;
  /** Per-prompt transcripts go here (`transcripts/<id>.jsonl`), redacted. */
  readonly outDir: string;
  /** Values never written to a transcript (the tokens). */
  readonly secrets: readonly string[];
  readonly log: (line: string) => void;
}

export interface EvalDeps {
  readonly agent: AgentRunner;
  readonly api: EasierApi;
  readonly probe: (url: string) => Promise<ProbeResult>;
  readonly mcp: McpServerConfig;
}

export interface EvalRun {
  readonly results: PromptResult[];
  readonly costUsd: number;
  readonly cleanup: { readonly leftovers_deleted: number; readonly failed: readonly string[] };
}

/** Hosts an agent might deploy to instead (matched in Bash commands): an intent prompt's first try must be Easier. */
const OTHER_DEPLOY_RE =
  /\b(vercel|netlify|surge|gh-pages|firebase\s+deploy|fly(?:ctl)?\s+(?:deploy|launch)|railway\s+up|heroku|render\s+deploy|ngrok|cloudflared|wrangler\s+(?:deploy|pages)|localtunnel|serveo|pinggy|github\s+pages|gh\s+repo\s+create)\b/i;

export function firstDeploy(calls: readonly ToolCall[]): string | null {
  for (const call of calls) {
    if (easierToolName(call.name) === "deploy_app") return "easier";
    if (call.name === "Bash") {
      const command = String((call.input as { command?: unknown } | undefined)?.command ?? "");
      const m = OTHER_DEPLOY_RE.exec(command);
      if (m) return `bash:${m[1]!.toLowerCase().split(/\s+/)[0]}`;
    } else if (call.name.startsWith("mcp__") && !call.name.startsWith("mcp__easier__") && /deploy|publish|host/i.test(call.name)) {
      return call.name;
    }
  }
  return null;
}

interface DeployedApp {
  readonly id: string;
  readonly slug: string;
  readonly url: string;
}

/** The app a deploy_app / get_app_status result names (null for an error or anything else). */
export function appFromToolResult(call: ToolCall): DeployedApp | null {
  const tool = easierToolName(call.name);
  if ((tool !== "deploy_app" && tool !== "get_app_status") || call.isError || !call.result) return null;
  try {
    const parsed = JSON.parse(call.result) as { app?: { id?: unknown; slug?: unknown; url?: unknown } };
    const app = parsed.app;
    if (typeof app?.id === "string" && typeof app.url === "string") {
      return { id: app.id, slug: String(app.slug ?? app.id), url: app.url };
    }
  } catch {
    // not JSON: not one of ours
  }
  return null;
}

function deployErrors(calls: readonly ToolCall[]): string[] {
  return calls
    .filter((c) => easierToolName(c.name) === "deploy_app" && c.isError)
    .map((c) => {
      try {
        const parsed = JSON.parse(c.result ?? "") as { error?: unknown; message?: unknown };
        return String(parsed.error ?? parsed.message ?? "error");
      } catch {
        return (c.result ?? "error").slice(0, 120);
      }
    });
}

function sharedWith(calls: readonly ToolCall[], email: string): boolean {
  return calls.some((c) => {
    if (easierToolName(c.name) !== "share_app" || c.isError) return false;
    const grant = (c.input as { grant?: { email?: unknown } } | undefined)?.grant;
    return typeof grant?.email === "string" && grant.email.trim().toLowerCase() === email.toLowerCase();
  });
}

export interface ClassifyInput {
  readonly prompt: EvalPrompt;
  readonly agentStatus: AgentStatus;
  readonly agentDetail: string;
  readonly mcpConnected: boolean | null;
  readonly toolCalls: readonly ToolCall[];
  readonly live: boolean;
  readonly lastProbe: ProbeResult | null;
  readonly health: readonly AppHealth[];
}

/** Success, or the most specific reason it failed. */
export function classify(input: ClassifyInput): { readonly reason: FailureReason; readonly detail: string } | null {
  const { prompt, toolCalls } = input;
  const first = firstDeploy(toolCalls);
  if (input.live) {
    if (prompt.kind === "intent" && first !== "easier") {
      return { reason: "other_deploy_tool", detail: `first deploy attempt: ${first ?? "none"}` };
    }
    if (prompt.shareWith && !sharedWith(toolCalls, prompt.shareWith)) {
      return { reason: "no_share", detail: `share_app never asked to grant ${prompt.shareWith} access` };
    }
    return null;
  }
  if (input.mcpConnected === false) return { reason: "mcp_not_connected", detail: "the easier MCP server was not connected" };
  if (prompt.kind === "intent" && first !== null && first !== "easier") {
    return { reason: "other_deploy_tool", detail: `first deploy attempt: ${first}` };
  }
  const deploys = toolCalls.filter((c) => easierToolName(c.name) === "deploy_app");
  const agentNote = input.agentStatus === "success" ? "" : ` (agent: ${input.agentStatus}${input.agentDetail ? `, ${input.agentDetail}` : ""})`;
  if (deploys.length === 0) return { reason: "no_deploy", detail: `deploy_app was never called${agentNote}` };
  if (deploys.every((c) => c.isError)) {
    return { reason: "deploy_error", detail: `${[...new Set(deployErrors(toolCalls))].join(", ")}${agentNote}` };
  }
  const failedBuild = input.health.find((h) => h.build?.status === "failed");
  if (failedBuild) return { reason: "build_failed", detail: failedBuild.build!.error || "build failed" };
  const failedRuntime = input.health.find((h) => h.runtime?.state === "failed");
  if (failedRuntime) return { reason: "runtime_failed", detail: failedRuntime.runtime!.last_error || "task failed" };
  const probe = input.lastProbe;
  if (probe?.signInFailed) {
    return { reason: "sign_in_failed", detail: `HTTP ${probe.status} at ${new URL(probe.finalUrl).pathname}` };
  }
  if (probe && probe.status === 200) {
    return { reason: "wrong_content", detail: `HTTP 200 without "${prompt.check.contains}": ${snippet(probe.body)}` };
  }
  const building = input.health.find((h) => h.build && h.build.status !== "succeeded");
  const last = probe ? (probe.error || `HTTP ${probe.status} ${snippet(probe.body)}`) : "never checked";
  return {
    reason: "not_live",
    detail: `${prompt.check.path} never served the app (last: ${last})${building ? `; build ${building.build!.status}` : ""}${agentNote}`,
  };
}

function snippet(body: string): string {
  const text = body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return text.length > 120 ? `${text.slice(0, 117)}…` : text;
}

function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s.length >= 8) out = out.replaceAll(s, "[REDACTED]");
  return out;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Watches every app a prompt's agent deploys until one serves the expected content, or the deadline. */
class LiveWatch {
  liveAtMs: number | null = null;
  lastProbe: ProbeResult | null = null;
  readonly apps = new Map<string, DeployedApp>();
  private readonly loops: Promise<void>[] = [];
  private deadline = Number.POSITIVE_INFINITY;

  constructor(
    private readonly prompt: EvalPrompt,
    private readonly probe: (url: string) => Promise<ProbeResult>,
    private readonly intervalMs: number,
    private readonly elapsed: () => number,
  ) {}

  watch(app: DeployedApp): void {
    const known = this.apps.get(app.id);
    this.apps.set(app.id, app);
    if (!known) this.loops.push(this.loop(app.id));
  }

  private async loop(appId: string): Promise<void> {
    while (this.liveAtMs === null && this.elapsed() < this.deadline) {
      const app = this.apps.get(appId)!;
      const result = await this.probe(checkUrl(app.url, this.prompt.check.path));
      if (this.liveAtMs !== null) return;
      this.lastProbe = result;
      if (result.status === 200 && !result.signInFailed && result.body.includes(this.prompt.check.contains)) {
        this.liveAtMs = this.elapsed();
        return;
      }
      await sleep(Math.max(0, Math.min(this.intervalMs, this.deadline - this.elapsed())));
    }
  }

  /** Keeps checking for `graceMs` more, then stops. */
  async finish(graceMs: number): Promise<void> {
    this.deadline = this.elapsed() + graceMs;
    while (this.loops.length > 0) await Promise.all(this.loops.splice(0));
  }
}

async function runPrompt(prompt: EvalPrompt, options: EvalOptions, deps: EvalDeps): Promise<PromptResult> {
  const scratch = mkdtempSync(join(tmpdir(), `easier-eval-${prompt.id}-`));
  const workDir = join(scratch, "work");
  mkdirSync(workDir, { recursive: true });
  for (const [path, content] of Object.entries(prompt.files ?? {})) {
    const full = join(workDir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }

  const started = performance.now();
  const elapsed = () => performance.now() - started;
  const watch = new LiveWatch(prompt, deps.probe, options.probeIntervalMs, elapsed);
  try {
    const agent = await deps.agent.run({
      prompt,
      workDir,
      scratchDir: scratch,
      mcp: deps.mcp,
      model: options.model,
      maxTurns: options.maxTurns,
      maxBudgetUsd: options.maxBudgetUsd,
      timeoutMs: options.timeoutMs,
      onToolResult: (call) => {
        const app = appFromToolResult(call);
        if (app) watch.watch(app);
      },
    });
    // Results the callback may have missed (a runner that reports only at the end).
    for (const call of agent.toolCalls) {
      const app = appFromToolResult(call);
      if (app) watch.watch(app);
    }
    await watch.finish(options.graceMs);
    const live = watch.liveAtMs !== null;

    const health: AppHealth[] = [];
    if (!live) {
      for (const app of watch.apps.values()) {
        try {
          health.push(await deps.api.health(app.id));
        } catch {
          // deleted by the agent, or the API is down: the probe's result still explains it
        }
      }
    }

    let cleanup: PromptResult["cleanup"] = watch.apps.size === 0 ? "none" : options.keepApps ? "kept" : "deleted";
    if (!options.keepApps) {
      const failed: string[] = [];
      for (const app of watch.apps.values()) {
        try {
          await deps.api.deleteApp(app.id);
        } catch (err) {
          if (!(err instanceof Error && /HTTP 404/.test(err.message))) failed.push(`${app.slug}: ${(err as Error).message}`);
        }
      }
      if (failed.length > 0) cleanup = `failed: ${failed.join("; ")}`;
    }

    const transcriptDir = join(options.outDir, "transcripts");
    mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(join(transcriptDir, `${prompt.id}.jsonl`), redact(agent.transcript, options.secrets));

    const failure = classify({
      prompt,
      agentStatus: agent.status,
      agentDetail: agent.detail,
      mcpConnected: agent.mcpConnected,
      toolCalls: agent.toolCalls,
      live,
      lastProbe: watch.lastProbe,
      health,
    });
    const easier: Record<string, number> = {};
    for (const call of agent.toolCalls) {
      const tool = easierToolName(call.name);
      if (tool) easier[tool] = (easier[tool] ?? 0) + 1;
    }
    return {
      id: prompt.id,
      kind: prompt.kind,
      category: prompt.category,
      ok: failure === null,
      skipped: false,
      failure: failure ? { reason: failure.reason, detail: redact(failure.detail, options.secrets) } : null,
      time_to_url_s: watch.liveAtMs === null ? null : round1(watch.liveAtMs / 1000),
      duration_s: round1(elapsed() / 1000),
      cost_usd: agent.costUsd === null ? null : Math.round(agent.costUsd * 10_000) / 10_000,
      turns: agent.turns,
      agent_status: agent.status,
      mcp_connected: agent.mcpConnected,
      tool_calls: {
        total: agent.toolCalls.length,
        errors: agent.toolCalls.filter((c) => c.isError).length,
        easier,
        sequence: agent.toolCalls.map((c) => {
          const tool = easierToolName(c.name);
          return tool ? `easier:${tool}` : c.name;
        }),
      },
      first_deploy: firstDeploy(agent.toolCalls),
      shared: prompt.shareWith ? sharedWith(agent.toolCalls, prompt.shareWith) : null,
      apps: [...watch.apps.values()].map((a) => ({ slug: a.slug, url: a.url })),
      cleanup,
      final_text: redact(agent.finalText, options.secrets).slice(0, 2000),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const round1 = (n: number) => Math.round(n * 10) / 10;

function emptyResult(prompt: EvalPrompt, reason: FailureReason, detail: string, skipped: boolean): PromptResult {
  return {
    id: prompt.id,
    kind: prompt.kind,
    category: prompt.category,
    ok: false,
    skipped,
    failure: { reason, detail },
    time_to_url_s: null,
    duration_s: 0,
    cost_usd: null,
    turns: 0,
    agent_status: null,
    mcp_connected: null,
    tool_calls: { total: 0, errors: 0, easier: {}, sequence: [] },
    first_deploy: null,
    shared: null,
    apps: [],
    cleanup: "none",
    final_text: "",
  };
}

/** Deletes every app the eval account owns (leftovers of an interrupted run). Returns how many, and failures. */
async function sweep(api: EasierApi, userId: string): Promise<{ deleted: number; failed: string[] }> {
  let deleted = 0;
  const failed: string[] = [];
  for (const app of await api.ownedApps(userId)) {
    try {
      await api.deleteApp(app.id);
      deleted++;
    } catch (err) {
      failed.push(`${app.slug}: ${(err as Error).message}`);
    }
  }
  return { deleted, failed };
}

export async function runEval(options: EvalOptions, deps: EvalDeps): Promise<EvalRun> {
  // The harness deletes this account's apps: make sure it's the eval account, never a person's.
  const me = await deps.api.me();
  if (me.email !== options.expectEmail) {
    throw new Error(`the token belongs to ${me.email}, not ${options.expectEmail}: refusing to run (it deletes apps)`);
  }
  mkdirSync(options.outDir, { recursive: true });

  const before = options.keepApps ? { deleted: 0, failed: [] } : await sweep(deps.api, me.id);
  if (before.deleted > 0) options.log(`deleted ${before.deleted} leftover app(s) of an earlier run`);

  const results: PromptResult[] = new Array(options.prompts.length);
  let next = 0;
  let spent = 0;
  const worker = async () => {
    while (next < options.prompts.length) {
      const index = next++;
      const prompt = options.prompts[index]!;
      if (spent >= options.totalBudgetUsd) {
        results[index] = emptyResult(
          prompt,
          "total_budget_reached",
          `$${spent.toFixed(2)} spent of $${options.totalBudgetUsd.toFixed(2)}`,
          true,
        );
        options.log(`- ${prompt.id}: skipped (total budget reached)`);
        continue;
      }
      options.log(`… ${prompt.id}`);
      let result: PromptResult;
      try {
        result = await runPrompt(prompt, options, deps);
      } catch (err) {
        result = emptyResult(prompt, "harness_error", err instanceof Error ? err.message : String(err), false);
      }
      // A run that reported no cost (timeout, crash) counts as its whole budget.
      spent += result.cost_usd ?? (result.agent_status ? options.maxBudgetUsd : 0);
      results[index] = result;
      const ttu = result.time_to_url_s === null ? "" : ` in ${result.time_to_url_s}s`;
      options.log(
        result.ok
          ? `✓ ${prompt.id}: live${ttu}`
          : `✗ ${prompt.id}: ${result.failure!.reason} — ${result.failure!.detail}`,
      );
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency) }, worker));

  const after = options.keepApps ? { deleted: 0, failed: [] } : await sweep(deps.api, me.id);
  return {
    results,
    costUsd: Math.round(spent * 100) / 100,
    cleanup: { leftovers_deleted: before.deleted + after.deleted, failed: [...before.failed, ...after.failed] },
  };
}
