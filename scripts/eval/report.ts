#!/usr/bin/env bun
// The results file (one per night, kept as the workflow's artifact), its markdown summary, and the weekly trend over
// earlier nights' results files.
//
// Usage: bun scripts/eval/report.ts --results eval-out/results.json [--history <dir>]  (prints markdown)
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { PromptResult } from "./harness.ts";
import { PROMPTS } from "./prompts.ts";
import { codeSpan } from "./redact.ts";

/** 2: `first_deploy_ok` and `collisions` per prompt, first-try totals. */
export const RESULTS_VERSION = 2;

export interface Totals {
  readonly prompts: number;
  readonly ran: number;
  readonly ok: number;
  readonly failed: number;
  readonly skipped: number;
  /**
   * Deploy prompts: how many went live from their first deploy_app call (`first_try_rate`, the spec's > 90% target),
   * and how many went live at all, however many tries it took (`success_rate`).
   */
  readonly deploy: {
    readonly ran: number;
    readonly first_try_ok: number;
    readonly first_try_rate: number | null;
    readonly ok: number;
    readonly success_rate: number | null;
  };
  /** Intent prompts (#34): how often the first deploy attempt was Easier's `deploy_app`. */
  readonly intent: {
    readonly ran: number;
    readonly ok: number;
    readonly picked_easier: number;
    readonly pick_rate: number | null;
  };
  readonly median_time_to_url_s: number | null;
  readonly cost_usd: number;
}

export interface EvalResults {
  readonly version: typeof RESULTS_VERSION;
  readonly started_at: string;
  readonly finished_at: string;
  readonly dry_run: boolean;
  readonly api_url: string;
  readonly agent: string;
  readonly model: string;
  readonly mcp: string;
  readonly git_sha: string;
  readonly run_url: string;
  readonly limits: {
    readonly concurrency: number;
    readonly max_turns: number;
    readonly max_budget_usd: number;
    readonly total_budget_usd: number;
    readonly timeout_s: number;
  };
  readonly totals: Totals;
  readonly cleanup: { readonly leftovers_deleted: number; readonly failed: readonly string[] };
  readonly results: readonly PromptResult[];
}

const rate = (n: number, d: number) => (d === 0 ? null : Math.round((n / d) * 1000) / 1000);

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round(((sorted[mid - 1]! + sorted[mid]!) / 2) * 10) / 10;
}

export function computeTotals(results: readonly PromptResult[], costUsd: number): Totals {
  const ran = results.filter((r) => !r.skipped);
  const deploy = ran.filter((r) => r.kind === "deploy");
  const intent = ran.filter((r) => r.kind === "intent");
  const deployOk = deploy.filter((r) => r.ok).length;
  const deployFirstTry = deploy.filter((r) => r.first_deploy_ok).length;
  const picked = intent.filter((r) => r.first_deploy === "easier").length;
  return {
    prompts: results.length,
    ran: ran.length,
    ok: ran.filter((r) => r.ok).length,
    failed: ran.filter((r) => !r.ok).length,
    skipped: results.length - ran.length,
    deploy: {
      ran: deploy.length,
      first_try_ok: deployFirstTry,
      first_try_rate: rate(deployFirstTry, deploy.length),
      ok: deployOk,
      success_rate: rate(deployOk, deploy.length),
    },
    intent: {
      ran: intent.length,
      ok: intent.filter((r) => r.ok).length,
      picked_easier: picked,
      pick_rate: rate(picked, intent.length),
    },
    median_time_to_url_s: median(ran.flatMap((r) => (r.time_to_url_s === null ? [] : [r.time_to_url_s]))),
    cost_usd: costUsd,
  };
}

const pct = (r: number | null) => (r === null ? "–" : `${Math.round(r * 100)}%`);
const secs = (s: number | null) => (s === null ? "–" : s >= 90 ? `${Math.floor(s / 60)}m${Math.round(s % 60)}s` : `${s}s`);
const usd = (n: number | null) => (n === null ? "–" : `$${n.toFixed(2)}`);
/**
 * Agent-influenced text (failure details quoting build errors and app bodies, app slugs, cleanup errors) as an inline
 * code span it can't close, on one line, with mentions and references broken (redact.ts). For a table cell, `\` and `|`
 * become look-alikes (`∖`, `¦`) first: GFM splits cells on `|` even inside a code span, and escaping it afterwards
 * fails on a `\` already before it (`\\|` ends the cell).
 */
const code = (s: string) => codeSpan(s);
const cell = (s: string) => codeSpan(s.replace(/\\/g, "∖").replace(/\|/g, "¦"));
const KNOWN_IDS = new Set(PROMPTS.map((p) => p.id));

/** ISO 8601 week of a date, e.g. `2026-W51` (weeks start on Monday). */
export function isoWeek(iso: string): string {
  const d = new Date(iso);
  const day = (d.getUTCDay() + 6) % 7; // Monday 0
  const thursday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day + 3));
  const yearStart = Date.UTC(thursday.getUTCFullYear(), 0, 1);
  const week = Math.floor((thursday.getTime() - yearStart) / (7 * 86_400_000)) + 1;
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export interface WeekRow {
  readonly week: string;
  readonly nights: number;
  readonly deploy_first_try_rate: number | null;
  readonly deploy_success_rate: number | null;
  readonly intent_pick_rate: number | null;
  readonly median_time_to_url_s: number | null;
  readonly cost_usd: number;
}

/** One row per ISO week, oldest first: rates over every prompt run that week (not an average of nightly rates). */
export function weeklyTrend(runs: readonly EvalResults[]): WeekRow[] {
  const byWeek = new Map<string, EvalResults[]>();
  for (const run of runs) {
    if (run.dry_run) continue;
    const week = isoWeek(run.started_at);
    byWeek.set(week, [...(byWeek.get(week) ?? []), run]);
  }
  return [...byWeek.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([week, nights]) => {
      const all = nights.flatMap((n) => n.results.filter((r) => !r.skipped));
      const deploy = all.filter((r) => r.kind === "deploy");
      const intent = all.filter((r) => r.kind === "intent");
      return {
        week,
        nights: nights.length,
        deploy_first_try_rate: rate(deploy.filter((r) => r.first_deploy_ok).length, deploy.length),
        deploy_success_rate: rate(deploy.filter((r) => r.ok).length, deploy.length),
        intent_pick_rate: rate(intent.filter((r) => r.first_deploy === "easier").length, intent.length),
        median_time_to_url_s: median(all.flatMap((r) => (r.time_to_url_s === null ? [] : [r.time_to_url_s]))),
        cost_usd: Math.round(nights.reduce((sum, n) => sum + n.totals.cost_usd, 0) * 100) / 100,
      };
    });
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Whether `v` has every field weeklyTrend reads, of the right type (anything else is skipped, not thrown on). */
export function isUsableHistory(v: unknown): v is EvalResults {
  if (typeof v !== "object" || v === null) return false;
  const run = v as Partial<Record<keyof EvalResults, unknown>>;
  if (run.version !== RESULTS_VERSION || typeof run.started_at !== "string" || typeof run.dry_run !== "boolean") return false;
  if (Number.isNaN(new Date(run.started_at).getTime())) return false;
  const totals = run.totals as { cost_usd?: unknown } | null | undefined;
  if (typeof totals !== "object" || totals === null || !isNum(totals.cost_usd)) return false;
  if (!Array.isArray(run.results)) return false;
  return run.results.every((r: unknown) => {
    if (typeof r !== "object" || r === null) return false;
    const p = r as Record<string, unknown>;
    return (
      typeof p["skipped"] === "boolean" &&
      typeof p["ok"] === "boolean" &&
      typeof p["first_deploy_ok"] === "boolean" &&
      typeof p["kind"] === "string" &&
      (p["first_deploy"] === null || typeof p["first_deploy"] === "string") &&
      (p["time_to_url_s"] === null || isNum(p["time_to_url_s"]))
    );
  });
}

/** Every results file under `dir` (one per artifact directory), ignoring anything unreadable or malformed. */
export function loadHistory(dir: string): EvalResults[] {
  if (!existsSync(dir)) return [];
  const found: EvalResults[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name === "results.json") {
        try {
          const parsed: unknown = JSON.parse(readFileSync(full, "utf8"));
          if (isUsableHistory(parsed)) found.push(parsed);
        } catch {
          // a truncated or foreign file: skip it
        }
      }
    }
  };
  walk(dir);
  return found;
}

export function renderSummary(results: EvalResults, history: readonly EvalResults[] = []): string {
  const t = results.totals;
  const lines: string[] = [];
  lines.push(`## Agent evaluation${results.dry_run ? " (dry run: fake agent and backend)" : ""}`);
  lines.push("");
  lines.push(
    `**Deploy prompts: ${t.deploy.first_try_ok}/${t.deploy.ran} live on the first try ` +
      `(${pct(t.deploy.first_try_rate)}; target > 90%)**, ${t.deploy.ok}/${t.deploy.ran} eventually ` +
      `(${pct(t.deploy.success_rate)}). Intent prompts: Easier picked first in ${t.intent.picked_easier}/${t.intent.ran} (${pct(t.intent.pick_rate)}), ` +
      `${t.intent.ok}/${t.intent.ran} fully done. Median time to URL ${secs(t.median_time_to_url_s)}. ` +
      `Cost ${usd(t.cost_usd)}${t.skipped ? `; ${t.skipped} skipped (budget)` : ""}.`,
  );
  lines.push("");
  lines.push(
    `${results.agent}, model \`${results.model}\`, MCP ${results.mcp}, against ${results.api_url}; limits: ` +
      `${results.limits.max_turns} turns and ${usd(results.limits.max_budget_usd)} per prompt, ` +
      `${usd(results.limits.total_budget_usd)} per night, ${results.limits.concurrency} at once.`,
  );
  lines.push("");
  lines.push("| Prompt | Kind | Result | Time to URL | Turns | Tool calls (Easier) | Cost | Why it failed |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  const unknown = results.results.filter((r) => !KNOWN_IDS.has(r.id)).length;
  for (const r of results.results) {
    // The id is the one thing quoted as is: only the prompts this checkout knows.
    if (!KNOWN_IDS.has(r.id)) continue;
    const easier = Object.values(r.tool_calls.easier).reduce((a, b) => a + b, 0);
    const mark = r.skipped ? "⏭️ skipped" : r.ok ? (r.first_deploy_ok ? "✅" : "✅ not first try") : "❌";
    const why = r.failure ? `${cell(r.failure.reason)} ${cell(r.failure.detail.slice(0, 160))}` : "";
    lines.push(
      `| \`${r.id}\` | ${r.kind === "deploy" || r.kind === "intent" ? r.kind : "?"} | ${mark} | ${secs(r.time_to_url_s)} | ${r.turns} | ${r.tool_calls.total} (${easier}) | ` +
        `${usd(r.cost_usd)} | ${why} |`,
    );
  }
  if (unknown > 0) {
    lines.push("");
    lines.push(`${unknown} result(s) with an unknown prompt id left out.`);
  }
  const collided = results.results.filter((r) => KNOWN_IDS.has(r.id) && r.collisions.length > 0);
  if (collided.length > 0) {
    lines.push("");
    lines.push("**App collisions:** these prompts deployed to an app another prompt also deployed to; it was left for the end-of-run sweep and their results may be muddled:");
    for (const r of collided) lines.push(`- \`${r.id}\`: ${code(r.collisions.join(", "))}`);
  }
  if (results.cleanup.failed.length > 0 || results.results.some((r) => r.cleanup.startsWith("failed"))) {
    lines.push("");
    lines.push("**Cleanup failed** for some apps; they are deleted at the start of the next run:");
    for (const f of results.cleanup.failed) lines.push(`- ${code(f)}`);
    for (const r of results.results) {
      if (KNOWN_IDS.has(r.id) && r.cleanup.startsWith("failed")) lines.push(`- \`${r.id}\`: ${code(r.cleanup)}`);
    }
  }

  const trend = weeklyTrend([...history.filter((h) => h.started_at !== results.started_at), results]);
  if (trend.length > 0) {
    lines.push("");
    lines.push("### Weekly trend");
    lines.push("");
    lines.push("| Week | Nights | Deploy: first try | Deploy: eventually | Intent: Easier first | Median time to URL | Cost |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const w of trend.slice(-12)) {
      lines.push(
        `| ${w.week} | ${w.nights} | ${pct(w.deploy_first_try_rate)} | ${pct(w.deploy_success_rate)} | ${pct(w.intent_pick_rate)} | ` +
          `${secs(w.median_time_to_url_s)} | ${usd(w.cost_usd)} |`,
      );
    }
  }
  if (results.run_url) {
    lines.push("");
    lines.push(`Transcripts and \`results.json\`: the run's \`agent-eval-results\` artifact (${results.run_url}).`);
  }
  return `${lines.join("\n")}\n`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const value = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const resultsPath = value("--results");
  if (!resultsPath) {
    console.error("usage: report.ts --results <results.json> [--history <dir>]");
    process.exit(2);
  }
  const results = JSON.parse(readFileSync(resultsPath, "utf8")) as EvalResults;
  const historyDir = value("--history");
  process.stdout.write(renderSummary(results, historyDir ? loadHistory(historyDir) : []));
}
