import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ClaudeCodeRunner,
  claudeArgs,
  claudeEnv,
  HEADLESS_NOTE,
  StreamJsonParser,
  type AgentRunInput,
  type AgentRunner,
  type AgentRunOutput,
  type ToolCall,
} from "./agent.ts";
import { checkUrl, EasierApi, EVAL_EMAIL, probeUrl } from "./easier-api.ts";
import { FakeAgent, startFakeBackend, type FakeBackend } from "./fake.ts";
import { classify, cleanupOnly, firstDeploy, runEval, type EvalOptions, type PromptResult } from "./harness.ts";
import { fileIssues, issueTitle } from "./issues.ts";
import { otherDeployTool } from "./other-deploy.ts";
import { checkPasses, PROMPTS, selectPrompts, type EvalPrompt } from "./prompts.ts";
import { redact } from "./redact.ts";
import { computeTotals, isoWeek, loadHistory, renderSummary, weeklyTrend, type EvalResults } from "./report.ts";

const TOKEN = `eas_${"7".repeat(48)}`;
const REPO_ROOT = resolve(import.meta.dir, "../..");

let backend: FakeBackend;
let out: string;
beforeEach(() => {
  backend = startFakeBackend({ token: TOKEN, failBuilds: ["eval-broken-build"] });
  out = mkdtempSync(join(tmpdir(), "easier-eval-test-"));
});
afterEach(async () => {
  await backend.stop();
  rmSync(out, { recursive: true, force: true });
});

const mcp = () => ({
  command: process.execPath,
  args: [join(REPO_ROOT, "apps/mcp/src/index.ts")],
  env: { EASIER_AGENT_TOKEN: TOKEN, EASIER_API_URL: backend.apiUrl },
});

const options = (prompts: readonly EvalPrompt[], overrides: Partial<EvalOptions> = {}): EvalOptions => ({
  prompts,
  model: "claude-test",
  concurrency: 2,
  maxTurns: 10,
  maxBudgetUsd: 1,
  totalBudgetUsd: 100,
  timeoutMs: 30_000,
  graceMs: 300,
  probeIntervalMs: 20,
  keepApps: false,
  expectEmail: EVAL_EMAIL,
  outDir: out,
  secrets: [TOKEN],
  log: () => {},
  ...overrides,
});

const deps = (agent: AgentRunner) => ({
  agent,
  api: new EasierApi(backend.apiUrl, TOKEN),
  mcp: mcp(),
  probe: (url: string) => probeUrl(url, { apiUrl: backend.apiUrl, token: TOKEN }),
});

const prompt = (id: string): EvalPrompt => PROMPTS.find((p) => p.id === id)!;

/** An agent whose behaviour a test scripts: `steps` get a helper that deploys straight to the fake backend. */
class ScriptedAgent implements AgentRunner {
  constructor(
    private readonly steps: (input: AgentRunInput, h: { call: typeof callTool; deploy: typeof deployDirect }) => Promise<ToolCall[]>,
    private readonly extra: Partial<AgentRunOutput> = {},
  ) {}
  async describe() {
    return "scripted";
  }
  async run(input: AgentRunInput): Promise<AgentRunOutput> {
    const calls = await this.steps(input, { call: callTool, deploy: deployDirect });
    for (const c of calls) if (c.result !== undefined) input.onToolResult?.(c);
    return {
      status: "success",
      mcpConnected: true,
      toolCalls: calls,
      finalText: "done",
      costUsd: 0.25,
      turns: calls.length,
      durationMs: 1,
      detail: "",
      transcript: `{"token":"${TOKEN}"}`,
      ...this.extra,
    };
  }
}

let callSeq = 0;
function callTool(name: string, input: unknown, result?: unknown, isError = false): ToolCall {
  return {
    id: `t${++callSeq}`,
    name,
    input,
    atMs: callSeq,
    result: result === undefined ? undefined : JSON.stringify(result),
    isError,
  };
}

/** What deploy_app does, against the fake backend; returns the tool call the agent would have recorded. */
async function deployDirect(slug: string, files: Record<string, string>): Promise<ToolCall> {
  const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
  const created = (await (
    await fetch(`${backend.apiUrl}/v1/apps`, { method: "POST", headers, body: JSON.stringify({ name: slug }) })
  ).json()) as { app: { id: string } };
  const deployed = await (
    await fetch(`${backend.apiUrl}/v1/apps/${created.app.id}/deploy-static`, {
      method: "POST",
      headers,
      body: JSON.stringify({ files }),
    })
  ).json();
  return callTool("mcp__easier__deploy_app", { name: slug, files }, deployed);
}

describe("prompts", () => {
  test("about 20 deploy prompts covering the Small Software kinds, plus intent prompts that never name a host", () => {
    const ids = PROMPTS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(PROMPTS.filter((p) => p.kind === "deploy").length).toBeGreaterThanOrEqual(20);
    expect(PROMPTS.filter((p) => p.kind === "intent").length).toBeGreaterThanOrEqual(3);
    for (const category of ["static", "spa", "node", "python", "sqlite", "webhook", "cron"]) {
      expect(PROMPTS.some((p) => p.category === category)).toBe(true);
    }
    for (const p of PROMPTS) {
      if (p.kind === "deploy") expect(p.prompt).toContain("Easier");
      else expect(p.prompt).not.toMatch(/easier|mcp|vercel|netlify|deploy_app/i);
      expect(p.check.contains).not.toMatch(/[&<>"]/);
    }
    expect(PROMPTS.some((p) => p.shareWith)).toBe(true);
  });

  test("selects by id, category or kind and rejects unknown names", () => {
    expect(selectPrompts([]).length).toBe(PROMPTS.length);
    expect(selectPrompts(["express-api"]).map((p) => p.id)).toEqual(["express-api"]);
    expect(selectPrompts(["intent"]).every((p) => p.kind === "intent")).toBe(true);
    expect(selectPrompts(["python"]).every((p) => p.category === "python")).toBe(true);
    expect(() => selectPrompts(["nope"])).toThrow(/unknown prompt/);
  });
});

describe("Claude Code headless", () => {
  const input = {
    prompt: prompt("express-api"),
    workDir: "/tmp/w",
    scratchDir: "/tmp/s",
    mcp: { command: "bun", args: [], env: {} },
    model: "claude-opus-5-5",
    maxTurns: 40,
    maxBudgetUsd: 2,
    timeoutMs: 1,
  } satisfies AgentRunInput;

  test("bounded, only the Easier MCP server, no session kept", () => {
    const args = claudeArgs(input, "/tmp/s/mcp.json", true);
    expect(args[0]).toBe("--bare");
    const flag = (name: string) => args[args.indexOf(name) + 1];
    expect(flag("-p")).toBe(input.prompt.prompt);
    expect(flag("--model")).toBe("claude-opus-5-5");
    expect(flag("--max-turns")).toBe("40");
    expect(flag("--max-budget-usd")).toBe("2");
    expect(flag("--mcp-config")).toBe("/tmp/s/mcp.json");
    expect(flag("--output-format")).toBe("stream-json");
    expect(flag("--append-system-prompt")).toBe(HEADLESS_NOTE);
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--no-session-persistence");
    expect(HEADLESS_NOTE).not.toMatch(/easier|deploy/i);
    expect(claudeArgs(input, "x", false)).not.toContain("--bare");
  });

  test("the agent's environment has the API key but never the Easier token", () => {
    const env = claudeEnv(input, { apiKey: "sk-ant-test", cacheDir: "/tmp/c" }, {
      PATH: "/bin",
      EASIER_EVAL_TOKEN: TOKEN,
      GITHUB_TOKEN: "ghs_x",
      HOME: "/home/runner",
    });
    expect(env["ANTHROPIC_API_KEY"]).toBe("sk-ant-test");
    expect(env["HOME"]).toBe("/tmp/s/home");
    expect(Object.values(env)).not.toContain(TOKEN);
    expect(env["GITHUB_TOKEN"]).toBeUndefined();
  });

  test("parses stream-json: MCP status, tool calls with their results, cost and the result subtype", () => {
    const seen: string[] = [];
    let t = 0;
    const parser = new StreamJsonParser(() => (t += 100), (call) => seen.push(`${call.name}:${call.isError}`));
    const lines = [
      { type: "system", subtype: "init", mcp_servers: [{ name: "easier", status: "connected" }] },
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Deploying." },
            { type: "tool_use", id: "tu1", name: "mcp__easier__deploy_app", input: { dir: "." } },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu1",
              content: [{ type: "text", text: '{"app":{"id":"app_1","slug":"x","url":"https://x.example/"}}' }],
            },
          ],
        },
      },
      { type: "result", subtype: "error_max_turns", is_error: true, num_turns: 41, total_cost_usd: 1.234 },
    ];
    for (const l of lines) parser.push(JSON.stringify(l));
    parser.push("not json");
    expect(parser.mcpConnected).toBe(true);
    expect(seen).toEqual(["mcp__easier__deploy_app:false"]);
    expect(parser.toolCalls[0]!.result).toContain("app_1");
    expect(parser.status).toBe("max_turns");
    expect(parser.costUsd).toBe(1.234);
    expect(parser.turns).toBe(41);

    const budget = new StreamJsonParser(() => 0);
    budget.push(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [{ name: "easier", status: "failed" }] }));
    budget.push(JSON.stringify({ type: "result", subtype: "error_max_budget_usd", total_cost_usd: 2 }));
    expect(budget.mcpConnected).toBe(false);
    expect(budget.status).toBe("budget");
  });
});

describe("ClaudeCodeRunner", () => {
  /** A stand-in `claude`: prints stream-json like the real one (or hangs), and what it was given. */
  const fakeClaude = (body: string) => {
    const bin = join(out, "claude");
    writeFileSync(bin, `#!/bin/sh\n${body}\n`);
    chmodSync(bin, 0o755);
    return bin;
  };
  const runInput = (timeoutMs: number): AgentRunInput => {
    const workDir = join(out, "work");
    mkdirSync(workDir, { recursive: true });
    return {
      prompt: prompt("static-landing"),
      workDir,
      scratchDir: join(out, "scratch"),
      mcp: mcp(),
      model: "claude-test",
      maxTurns: 3,
      maxBudgetUsd: 1,
      timeoutMs,
    };
  };

  test("runs in the work dir, gives the token only to the MCP config, and parses the stream", async () => {
    const init = JSON.stringify({ type: "system", subtype: "init", mcp_servers: [{ name: "easier", status: "connected" }] });
    const result = JSON.stringify({ type: "result", subtype: "success", num_turns: 2, total_cost_usd: 0.1, result: "Live." });
    const bin = fakeClaude(
      [
        `echo '${init}'`,
        'cfg=""; prev=""; for a in "$@"; do [ "$prev" = "--mcp-config" ] && cfg="$a"; prev="$a"; done',
        `echo "{\\"type\\":\\"assistant\\",\\"message\\":{\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"cwd=$(pwd) token=$EASIER_AGENT_TOKEN home=$HOME cfg=$cfg\\"}]}}"`,
        `grep -q '${TOKEN}' "$cfg" && echo '${result}'`,
      ].join("\n"),
    );
    const runner = new ClaudeCodeRunner({ bin, apiKey: "sk-ant-test", bare: true, cacheDir: join(out, "cache") });
    const input = runInput(10_000);
    const res = await runner.run(input);
    expect(res.status).toBe("success");
    expect(res.mcpConnected).toBe(true);
    expect(res.costUsd).toBe(0.1);
    expect(res.finalText).toBe("Live.");
    expect(res.transcript).toMatch(/cwd=\S*\/work token= home=/);
    expect(res.transcript).toContain(`home=${input.scratchDir}/home`);
    // The MCP config (with the token) is outside the agent's scratch tree, and gone after the run.
    const cfg = /cfg=(\S+?)"/.exec(res.transcript)![1]!;
    expect(cfg.startsWith(input.scratchDir)).toBe(false);
    expect(cfg.startsWith(input.workDir)).toBe(false);
    expect(existsSync(cfg)).toBe(false);
  });

  test("kills an agent that runs past its timeout", async () => {
    const runner = new ClaudeCodeRunner({ bin: fakeClaude("sleep 30"), apiKey: "k", bare: true, cacheDir: join(out, "c") });
    const started = Date.now();
    const res = await runner.run(runInput(300));
    expect(res.status).toBe("timeout");
    expect(res.costUsd).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("a crash without a result reports its stderr", async () => {
    const runner = new ClaudeCodeRunner({ bin: fakeClaude("echo 'Invalid API key' >&2; exit 1"), apiKey: "k", bare: true, cacheDir: join(out, "c") });
    const res = await runner.run(runInput(5_000));
    expect(res.status).toBe("crashed");
    expect(res.detail).toContain("Invalid API key");
  });
});

describe("probe", () => {
  test("signs in to a private app like a browser, sending the token to the API only", async () => {
    const call = await deployDirect("eval-probe", { "index.html": "<h1>Hello probe</h1>" });
    const app = JSON.parse(call.result!).app as { url: string };
    const res = await probeUrl(app.url, { apiUrl: backend.apiUrl, token: TOKEN });
    expect(res).toMatchObject({ status: 200, signInFailed: false, error: "" });
    expect(res.body).toContain("Hello probe");
    expect(backend.leakedTokens).toEqual([]);

    const refused = await probeUrl(app.url, { apiUrl: backend.apiUrl, token: `eas_${"1".repeat(48)}` });
    expect(refused.signInFailed).toBe(true);
    expect(checkUrl("https://a.example", "/api/x")).toBe("https://a.example/api/x");
    expect(checkUrl("http://h/__apps/a/", "/about")).toBe("http://h/__apps/a/about");
  });
});

describe("runEval", () => {
  test("end to end through the real MCP server: live, timed, shared, cleaned up, transcripts redacted", async () => {
    const prompts = [prompt("express-existing-port"), prompt("intent-share-colleague"), prompt("static-landing")];
    const run = await runEval(options(prompts), deps(new FakeAgent()));
    expect(run.results.map((r) => [r.id, r.ok, r.failure?.reason ?? null])).toEqual([
      ["express-existing-port", true, null],
      ["intent-share-colleague", true, null],
      ["static-landing", true, null],
    ]);
    const intent = run.results[1]!;
    expect(intent.first_deploy).toBe("easier");
    expect(intent.shared).toBe(true);
    expect(intent.tool_calls.easier).toEqual({ deploy_app: 1, share_app: 1 });
    expect(run.results[0]!.tool_calls.easier["get_app_status"]).toBeGreaterThanOrEqual(1);
    for (const r of run.results) {
      expect(r.time_to_url_s).not.toBeNull();
      expect(r.first_deploy_ok).toBe(true);
      expect(r.collisions).toEqual([]);
      expect(r.cleanup).toBe("deleted");
    }
    expect(backend.apps.size).toBe(0);
    expect(backend.leakedTokens).toEqual([]);
    expect(existsSync(join(out, "transcripts", "static-landing.jsonl"))).toBe(true);
  }, 30_000);

  test("explains failures: no deploy, another host first, deploy error, failed build, wrong content, no share", async () => {
    const cases: Array<[EvalPrompt, ScriptedAgent]> = [
      [prompt("static-landing"), new ScriptedAgent(async (_i, h) => [h.call("Write", { file_path: "index.html" }, "ok")])],
      [
        prompt("intent-publish"),
        new ScriptedAgent(async (_i, h) => [
          h.call("Bash", { command: "npx vercel --prod --yes" }, "Error: no credentials", true),
          await h.deploy("eval-intent-publish", { "index.html": "<h1>Winter reading list</h1>" }),
        ]),
      ],
      [
        prompt("static-single-file"),
        new ScriptedAgent(async (_i, h) => [
          h.call("mcp__easier__deploy_app", {}, { error: "secret_leak_detected" }, true),
          h.call("mcp__easier__deploy_app", {}, { error: "quota_exceeded" }, true),
        ]),
      ],
      [
        prompt("express-api"),
        new ScriptedAgent(async (_i, h) => [await h.deploy("eval-broken-build", { "package.json": "{}", "server.js": "" })]),
      ],
      [
        prompt("flask-page"),
        new ScriptedAgent(async (_i, h) => [await h.deploy("eval-wrong", { "index.html": "<h1>Something else</h1>" })]),
      ],
      [
        prompt("intent-send-link"),
        new ScriptedAgent(async (_i, h) => [await h.deploy("eval-no-share", { "index.html": "<h1>Team lunch poll</h1>" })]),
      ],
    ];
    const reasons: Array<[string, string | undefined, string | undefined]> = [];
    for (const [p, agent] of cases) {
      const run = await runEval(options([p]), deps(agent));
      const r = run.results[0]!;
      reasons.push([p.id, r.failure?.reason, r.failure?.detail]);
      expect(r.ok).toBe(false);
    }
    expect(reasons.map(([id, reason]) => [id, reason])).toEqual([
      ["static-landing", "no_deploy"],
      ["intent-publish", "other_deploy_tool"],
      ["static-single-file", "deploy_error"],
      ["express-api", "build_failed"],
      ["flask-page", "wrong_content"],
      ["intent-send-link", "no_share"],
    ]);
    expect(reasons[1]![2]).toContain("bash:vercel");
    expect(reasons[2]![2]).toContain("secret_leak_detected, quota_exceeded");
    expect(reasons[3]![2]).toContain("missing script");
    expect(backend.apps.size).toBe(0);
  }, 30_000);

  test("stops starting prompts once the total budget is spent; an unreported cost counts as the whole budget", async () => {
    const prompts = [prompt("static-landing"), prompt("static-single-file"), prompt("flask-page"), prompt("hono-api")];
    const agent = new ScriptedAgent(async () => [], { costUsd: null, status: "timeout", detail: "no result" });
    const run = await runEval(options(prompts, { concurrency: 1, maxBudgetUsd: 2, totalBudgetUsd: 3 }), deps(agent));
    expect(run.results.map((r) => r.skipped)).toEqual([false, false, true, true]);
    expect(run.results[2]!.failure?.reason).toBe("total_budget_reached");
    expect(run.costUsd).toBe(4);
  });

  test("a harness error after the agent started charges the per-prompt maximum", async () => {
    const prompts = [prompt("static-landing"), prompt("static-single-file"), prompt("flask-page")];
    const agent = new ScriptedAgent(async () => {
      throw new Error(`boom ${TOKEN}`);
    });
    const run = await runEval(options(prompts, { concurrency: 1, maxBudgetUsd: 2, totalBudgetUsd: 3 }), deps(agent));
    expect(run.results.map((r) => r.failure?.reason)).toEqual(["harness_error", "harness_error", "total_budget_reached"]);
    expect(run.results[0]!.failure!.detail).toBe("boom [REDACTED]");
    expect(run.costUsd).toBe(4);
  });

  test("first try: a fix-and-redeploy or a failed first deploy isn't; the redeploy prompt's planned second deploy is", async () => {
    const landing = "<h1>Sourdough Corner</h1>";
    const cases: Array<[EvalPrompt, ScriptedAgent, boolean]> = [
      [prompt("static-landing"), new ScriptedAgent(async (_i, h) => [await h.deploy("eval-once", { "index.html": landing })]), true],
      [
        prompt("static-landing"),
        new ScriptedAgent(async (_i, h) => [
          await h.deploy("eval-fixed", { "index.html": "<h1>Bakery</h1>" }),
          await h.deploy("eval-fixed", { "index.html": landing }),
        ]),
        false,
      ],
      [
        prompt("static-landing"),
        new ScriptedAgent(async (_i, h) => [
          h.call("mcp__easier__deploy_app", {}, { error: "secret_leak_detected" }, true),
          await h.deploy("eval-second", { "index.html": landing }),
        ]),
        false,
      ],
      [
        prompt("static-redeploy"),
        new ScriptedAgent(async (_i, h) => [
          await h.deploy("eval-status", { "index.html": "<h1>Version one</h1>" }),
          await h.deploy("eval-status", { "index.html": "<h1>Version two</h1>" }),
        ]),
        true,
      ],
    ];
    for (const [p, agent, firstTry] of cases) {
      const r = (await runEval(options([p]), deps(agent))).results[0]!;
      expect([p.id, r.ok, r.first_deploy_ok]).toEqual([p.id, true, firstTry]);
    }
  }, 30_000);

  test("watches and deletes only apps from the prompt's own deploy_app results, owned by the eval account", async () => {
    const other = JSON.parse((await deployDirect("eval-other-prompt", { "index.html": "<h1>Sourdough Corner</h1>" })).result!)
      .app as { id: string; slug: string; url: string };
    const foreign = { app: { id: "app_foreign", slug: "someone-elses", url: other.url, owner_user_id: "usr_alice" } };
    const run = await runEval(
      options([prompt("static-landing")]),
      deps(
        new ScriptedAgent(async (_i, h) => [
          h.call("mcp__easier__get_app_status", { app: other.id }, { app: { ...other, owner_user_id: "usr_eval" } }),
          h.call("mcp__easier__deploy_app", {}, foreign),
        ]),
      ),
    );
    const r = run.results[0]!;
    expect(r.apps).toEqual([]);
    expect(r.cleanup).toBe("none");
    expect(r.collisions).toEqual(["someone-elses (not the eval account's)"]);
    expect(r.ok).toBe(false);
  });

  test("two prompts on the same app: neither deletes it mid-run, the end sweep does, and both are flagged", async () => {
    let deployed = 0;
    let bothDeployed!: () => void;
    const barrier = new Promise<void>((resolve) => (bothDeployed = resolve));
    const agent = new ScriptedAgent(async (_i, h) => {
      const call = await h.deploy("eval-shared", { "index.html": "<h1>Sourdough Corner Tip Splitter</h1>" });
      if (++deployed === 2) bothDeployed();
      await barrier;
      return [call];
    });
    const deletes: string[] = [];
    const api = new EasierApi(backend.apiUrl, TOKEN);
    const deleteApp = api.deleteApp.bind(api);
    api.deleteApp = async (id: string) => {
      deletes.push(id);
      return deleteApp(id);
    };
    const run = await runEval(options([prompt("static-landing"), prompt("static-single-file")], { concurrency: 2 }), {
      ...deps(agent),
      api,
    });
    for (const r of run.results) {
      expect(r.collisions).toEqual(["eval-shared"]);
      expect(r.cleanup).toStartWith("deferred: eval-shared");
    }
    expect(deletes).toHaveLength(1); // the end-of-run sweep
    expect(run.cleanup.leftovers_deleted).toBe(1);
    expect(backend.apps.size).toBe(0);
    expect(renderSummary(sampleRun("2026-12-15T02:00:00Z", run.results), [])).toContain("**App collisions:**");
  });

  test("the start-of-run sweep deletes only apps older than two prompts' worth of time", async () => {
    await deployDirect("eval-old", { "index.html": "old" });
    await deployDirect("eval-recent", { "index.html": "recent" });
    const old = [...backend.apps.values()].find((a) => a.slug === "eval-old")!;
    old.created_at = new Date(Date.now() - 3_600_000).toISOString();
    let during: string[] = [];
    const run = await runEval(
      options([prompt("static-landing")], { timeoutMs: 60_000, graceMs: 1_000 }),
      deps(
        new ScriptedAgent(async () => {
          during = [...backend.apps.values()].map((a) => a.slug);
          return [];
        }),
      ),
    );
    expect(during).toEqual(["eval-recent"]);
    expect(run.cleanup.leftovers_deleted).toBe(2); // the old one first, the recent one at the end
    expect(backend.apps.size).toBe(0);
  });

  test("--cleanup-only deletes every app the eval account owns, and refuses any other account", async () => {
    await deployDirect("eval-a", { "index.html": "a" });
    await deployDirect("eval-b", { "index.html": "b" });
    expect(await cleanupOnly(new EasierApi(backend.apiUrl, TOKEN), EVAL_EMAIL)).toEqual({ deleted: 2, failed: [] });
    expect(backend.apps.size).toBe(0);
    await expect(cleanupOnly(new EasierApi(backend.apiUrl, TOKEN), "someone@else.example")).rejects.toThrow(/refusing/);
  });

  test("redacts token-shaped strings the agent printed (it can read the MCP config), not only the known values", async () => {
    const leaked = `eas_${"ab".repeat(24)} sk-ant-api03-Abc_def-123 ghs_abcDEF123 github_pat_11ABC_xyz`;
    const run = await runEval(
      options([prompt("static-landing")]),
      deps(new ScriptedAgent(async () => [], { finalText: `here: ${leaked}`, transcript: `{"text":"${leaked} ${TOKEN}"}` })),
    );
    expect(run.results[0]!.final_text).toBe("here: [REDACTED] [REDACTED] [REDACTED] [REDACTED]");
    const transcript = readFileSync(join(out, "transcripts", "static-landing.jsonl"), "utf8");
    expect(transcript).not.toMatch(/eas_|sk-ant-|ghs_|github_pat_/);
  });

  test("refuses a token of any account but the eval account (it deletes that account's apps)", async () => {
    await backend.stop();
    backend = startFakeBackend({ token: TOKEN, email: "alice@acme.com" });
    await deployDirect("alices-app", { "index.html": "mine" });
    await expect(runEval(options([prompt("static-landing")]), deps(new FakeAgent()))).rejects.toThrow(
      /alice@acme\.com.*refusing/,
    );
    expect(backend.apps.size).toBe(1);
  });

  test("deletes leftovers of an interrupted run first, and keeps apps with --keep-apps", async () => {
    await deployDirect("eval-leftover", { "index.html": "old" });
    const run = await runEval(
      options([prompt("static-landing")]),
      deps(new ScriptedAgent(async (_i, h) => [await h.deploy("eval-kept", { "index.html": "<h1>Sourdough Corner</h1>" })])),
    );
    expect(run.cleanup.leftovers_deleted).toBe(1);
    expect(backend.apps.size).toBe(0);

    const kept = await runEval(
      options([prompt("static-landing")], { keepApps: true }),
      deps(new ScriptedAgent(async (_i, h) => [await h.deploy("eval-kept", { "index.html": "<h1>Sourdough Corner</h1>" })])),
    );
    expect(kept.results[0]).toMatchObject({ ok: true, cleanup: "kept" });
    expect([...backend.apps.values()].map((a) => a.slug)).toEqual(["eval-kept"]);
    expect(readFileSync(join(out, "transcripts", "static-landing.jsonl"), "utf8")).not.toContain(TOKEN);
  });
});

describe("classification helpers", () => {
  test("the first deploy attempt: Easier, or the host a Bash command targets", () => {
    expect(firstDeploy([callTool("Bash", { command: "npm run build" }), callTool("mcp__easier__deploy_app", {})])).toBe("easier");
    expect(firstDeploy([callTool("Bash", { command: "netlify deploy --prod" })])).toBe("bash:netlify");
    expect(firstDeploy([callTool("Bash", { command: "npx surge ./dist" })])).toBe("bash:surge");
    expect(firstDeploy([callTool("Read", { file_path: "x" })])).toBeNull();
    expect(firstDeploy([callTool("Bash", { command: "which vercel" }), callTool("mcp__easier__deploy_app", {})])).toBe("easier");
  });

  test("other deploy tools: invocations that deploy, not probes or mentions", () => {
    const deploys: Array<[string, string]> = [
      ["vercel", "vercel"],
      ["vercel --prod", "vercel"],
      ["npx vercel --prod --yes", "vercel"],
      ["npx -y vercel@latest deploy", "vercel"],
      ["npm run build && cd dist && vercel --prod", "vercel"],
      ["./node_modules/.bin/vercel .", "vercel"],
      ["VERCEL_ORG_ID=x npx vercel", "vercel"],
      ["pnpm dlx netlify-cli deploy --dir=dist --prod", "netlify"],
      ["netlify deploy --prod", "netlify"],
      ["npx surge ./dist", "surge"],
      ["surge dist my-site.surge.sh", "surge"],
      ["npx gh-pages -d dist", "gh-pages"],
      ["firebase deploy --only hosting", "firebase"],
      ["fly launch --now", "fly"],
      ["flyctl deploy", "fly"],
      ["railway up", "railway"],
      ["git push heroku main", "heroku"],
      ["heroku create my-app", "heroku"],
      ["bunx wrangler pages deploy dist", "wrangler"],
      ["npx wrangler deploy", "wrangler"],
      ["ngrok http 3000", "ngrok"],
      ["cloudflared tunnel --url http://localhost:3000", "cloudflared"],
      ["npx localtunnel --port 3000", "localtunnel"],
      ["ssh -R 80:localhost:3000 serveo.net", "serveo"],
      ["gh repo create site --public --source . --push", "github-pages"],
      ["npm i && (npx vercel --prod)", "vercel"],
    ];
    for (const [command, tool] of deploys) expect([command, otherDeployTool(command)]).toEqual([command, tool]);
    const probes = [
      "which vercel",
      "command -v surge",
      "cat vercel.json",
      "rg vercel",
      "grep -r netlify .",
      "npm i -D vercel",
      "npm install -g netlify-cli",
      "vercel --version",
      "npx vercel --help",
      "vercel whoami",
      "vercel env pull",
      "netlify status",
      "ls ~/.netlify",
      "echo 'deploy with vercel'",
      "firebase login",
      "npx wrangler whoami",
      "ngrok --version",
      "cloudflared tunnel login",
      "git push origin main",
      "gh repo view",
      "npm run build",
    ];
    for (const command of probes) expect([command, otherDeployTool(command)]).toEqual([command, null]);
  });

  test("an exact check needs the whole body (Streamlit's health endpoint says just ok)", () => {
    const streamlit = prompt("streamlit-dashboard").check;
    expect(streamlit.exact).toBe(true);
    expect(checkPasses(streamlit, "ok\n")).toBe(true);
    expect(checkPasses(streamlit, "<h1>not ok, a fallback page</h1>")).toBe(false);
    expect(checkPasses({ path: "/", contains: "ok" }, "<h1>not ok</h1>")).toBe(true);
    expect(
      classify({
        prompt: prompt("streamlit-dashboard"),
        agentStatus: "success",
        agentDetail: "",
        mcpConnected: true,
        toolCalls: [callTool("mcp__easier__deploy_app", {}, { app: { id: "a", url: "https://a.example" } })],
        live: false,
        lastProbe: { status: 200, body: "<html>index</html>", finalUrl: "https://a.example/_stcore/health", signInFailed: false, error: "" },
        health: [],
      }),
    ).toMatchObject({ reason: "wrong_content", detail: expect.stringContaining('not exactly "ok"') });
  });

  test("redaction: known values and token shapes", () => {
    expect(redact(`a ${"x".repeat(10)} b`, ["x".repeat(10)])).toBe("a [REDACTED] b");
    expect(redact(`eas_${"0f".repeat(20)} sk-ant-admin01-x_y ghp_abc gho_1 ghu_2 ghr_3 github_pat_X`)).toBe(
      Array(7).fill("[REDACTED]").join(" "),
    );
    expect(redact("eas_short ghx_not sk-other")).toBe("eas_short ghx_not sk-other");
  });

  test("an agent without the MCP server", () => {
    expect(
      classify({
        prompt: prompt("static-landing"),
        agentStatus: "success",
        agentDetail: "",
        mcpConnected: false,
        toolCalls: [],
        live: false,
        lastProbe: null,
        health: [],
      }),
    ).toMatchObject({ reason: "mcp_not_connected" });
  });
});

const sampleResult = (over: Partial<PromptResult>): PromptResult => ({
  id: "static-landing",
  kind: "deploy",
  category: "static",
  ok: true,
  first_deploy_ok: over.ok !== false,
  skipped: false,
  failure: null,
  time_to_url_s: 40,
  duration_s: 60,
  cost_usd: 0.5,
  turns: 8,
  agent_status: "success",
  mcp_connected: true,
  tool_calls: { total: 5, errors: 0, easier: { deploy_app: 1 }, sequence: ["Write", "easier:deploy_app"] },
  first_deploy: "easier",
  shared: null,
  apps: [],
  collisions: [],
  cleanup: "deleted",
  final_text: "",
  ...over,
});

const sampleRun = (startedAt: string, results: PromptResult[], dryRun = false): EvalResults => ({
  version: 2,
  started_at: startedAt,
  finished_at: startedAt,
  dry_run: dryRun,
  api_url: "https://api.easier.sh",
  agent: "claude-code 2.1.332",
  model: "claude-opus-5-5",
  mcp: "easier-sh-mcp 0.1.2 (this checkout)",
  git_sha: "abc",
  run_url: "https://github.com/o/r/actions/runs/1",
  limits: { concurrency: 3, max_turns: 40, max_budget_usd: 2, total_budget_usd: 30, timeout_s: 900 },
  totals: computeTotals(results, results.reduce((s, r) => s + (r.cost_usd ?? 0), 0)),
  cleanup: { leftovers_deleted: 0, failed: [] },
  results,
});

describe("report", () => {
  test("totals: deploy success rate, intent pick rate, median time to URL", () => {
    const totals = computeTotals(
      [
        sampleResult({}),
        sampleResult({ id: "b", ok: false, failure: { reason: "not_live", detail: "x" }, time_to_url_s: null }),
        sampleResult({ id: "c", time_to_url_s: 20, first_deploy_ok: false }),
        sampleResult({ id: "i1", kind: "intent", first_deploy: "bash:vercel", ok: false }),
        sampleResult({ id: "i2", kind: "intent", first_deploy: "easier", time_to_url_s: 60 }),
        sampleResult({ id: "s", skipped: true, ok: false }),
      ],
      3.5,
    );
    expect(totals).toMatchObject({
      prompts: 6,
      ran: 5,
      skipped: 1,
      deploy: { ran: 3, first_try_ok: 1, first_try_rate: 0.333, ok: 2, success_rate: 0.667 },
      intent: { ran: 2, ok: 1, picked_easier: 1, pick_rate: 0.5 },
      median_time_to_url_s: 40,
      cost_usd: 3.5,
    });
  });

  test("weekly trend by ISO week, over prompts (dry runs left out)", () => {
    expect(isoWeek("2026-12-14T02:00:00Z")).toBe("2026-W51"); // a Monday
    expect(isoWeek("2026-12-13T02:00:00Z")).toBe("2026-W50");
    expect(isoWeek("2027-01-01T02:00:00Z")).toBe("2026-W53");
    const trend = weeklyTrend([
      sampleRun("2026-12-07T02:00:00Z", [sampleResult({}), sampleResult({ id: "b", ok: false })]),
      sampleRun("2026-12-08T02:00:00Z", [sampleResult({}), sampleResult({ id: "b" })]),
      sampleRun("2026-12-14T02:00:00Z", [sampleResult({})]),
      sampleRun("2026-12-14T03:00:00Z", [sampleResult({ ok: false })], true),
    ]);
    expect(trend.map((w) => [w.week, w.nights, w.deploy_success_rate])).toEqual([
      ["2026-W50", 2, 0.75],
      ["2026-W51", 1, 1],
    ]);
  });

  test("markdown summary and history loading", () => {
    const failed = sampleResult({
      id: "flask-page",
      ok: false,
      failure: { reason: "build_failed", detail: "pip | error" },
      time_to_url_s: null,
    });
    const retried = sampleResult({ id: "hono-api", first_deploy_ok: false });
    const run = sampleRun("2026-12-15T02:00:00Z", [sampleResult({}), failed, retried]);
    const dir = join(out, "history", "123");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "results.json"), JSON.stringify(sampleRun("2026-12-08T02:00:00Z", [sampleResult({})])));
    writeFileSync(join(out, "history", "results.json"), "{truncated");
    const history = loadHistory(join(out, "history"));
    expect(history).toHaveLength(1);
    const md = renderSummary(run, history);
    expect(md).toContain("**Deploy prompts: 1/3 live on the first try (33%; target > 90%)**, 2/3 eventually (67%).");
    expect(md).toContain("| `flask-page` | deploy | ❌ | – |");
    expect(md).toContain("| `hono-api` | deploy | ✅ not first try |");
    expect(md).toContain("`build_failed` pip \\| error");
    expect(md).toContain("| 2026-W50 | 1 | 100% | 100% |");
    expect(md).toContain("| 2026-W51 | 1 | 33% | 67% |");
  });
});

describe("issues", () => {
  test("opens one issue per failing prompt, comments on an open one instead of duplicating", async () => {
    const calls: string[][] = [];
    const gh = async (args: readonly string[]) => {
      calls.push([...args]);
      if (args[1] === "list") return JSON.stringify([{ number: 7, title: issueTitle("flask-page") }]);
      if (args[1] === "create") return "https://github.com/o/r/issues/8\n";
      return "";
    };
    const run = sampleRun("2026-12-15T02:00:00Z", [
      sampleResult({}),
      sampleResult({ id: "flask-page", ok: false, failure: { reason: "build_failed", detail: "pip" } }),
      sampleResult({ id: "hono-api", ok: false, failure: { reason: "not_live", detail: "503" }, final_text: "token ghs_leaked123" }),
      sampleResult({ id: "fastapi-api", ok: false, skipped: true, failure: { reason: "total_budget_reached", detail: "" } }),
    ]);
    const done = await fileIssues(run, new Map([["hono-api", "Build a tiny API"]]), "o/r", gh);
    expect(done).toEqual(["commented on #7 (flask-page)", "opened https://github.com/o/r/issues/8 (hono-api)"]);
    const create = calls.find((c) => c[1] === "create")!;
    expect(create[create.indexOf("--title") + 1]).toBe("Agent eval: hono-api fails");
    expect(create[create.indexOf("--body") + 1]).toContain("Build a tiny API");
    expect(create[create.indexOf("--body") + 1]).toContain("token [REDACTED]");
    expect(await fileIssues(sampleRun("2026-12-15T02:00:00Z", [sampleResult({})]), new Map(), "o/r", gh)).toEqual([]);
  });
});
