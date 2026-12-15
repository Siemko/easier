// The coding agent under test, behind one interface: Claude Code headless (`claude -p`) for real runs, a scripted fake
// (fake.ts) for the dry run and the tests.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { EvalPrompt } from "./prompts.ts";
import { redact } from "./redact.ts";

/** How the agent starts the Easier MCP server (stdio). */
export interface McpServerConfig {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface ToolCall {
  readonly id: string;
  /** As the agent names it: Easier's tools are `mcp__easier__<tool>`, built-ins `Bash`, `Write`, … */
  readonly name: string;
  readonly input: unknown;
  /** Milliseconds since the agent started. */
  readonly atMs: number;
  result?: string;
  isError?: boolean;
  resultAtMs?: number;
}

export type AgentStatus = "success" | "error" | "max_turns" | "budget" | "timeout" | "crashed";

export interface AgentRunInput {
  readonly prompt: EvalPrompt;
  readonly workDir: string;
  /** A directory of the run's own (HOME and TMPDIR for the agent); not the working directory. */
  readonly scratchDir: string;
  readonly mcp: McpServerConfig;
  readonly model: string;
  readonly maxTurns: number;
  readonly maxBudgetUsd: number;
  readonly timeoutMs: number;
  /** Called as soon as a tool call's result arrives (the harness starts probing an app the moment it's deployed). */
  readonly onToolResult?: (call: ToolCall) => void;
}

export interface AgentRunOutput {
  readonly status: AgentStatus;
  /** Whether the agent saw the Easier MCP server connected (null: unknown). */
  readonly mcpConnected: boolean | null;
  readonly toolCalls: readonly ToolCall[];
  readonly finalText: string;
  /** What the run cost; null when the agent never reported it (a timeout or crash). */
  readonly costUsd: number | null;
  readonly turns: number;
  readonly durationMs: number;
  /** Why it failed (stderr tail, error subtype), '' otherwise. */
  readonly detail: string;
  /** The raw transcript (stream-json lines), for the artifact; the harness redacts it (redact.ts). */
  readonly transcript: string;
}

export interface AgentRunner {
  /** What runs, for the results file (e.g. `claude-code 2.1.332`). */
  describe(): Promise<string>;
  run(input: AgentRunInput): Promise<AgentRunOutput>;
}

/** `mcp__easier__deploy_app` → `deploy_app`; null for any other tool. */
export function easierToolName(name: string): string | null {
  const m = /^mcp__easier__(.+)$/.exec(name);
  return m ? m[1]! : null;
}

// Claude Code runs non-interactively here: nobody answers a question, so it must not stop to ask one. This says
// nothing about how or where to deploy.
export const HEADLESS_NOTE =
  "You are running non-interactively: nobody will answer questions or approve anything during this session. Make " +
  "reasonable choices yourself and carry the task through to the end. If something needs a person's confirmation " +
  "afterwards, finish everything else and say what they need to do.";

/** Incrementally parses Claude Code's `--output-format stream-json` events. */
export class StreamJsonParser {
  readonly toolCalls: ToolCall[] = [];
  private readonly byId = new Map<string, ToolCall>();
  mcpConnected: boolean | null = null;
  finalText = "";
  status: AgentStatus | null = null;
  costUsd: number | null = null;
  turns = 0;
  detail = "";

  constructor(
    private readonly now: () => number,
    private readonly onToolResult?: (call: ToolCall) => void,
  ) {}

  push(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    switch (event["type"]) {
      case "system":
        if (event["subtype"] === "init" && Array.isArray(event["mcp_servers"])) {
          const easier = (event["mcp_servers"] as Array<{ name?: string; status?: string }>).find(
            (s) => s.name === "easier",
          );
          this.mcpConnected = easier ? easier.status === "connected" : false;
        }
        break;
      case "assistant": {
        const message = event["message"] as { content?: unknown } | undefined;
        if (!Array.isArray(message?.content)) break;
        this.turns++;
        for (const block of message.content as Array<Record<string, unknown>>) {
          if (block["type"] === "tool_use" && typeof block["id"] === "string") {
            const call: ToolCall = { id: block["id"], name: String(block["name"] ?? ""), input: block["input"], atMs: this.now() };
            this.toolCalls.push(call);
            this.byId.set(call.id, call);
          } else if (block["type"] === "text" && typeof block["text"] === "string" && block["text"].trim()) {
            this.finalText = block["text"];
          }
        }
        break;
      }
      case "user": {
        const message = event["message"] as { content?: unknown } | undefined;
        if (!Array.isArray(message?.content)) break;
        for (const block of message.content as Array<Record<string, unknown>>) {
          if (block["type"] !== "tool_result") continue;
          const call = this.byId.get(String(block["tool_use_id"] ?? ""));
          if (!call) continue;
          call.result = toolResultText(block["content"]);
          call.isError = block["is_error"] === true;
          call.resultAtMs = this.now();
          this.onToolResult?.(call);
        }
        break;
      }
      case "result": {
        const subtype = String(event["subtype"] ?? "");
        if (typeof event["total_cost_usd"] === "number") this.costUsd = event["total_cost_usd"];
        if (typeof event["num_turns"] === "number") this.turns = event["num_turns"];
        if (typeof event["result"] === "string" && event["result"].trim()) this.finalText = event["result"];
        if (subtype === "success") this.status = event["is_error"] === true ? "error" : "success";
        else if (subtype === "error_max_turns") this.status = "max_turns";
        else if (subtype === "error_max_budget_usd") this.status = "budget";
        else this.status = "error";
        if (this.status !== "success") this.detail = subtype || "error";
        break;
      }
    }
  }
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : ""))
      .join("\n");
  }
  return "";
}

export interface ClaudeRunnerOptions {
  /** The `claude` executable. */
  readonly bin: string;
  readonly apiKey: string;
  /**
   * `--bare`: no hooks, plugins, auto-memory or CLAUDE.md discovery, and auth strictly from ANTHROPIC_API_KEY, so a
   * developer's own setup can't leak into a run. On by default. It also means a user's agent, with its own hooks,
   * plugins and CLAUDE.md, may behave differently from the one measured here.
   */
  readonly bare: boolean;
  /** Shared package caches (npm, pip), so every prompt doesn't download the world again. */
  readonly cacheDir: string;
}

/** The `claude -p` arguments for one prompt (exported for the tests). */
export function claudeArgs(input: AgentRunInput, mcpConfigPath: string, bare: boolean): string[] {
  return [
    ...(bare ? ["--bare"] : []),
    "-p",
    input.prompt.prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    input.model,
    "--max-turns",
    String(input.maxTurns),
    "--max-budget-usd",
    String(input.maxBudgetUsd),
    "--mcp-config",
    mcpConfigPath,
    // Only the Easier server, whatever the machine has configured.
    "--strict-mcp-config",
    // Nobody answers permission prompts in a headless run; it works in a throwaway directory on a CI runner.
    "--dangerously-skip-permissions",
    "--no-session-persistence",
    "--append-system-prompt",
    HEADLESS_NOTE,
  ];
}

/**
 * The agent's environment: just enough to run builds. The Easier token is not in it (only the MCP server's config and
 * environment have it), so a stray `env` doesn't print it. That is not a boundary: the agent runs Bash as the same
 * user, so it can read the MCP config file or /proc/<pid>/environ of the MCP server. Everything written out is
 * redacted (redact.ts); a token that leaks anyway is rotated (docs/operations/agent-eval.md).
 */
export function claudeEnv(
  input: Pick<AgentRunInput, "scratchDir">,
  options: Pick<ClaudeRunnerOptions, "apiKey" | "cacheDir">,
  parent: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: parent["PATH"] ?? "/usr/bin:/bin",
    HOME: `${input.scratchDir}/home`,
    TMPDIR: `${input.scratchDir}/tmp`,
    LANG: parent["LANG"] ?? "C.UTF-8",
    ANTHROPIC_API_KEY: options.apiKey,
    CI: "1",
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    npm_config_cache: `${options.cacheDir}/npm`,
    PIP_CACHE_DIR: `${options.cacheDir}/pip`,
    UV_CACHE_DIR: `${options.cacheDir}/uv`,
  };
  for (const key of ["SHELL", "USER", "LOGNAME"]) {
    const value = parent[key];
    if (value) env[key] = value;
  }
  return env;
}

/**
 * The last ~4000 characters of stderr, without the partial word the cut lands in: half a token without its `eas_`
 * prefix would slip past the patterns (redact.ts). Everything up to the first character no token has goes.
 */
export function stderrTail(text: string, max = 4000): string {
  if (text.length <= max) return text;
  const tail = text.slice(-max);
  const sep = tail.search(/[^\w-]/);
  return sep >= 0 ? tail.slice(sep + 1) : "";
}

export class ClaudeCodeRunner implements AgentRunner {
  constructor(private readonly options: ClaudeRunnerOptions) {}

  async describe(): Promise<string> {
    const out = await new Promise<string>((resolve) => {
      const child = spawn(this.options.bin, ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
      let text = "";
      child.stdout.on("data", (d: Buffer) => (text += d.toString()));
      child.on("close", () => resolve(text.trim()));
      child.on("error", () => resolve(""));
    });
    return out ? `claude-code ${out.split(/\s+/)[0]}` : "claude-code (unknown version)";
  }

  async run(input: AgentRunInput): Promise<AgentRunOutput> {
    mkdirSync(`${input.scratchDir}/home`, { recursive: true });
    mkdirSync(`${input.scratchDir}/tmp`, { recursive: true });
    // Outside the agent's HOME, TMPDIR and working directory, so it doesn't stumble on the token while looking
    // around (it could still go and read it: see claudeEnv). Deleted when the run ends.
    const mcpDir = mkdtempSync(join(tmpdir(), "easier-eval-mcp-"));
    const mcpConfigPath = join(mcpDir, "mcp.json");
    writeFileSync(
      mcpConfigPath,
      JSON.stringify({ mcpServers: { easier: { type: "stdio", ...input.mcp } } }, null, 2),
      { mode: 0o600 },
    );
    try {
      return await this.spawnAgent(input, mcpConfigPath);
    } finally {
      rmSync(mcpDir, { recursive: true, force: true });
    }
  }

  private async spawnAgent(input: AgentRunInput, mcpConfigPath: string): Promise<AgentRunOutput> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const parser = new StreamJsonParser(elapsed, input.onToolResult);
    const child = spawn(this.options.bin, claudeArgs(input, mcpConfigPath, this.options.bare), {
      cwd: input.workDir,
      env: claudeEnv(input, this.options),
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group: a timeout kills the agent and everything it started (dev servers, builds).
      detached: true,
    });
    const transcript: string[] = [];
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr = stderrTail(stderr + d.toString());
    });
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      transcript.push(line);
      parser.push(line);
    });

    let timedOut = false;
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 5_000).unref();
    }, input.timeoutMs);

    const exitCode = await new Promise<number | null>((resolve) => {
      child.on("error", (err) => {
        stderr += `\n${err.message}`;
        resolve(null);
      });
      child.on("close", (code) => resolve(code));
    });
    clearTimeout(timer);
    // Whatever the agent left running (a dev server it started) goes with it.
    killGroup("SIGKILL");
    lines.close();

    let status: AgentStatus;
    let detail = parser.detail;
    if (timedOut) {
      status = "timeout";
      detail = `no result after ${Math.round(input.timeoutMs / 1000)}s`;
    } else if (parser.status) {
      status = parser.status;
    } else {
      status = "crashed";
      // Redacted here, before the tail is cut out of it (the harness redacts the detail once more).
      const secrets = [
        this.options.apiKey,
        ...Object.entries(input.mcp.env).filter(([k]) => /TOKEN|KEY|SECRET/i.test(k)).map(([, v]) => v),
      ];
      detail = `exit ${exitCode ?? "?"}: ${redact(stderr, secrets).trim().split("\n").slice(-5).join(" | ")}`;
    }
    return {
      status,
      mcpConnected: parser.mcpConnected,
      toolCalls: parser.toolCalls,
      finalText: parser.finalText,
      costUsd: parser.costUsd,
      turns: parser.turns,
      durationMs: elapsed(),
      detail,
      transcript: transcript.join("\n"),
    };
  }
}
