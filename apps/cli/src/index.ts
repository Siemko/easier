#!/usr/bin/env node
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { findTemplate, type Template, TEMPLATES } from "@easier/templates";
import { scanTextForSecrets } from "@easier/varlock-bridge";
import pkg from "../package.json" with { type: "json" };

export const CLI_VERSION: string = pkg.version;
export const DEFAULT_API_URL = "https://api.easier.sh";
const DASHBOARD_URL = "https://www.easier.sh";

export interface CliConfig {
  readonly apiUrl: string;
  /** When true, `apiUrl` wins over the URL saved at login (e.g. EASIER_API_URL was set). */
  readonly apiUrlExplicit?: boolean;
  readonly configDir: string;
  readonly fetchImpl?: typeof fetch;
  /** How often `deploy` polls a server app's build (default 3s). */
  readonly buildPollIntervalMs?: number;
  /** Progress lines for long operations (stderr by default; silent when unset). */
  readonly onProgress?: (line: string) => void;
}

interface SavedCredentials {
  readonly apiUrl: string;
  readonly token: string;
  readonly email: string;
}

export type DeployFileContent = string | { readonly encoding: "base64"; readonly content: string };

const IGNORED_NAMES = new Set([".git", "node_modules", ".turbo", ".easier-dev", ".DS_Store"]);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Where the CLI keeps its credentials and which app each folder deployed to: $EASIER_CONFIG_DIR, else
 * `~/.config/easier` when it already exists (where earlier versions kept it), else `$XDG_CONFIG_HOME/easier` (an
 * absolute XDG_CONFIG_HOME only), else `~/.config/easier`.
 */
export function defaultConfigDir(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  exists: (path: string) => boolean = existsSync,
): string {
  if (env["EASIER_CONFIG_DIR"]) return env["EASIER_CONFIG_DIR"];
  const legacy = join(home, ".config", "easier");
  const xdg = env["XDG_CONFIG_HOME"];
  if (exists(legacy) || !xdg || !isAbsolute(xdg)) return legacy;
  return join(xdg, "easier");
}

export function defaultCliConfig(): CliConfig {
  const envApiUrl = process.env["EASIER_API_URL"];
  return {
    apiUrl: (envApiUrl || DEFAULT_API_URL).replace(/\/$/, ""),
    apiUrlExplicit: Boolean(envApiUrl),
    configDir: defaultConfigDir(process.env, homedir()),
    onProgress: (line) => process.stderr.write(`${line}\n`),
  };
}

export function encodeFileContent(bytes: Uint8Array): DeployFileContent {
  if (!bytes.includes(0)) {
    try {
      return utf8Decoder.decode(bytes);
    } catch {}
  }
  return { encoding: "base64", content: Buffer.from(bytes).toString("base64") };
}

function credPath(cfg: CliConfig): string {
  return join(cfg.configDir, "credentials.json");
}

function loadCreds(cfg: CliConfig): SavedCredentials | null {
  const path = credPath(cfg);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as SavedCredentials;
  } catch {
    return null;
  }
}

function saveCreds(cfg: CliConfig, creds: SavedCredentials): void {
  mkdirSync(cfg.configDir, { recursive: true });
  writeFileSync(credPath(cfg), JSON.stringify(creds, null, 2), { mode: 0o600 });
}

function forgetCreds(cfg: CliConfig): void {
  rmSync(credPath(cfg), { force: true });
}

/** A request the Control Plane refused for the credentials (401): expired, revoked or unknown. */
class UnauthorizedError extends Error {}

/** The server's message for a 401 (e.g. "This CLI token expired…"), else a generic one. */
async function unauthorizedMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { message?: unknown };
    if (typeof body.message === "string" && body.message) return body.message;
  } catch {}
  return "Your credentials were rejected (expired or revoked).";
}

export function collectStaticFiles(rootDir: string): Record<string, DeployFileContent> {
  const files: Record<string, DeployFileContent> = {};
  const absRoot = resolve(rootDir);
  const stat = statSync(absRoot);

  if (stat.isFile()) {
    files["index.html"] = encodeFileContent(readFileSync(absRoot));
    return files;
  }

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_NAMES.has(entry.name)) continue;
      if (entry.name === ".env" || entry.name.startsWith(".env.local") || entry.name.endsWith(".local")) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(absRoot, full).replaceAll("\\", "/");
        files[rel] = encodeFileContent(readFileSync(full));
      }
    }
  };
  walk(absRoot);
  return files;
}

export function formatHelp(): string {
  return [
    `easier v${CLI_VERSION} — Deploy and share Small Software on AWS like a Google Doc`,
    "",
    "Commands:",
    "  easier login --token <token>                       Sign in with a token from the dashboard (or EASIER_TOKEN)",
    "  easier login --email <email> [--name <name>]       Dev-only sign in (local Control Plane)",
    "  easier logout                                      Sign out here (revokes this CLI token)",
    "  easier logout --all                                Sign out everywhere: every browser/app session and CLI token",
    "  easier logout --all --agent-tokens                 Revoke everything, agent tokens included",
    "  easier tokens list                                 Your sessions and tokens (prefix, kind, expiry, last use)",
    "  easier tokens revoke <prefix>                      Revoke one token by its prefix",
    "  easier init [template] [dir] [--name <slug>] [--deploy]  Start from a template (no template: list them)",
    "  easier deploy [dir|file] [--name <slug>] [--yes] [--build]   Varlock scan + deploy (static, or a server app) (Private by default)",
    "                                     --build runs the folder's package.json build script on Easier first",
    "  easier apps                                        List your apps and shared apps",
    "  easier whoami                                      Who you're signed in as, your plan and its usage",
    "  easier usage                                       Your plan's limits and how much of each you use",
    "  easier share <app> <email> [--role user|editor]    Share app with a colleague",
    "  easier share <app> --org|--public|--private        Change general access level",
    "  easier unshare <app> <email>                       Revoke a colleague's access immediately",
    "  easier logs <app>                                  Show redacted runtime & audit logs",
    "  easier env set <app> KEY=VAL                       Write @sensitive secret to Data Plane",
    "  easier rollback <app> [release_id]                 Roll back to the previous (or a given) release",
    "  easier always-on <app> [on|off]                    Keep an app with a database awake (owner only), or show it",
    "  easier quarantine <app> | resume <app>             Instant Kill Switch pause/resume",
    "  easier version                                     Print CLI version",
  ].join("\n");
}

const RUNTIME_NOTES: Readonly<Record<Template["runtime"], string>> = {
  static: "static files, live in seconds",
  server: "a server app, built on its first deploy (a few minutes)",
  sqlite: "a server app with a SQLite database, built on its first deploy (a few minutes)",
};

/** `easier init` without a template: what there is to start from. */
export function formatTemplateList(): string {
  const width = Math.max(...TEMPLATES.map((t) => t.id.length));
  return [
    "Start from a template:",
    ...TEMPLATES.map((t) => `  ${t.id.padEnd(width)}  ${t.name}: ${t.summary}`),
    "",
    "Usage: easier init <template> [dir] [--name <slug>] [--deploy]",
    "  e.g. easier init prototype --deploy   (writes ./prototype and deploys it, private to you)",
  ].join("\n");
}

/**
 * The value of easier.toml's top-level `name` (the app's name, docs/06-interfaces-and-ux.md §2), if it sets one.
 * A small reader for that one key (the CLI runs on Node, without a TOML parser): `name = "..."` or `name = '...'`
 * (a literal string) before any table.
 */
export function manifestName(toml: string): string | undefined {
  for (const line of toml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) return undefined;
    const m = /^\s*name\s*=\s*(?:"([^"\\]*)"|'([^']*)')\s*(#.*)?$/.exec(line);
    if (m) return (m[1] ?? m[2])?.trim() || undefined;
  }
  return undefined;
}

/** App names are DNS labels: the control plane's slug rules (apps/control-plane/src/store/records.ts `slugify`). */
const MAX_APP_NAME_LENGTH = 42;

/** What the control plane would name an app asked for as `input` ("" when nothing of it is usable). */
export function appSlug(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_APP_NAME_LENGTH)
    .replace(/-+$/, "");
}

/** Why `name` can't be an app's name as given (null: it can), with the name it could be instead. */
export function appNameProblem(name: string): string | null {
  const slug = appSlug(name);
  if (slug === name) return null;
  const rule = `App names use lowercase letters, digits and dashes (at most ${MAX_APP_NAME_LENGTH} characters, no dash at either end)`;
  return slug ? `${rule}. Try --name ${slug}` : `${rule}.`;
}

/**
 * Which app a folder deployed to, kept in the CLI's own config dir (`<configDir>/apps.json`, next to the credentials;
 * no token or other secret), never in the folder: a repository can't ship a record (or a symlink) that makes the CLI
 * think it deployed an app, or write somewhere else. Keyed by the folder's real path and the API's origin, so a copy
 * of the folder, a clone of its repo, or another API is a different key.
 */
export interface DeployedApp {
  readonly folder: string;
  readonly api_origin: string;
  readonly app_id: string;
  readonly slug: string;
  readonly updated_at: string;
}

interface DeployedAppsFile {
  readonly version: 1;
  readonly apps: readonly DeployedApp[];
}

/** The most folders remembered; the least recently deployed are forgotten first (they just ask again). */
const MAX_DEPLOYED_APPS = 500;

export function deployedAppsPath(cfg: Pick<CliConfig, "configDir">): string {
  return join(cfg.configDir, "apps.json");
}

/** A folder's real path (symlinks resolved), or null when it can't be resolved (then nothing is remembered). */
function canonicalFolder(folder: string): string | null {
  try {
    return realpathSync(folder);
  } catch {
    return null;
  }
}

/** The API's origin (scheme, host and port): the same API whatever path or trailing slash its URL has. */
export function apiOrigin(apiUrl: string): string {
  try {
    return new URL(apiUrl).origin;
  } catch {
    return apiUrl.replace(/\/+$/, "");
  }
}

function isDeployedApp(v: unknown): v is DeployedApp {
  const r = v as Partial<DeployedApp> | null;
  return (
    typeof r === "object" && r !== null &&
    typeof r.folder === "string" && typeof r.api_origin === "string" &&
    typeof r.app_id === "string" && typeof r.slug === "string" && typeof r.updated_at === "string"
  );
}

/** Every remembered folder → app (unreadable or malformed file: none; malformed entries are dropped). */
export function deployedApps(cfg: Pick<CliConfig, "configDir">): readonly DeployedApp[] {
  try {
    const v = JSON.parse(readFileSync(deployedAppsPath(cfg), "utf8")) as Partial<DeployedAppsFile>;
    return Array.isArray(v.apps) ? v.apps.filter(isDeployedApp) : [];
  } catch {
    return [];
  }
}

/** The app `folder` deployed to on `apiUrl`, if this CLI remembers one. */
export function deployedApp(cfg: Pick<CliConfig, "configDir">, folder: string, apiUrl: string): DeployedApp | null {
  const key = canonicalFolder(folder);
  if (key === null) return null;
  const origin = apiOrigin(apiUrl);
  return deployedApps(cfg).find((r) => r.folder === key && r.api_origin === origin) ?? null;
}

/** Writes `content` to `path` atomically (a temp file in the same directory, then a rename), readable only by you. */
function writeFileAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    // "wx": a fresh file (never through an existing one or a symlink), created 0600.
    writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Remembers that `folder` deploys to `app` on `apiUrl`, so the next `easier deploy` there updates it without asking.
 * Best effort: when the config dir can't be written to, the next deploy just asks again.
 */
export function rememberDeployedApp(
  cfg: Pick<CliConfig, "configDir">,
  folder: string,
  app: { readonly id: string; readonly slug: string },
  apiUrl: string,
): void {
  const key = canonicalFolder(folder);
  if (key === null) return;
  try {
    const origin = apiOrigin(apiUrl);
    const others = deployedApps(cfg).filter((r) => !(r.folder === key && r.api_origin === origin));
    const record: DeployedApp = { folder: key, api_origin: origin, app_id: app.id, slug: app.slug, updated_at: new Date().toISOString() };
    const apps = [record, ...others].slice(0, MAX_DEPLOYED_APPS);
    mkdirSync(cfg.configDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(deployedAppsPath(cfg), `${JSON.stringify({ version: 1, apps } satisfies DeployedAppsFile, null, 2)}\n`);
  } catch {}
}

/** Whether `folder` (this very folder, not a copy) deployed exactly `appId` on `apiUrl` before. */
function folderDeployedTo(cfg: Pick<CliConfig, "configDir">, folder: string, appId: string, apiUrl: string): boolean {
  return deployedApp(cfg, folder, apiUrl)?.app_id === appId;
}

/** easier.toml for a template written to a folder: its own (if any), with `name` set first. */
function manifestWithName(existing: string | undefined, name: string): string {
  const head = `# The app this folder deploys to (easier deploy). Change it to deploy a separate copy.\nname = "${name}"\n`;
  return existing ? `${head}\n${existing}` : head;
}

/** Writes template `t` into `dir` (which must be missing or empty), naming its app `name`. Returns what it wrote. */
export function writeTemplate(t: Template, dir: string, name: string): readonly string[] {
  if (existsSync(dir) && (!statSync(dir).isDirectory() || readdirSync(dir).length > 0)) {
    throw new Error(`${dir} already exists and isn't empty. Pick another folder: easier init ${t.id} <dir>`);
  }
  const files: Record<string, string> = { ...t.files, "easier.toml": manifestWithName(t.files["easier.toml"], name) };
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return Object.keys(files).sort();
}

/** A fresh app name for a template: its slug and 4 random hex digits (app names are unique across Easier). */
function templateAppName(t: Template): string {
  return `${t.slug}-${Math.floor(Math.random() * 0x10000).toString(16).padStart(4, "0")}`;
}

const LOGIN_USAGE = [
  "Usage: easier login --token <token>        (create a token in the dashboard at https://www.easier.sh)",
  "       easier login --email alice@acme.com [--name 'Alice']   (local dev Control Plane only)",
].join("\n");

function flagValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

interface BuildState {
  readonly release_id: string;
  readonly status: "queued" | "building" | "deploying" | "succeeded" | "failed";
  readonly error?: string | null;
  /** End of the build log (failed builds). */
  readonly log_tail?: string | null;
}

const BUILD_WAIT_MS = 20 * 60_000;

/**
 * Removes ANSI escape sequences (CSI, OSC, other ESC sequences) and control characters except newline and tab, so
 * untrusted text (a build log) can't move the cursor, rewrite the screen or set the terminal title.
 */
export function toPlainText(text: string): string {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/** What a container app's task is doing, from the status API. */
interface ContainerRuntimeState {
  readonly kind: "container";
  readonly state: string;
  readonly last_error?: string | null;
}

/** Polls the app's status until the build of `releaseId` succeeded or failed (or another deploy replaced it). */
async function waitForBuild(
  doFetch: typeof fetch,
  statusUrl: string,
  headers: Record<string, string>,
  releaseId: string,
  cfg: CliConfig,
  /** Where the release runs: "AWS Lambda", or "Amazon ECS" for container apps (a database, Streamlit or Gradio). */
  target = "AWS Lambda",
): Promise<{ readonly ok: boolean; readonly message?: string }> {
  const deadline = Date.now() + BUILD_WAIT_MS;
  let last = "";
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, cfg.buildPollIntervalMs ?? 3_000));
    const res = await doFetch(statusUrl, { headers });
    if (!res.ok) continue;
    const status = (await res.json()) as { build?: BuildState | null; runtime?: ContainerRuntimeState | null };
    const build = status.build;
    if (!build || build.release_id !== releaseId) {
      return { ok: false, message: "It was superseded by a newer deploy or a rollback." };
    }
    if (build.status === "succeeded") return { ok: true };
    if (build.status === "failed") {
      const logName = status.runtime ? "log" : "build log";
      const log = build.log_tail ? `\n\nLast lines of the ${logName}:\n${toPlainText(build.log_tail)}` : "";
      // A container release that didn't start: the app keeps (or goes back to) its previous release.
      const app = status.runtime?.last_error ? `\n${toPlainText(status.runtime.last_error)}` : "";
      const error = build.error ?? "unknown error";
      const hint = error.startsWith("The release failed to start") && !error.includes("$PORT") ? `\n${PORT_HINT}` : "";
      return { ok: false, message: `Build failed: ${toPlainText(error)}${hint}${app}${log}` };
    }
    if (build.status !== last) {
      cfg.onProgress?.(build.status === "deploying" ? `Deploying to ${target}…` : "Building…");
    }
    last = build.status;
  }
  return { ok: false, message: "Still building after 20 minutes; check the dashboard for progress." };
}

const PORT_HINT = "Your app must listen on $PORT (8080) and keep running.";

/**
 * Polls the app's status until a pending rollback to `releaseId` (a container app: a database, Streamlit or Gradio) went live, failed
 * (the previous release was restored), or the app moved on to another release.
 */
async function waitForRollback(
  doFetch: typeof fetch,
  statusUrl: string,
  headers: Record<string, string>,
  release: { readonly id: string; readonly seq_num: number },
  cfg: CliConfig,
): Promise<{ readonly ok: boolean; readonly message?: string }> {
  const deadline = Date.now() + BUILD_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, cfg.buildPollIntervalMs ?? 3_000));
    const res = await doFetch(statusUrl, { headers });
    if (!res.ok) continue;
    const status = (await res.json()) as {
      app?: { active_release_id?: string };
      runtime?: (ContainerRuntimeState & { pending_op?: string | null }) | null;
    };
    if (status.app?.active_release_id === release.id) return { ok: true };
    const error = status.runtime?.last_error ?? "";
    if (error.startsWith(`Rollback to release #${release.seq_num} failed`)) {
      return { ok: false, message: toPlainText(error) };
    }
    if (status.runtime && !status.runtime.pending_op && status.runtime.state === "running") {
      return { ok: false, message: "The app is running another release (a newer deploy or rollback replaced it)." };
    }
  }
  return { ok: false, message: "Still rolling back after 20 minutes; check the dashboard for progress." };
}

/** Refusals whose server message is written for people. */
const EXPLAINED_REFUSALS = new Set([
  "quota_exceeded",
  "upload_timed_out",
  "name_held_by_deleted_app",
  "name_held_for_review",
  "persistent_storage_unavailable",
  "websocket_runtime_unavailable",
  "container_runtime_unavailable",
  "sensitive_keys_require_human_channel",
  "unsupported_python_dependency",
  "name_reserved",
  "invalid_manifest",
]);

/** Refusals the server answers with a code alone (it says no more, so it can't be told who else has the name): our words. */
const REFUSAL_MESSAGES: Readonly<Record<string, string>> = {
  app_slug_taken_or_forbidden: "That name is taken. Pick another with --name.",
};

/**
 * A refusal for people (a reserved name, an invalid easier.toml, ...): the server's message for a quota refusal (it says which limit and how to raise it), an upload
 * that timed out (what can cause it, what to do) or a name a deleted app still holds (which app, and why); a taken name
 * (the server sends no message) in the CLI's words.
 */
export function failureDetail(text: string): string {
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown };
    if (typeof body.error === "string" && EXPLAINED_REFUSALS.has(body.error) && typeof body.message === "string") {
      return body.message;
    }
    if (typeof body.error === "string" && Object.hasOwn(REFUSAL_MESSAGES, body.error)) return REFUSAL_MESSAGES[body.error]!;
  } catch {}
  return text;
}

export interface UsageLimit {
  readonly name: string;
  readonly label: string;
  readonly unit: "count" | "bytes" | "minutes";
  readonly used: number;
  readonly max: number;
  readonly window: "rolling_24h" | "calendar_month" | null;
  readonly resets_at: string | null;
}

/** The account's subscription (billing on, or once it had one). */
export interface BillingSummary {
  readonly enabled: boolean;
  readonly status: "" | "active" | "past_due" | "ended";
  readonly period_end: string | null;
  readonly cancel_at_period_end: boolean;
  readonly grace_until: string | null;
  readonly interval: "" | "month" | "year";
}

export interface UsageReport {
  readonly plan: { readonly id: string; readonly name: string };
  readonly limits: readonly UsageLimit[];
  readonly upgrade_url?: string;
  /** "pro": `upgrade_url` is the dashboard's upgrade to Pro. */
  readonly upgrade_plan?: "pro";
  readonly billing?: BillingSummary;
}

function formatAmount(unit: UsageLimit["unit"], value: number): string {
  if (unit === "minutes") return `${value} min`;
  if (unit !== "bytes") return String(value);
  if (value >= 1024 ** 3) return `${Number((value / 1024 ** 3).toFixed(2))} GB`;
  if (value >= 1024 ** 2) return `${Number((value / 1024 ** 2).toFixed(1))} MB`;
  return `${Math.ceil(value / 1024)} KB`;
}

/** "in less than a minute", "in about 40 minutes", "in about 5 hours", "in 3 days" (as the control plane says it). */
export function humanizeIn(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  if (minutes <= 1) return "in less than a minute";
  if (minutes < 90) return `in about ${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in about ${hours} hours`;
  return `in ${Math.round(hours / 24)} days`;
}

const day = (iso: string) => iso.slice(0, 10);

/** The plan line's subscription status: renews, cancels, a failed payment's grace period, or an ended subscription. */
export function billingStatus(usage: UsageReport): string {
  const b = usage.billing;
  if (!b || !b.status) return "";
  const per = b.interval === "year" ? "yearly" : b.interval === "month" ? "monthly" : "";
  switch (b.status) {
    case "active":
      if (!b.period_end) return per ? ` (${per})` : "";
      return b.cancel_at_period_end
        ? ` (${per ? `${per}, ` : ""}canceled: ends ${day(b.period_end)})`
        : ` (${per ? `${per}, ` : ""}renews ${day(b.period_end)})`;
    case "past_due":
      return b.grace_until
        ? ` (payment failed: update your payment method in the dashboard; Pro limits until ${day(b.grace_until)}, then Free)`
        : " (payment failed: update your payment method in the dashboard)";
    case "ended":
      return b.grace_until
        ? ` (subscription ended: Pro limits until ${day(b.grace_until)}, then Free)`
        : usage.plan.id === "free"
          ? " (your Pro subscription ended)"
          : "";
  }
}

/** `GET /v1/me/usage` as plain text: one line per limit, flagging the ones that are used up. */
export function formatUsage(usage: UsageReport, now: number = Date.now()): string {
  const width = Math.max(...usage.limits.map((l) => l.label.length));
  const lines = [`Plan: ${usage.plan.name}${billingStatus(usage)}`];
  for (const l of usage.limits) {
    const amount = `${formatAmount(l.unit, l.used)} of ${formatAmount(l.unit, l.max)}`;
    const full = l.used >= l.max ? "  (limit reached)" : "";
    const when =
      l.resets_at && l.window === "rolling_24h" && l.used >= l.max
        ? `  you can deploy again ${humanizeIn(Date.parse(l.resets_at) - now)}`
        : l.resets_at && l.window === "calendar_month"
          ? `  resets ${humanizeIn(Date.parse(l.resets_at) - now)}`
          : "";
    lines.push(`  ${l.label.padEnd(width)}  ${amount}${full}${when}`);
  }
  if (usage.upgrade_url) {
    lines.push(usage.upgrade_plan === "pro" ? `Upgrade to Pro: ${usage.upgrade_url}` : `Need more? ${usage.upgrade_url}`);
  }
  return lines.join("\n");
}

const ALWAYS_ON_USAGE = "Usage: easier always-on <app> [on|off]";

/** Refusals the API sends without a message of its own. */
const ALWAYS_ON_REFUSALS: Readonly<Record<string, string>> = {
  agents_cannot_set_always_on: "Agent tokens can't keep apps awake; sign in with your own CLI token.",
  only_owner_can_set_always_on: "Only the app's owner can keep it awake.",
  not_a_container_app: "Only container apps (a database, Streamlit or Gradio) sleep, so only they can be kept awake.",
};

/** An always-on refusal in plain words: ours, else the server's message (a plan limit says which and how to raise it). */
function alwaysOnRefusal(text: string): string {
  const known = ALWAYS_ON_REFUSALS[parseErrorCode(text) ?? ""];
  if (known) return known;
  try {
    const body = JSON.parse(text) as { message?: unknown };
    if (typeof body.message === "string" && body.message) return body.message;
  } catch {}
  return text;
}

function neverSleeps(slug: string): string {
  return `${slug} never sleeps (only apps with a database do).`;
}

function alwaysOnMessage(slug: string, on: boolean): string {
  return on
    ? `${slug} is always on: it never sleeps, and counts toward your plan's database apps awake at once.`
    : `${slug} sleeps after an hour without requests and wakes on the next one.`;
}

function parseErrorCode(text: string): string | undefined {
  try {
    const body = JSON.parse(text) as { error?: unknown };
    return typeof body.error === "string" ? body.error : undefined;
  } catch {
    return undefined;
  }
}

export async function runCli(
  args: readonly string[],
  cfg: CliConfig = defaultCliConfig(),
): Promise<{ readonly exitCode: number; readonly output: string }> {
  const doFetch = cfg.fetchImpl ?? fetch;
  const [cmd, ...rest] = args;

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    return { exitCode: 0, output: formatHelp() };
  }
  if (cmd === "version" || cmd === "--version" || cmd === "-v") {
    return { exitCode: 0, output: `easier v${CLI_VERSION}` };
  }

  if (cmd === "init") {
    const nameFlag = flagValue(rest, "--name");
    const positional = rest.filter((a, i) => !a.startsWith("--") && rest[i - 1] !== "--name");
    const [templateId, dirArg] = positional;
    if (!templateId || rest.includes("--list")) return { exitCode: 0, output: formatTemplateList() };
    const t = findTemplate(templateId);
    if (!t) return { exitCode: 1, output: `No template named "${templateId}".\n\n${formatTemplateList()}` };
    const dir = resolve(dirArg ?? t.slug);
    const nameProblem = nameFlag === undefined ? null : appNameProblem(nameFlag);
    if (nameProblem) return { exitCode: 1, output: `Can't name the app "${nameFlag}". ${nameProblem}` };
    const name = nameFlag ?? templateAppName(t);
    let written: readonly string[];
    try {
      written = writeTemplate(t, dir, name);
    } catch (err) {
      return { exitCode: 1, output: (err as Error).message };
    }
    const shown = relative(process.cwd(), dir) || ".";
    const intro = [
      `Created ${shown}/ from "${t.name}" (${RUNTIME_NOTES[t.runtime]}): ${written.join(", ")}`,
      `It deploys to the app ${name} (set in easier.toml).`,
    ];
    if (rest.includes("--deploy")) {
      cfg.onProgress?.(intro.join("\n"));
      const deployed = await runCli(["deploy", dir], cfg);
      if (deployed.exitCode !== 0) return deployed;
      return { exitCode: 0, output: [deployed.output, "", "Next:", ...t.next_steps.map((s) => `  - ${s}`)].join("\n") };
    }
    return {
      exitCode: 0,
      output: [
        ...intro,
        "",
        "Next:",
        `  cd ${shown}`,
        `  easier deploy          # live and private to you; open ${t.main_file} to make it yours, then deploy again`,
        ...t.next_steps.map((s) => `  - ${s}`),
      ].join("\n"),
    };
  }

  if (cmd === "scan-sample") {
    const findings = scanTextForSecrets(rest[0] ?? "");
    return { exitCode: findings.length > 0 ? 3 : 0, output: JSON.stringify({ findings }) };
  }

  if (cmd === "login") {
    const tokenFlag = rest.includes("--token");
    const emailArg = flagValue(rest, "--email") ?? rest.find((a) => a.includes("@") && !a.startsWith("--"));
    const token = tokenFlag ? flagValue(rest, "--token") : emailArg ? undefined : process.env["EASIER_TOKEN"];

    if (tokenFlag || token) {
      if (!token) return { exitCode: 1, output: LOGIN_USAGE };
      const res = await doFetch(`${cfg.apiUrl}/v1/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const reason = res.status === 401 ? ` ${await unauthorizedMessage(res)}` : "";
        return {
          exitCode: 1,
          output: `Token rejected by ${cfg.apiUrl} (${res.status}).${reason} Create a new one in the dashboard at ${DASHBOARD_URL}.`,
        };
      }
      const me = (await res.json()) as { user: { email: string }; actor_type: string };
      saveCreds(cfg, { apiUrl: cfg.apiUrl, token, email: me.user.email });
      return { exitCode: 0, output: `Signed in as ${me.user.email} (${me.actor_type} token) on ${cfg.apiUrl}` };
    }

    const email = emailArg;
    const displayName = flagValue(rest, "--name");
    if (!email || !email.includes("@")) {
      return { exitCode: 1, output: LOGIN_USAGE };
    }
    const res = await doFetch(`${cfg.apiUrl}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, display_name: displayName, client: "cli" }),
    });
    if (!res.ok) {
      const text = await res.text();
      if (res.status === 403 && parseErrorCode(text) === "dev_auth_disabled") {
        return {
          exitCode: 1,
          output: [
            `Email sign-in is disabled on ${cfg.apiUrl} (dev-only). To sign in:`,
            `1. Sign in at ${DASHBOARD_URL}`,
            "2. Create a token in the dashboard (CLI token)",
            "3. Run: easier login --token <token>",
          ].join("\n"),
        };
      }
      return { exitCode: 1, output: `Login failed (${res.status}): ${text}` };
    }
    const data = (await res.json()) as { token: string; user: { email: string; display_name: string } };
    saveCreds(cfg, { apiUrl: cfg.apiUrl, token: data.token, email: data.user.email });
    return { exitCode: 0, output: `Signed in as ${data.user.email} (${data.user.display_name})` };
  }

  const creds = loadCreds(cfg);
  if (!creds) {
    if (cmd === "logout") return { exitCode: 0, output: "Not signed in." };
    return { exitCode: 1, output: `Not signed in. Create a token at ${DASHBOARD_URL}, then run: easier login --token <token>` };
  }
  try {
    return await runAuthenticated(cmd, rest, cfg, creds);
  } catch (err) {
    if (!(err instanceof UnauthorizedError)) throw err;
    // The server's message may already say how to sign in again: say it once.
    const hint = err.message.includes("easier login")
      ? ""
      : `\nSign in again: create a CLI token at ${DASHBOARD_URL}, then run: easier login --token <token>`;
    return { exitCode: 1, output: `${err.message}${hint}` };
  }
}

async function runAuthenticated(
  cmd: string,
  rest: readonly string[],
  cfg: CliConfig,
  creds: SavedCredentials,
): Promise<{ readonly exitCode: number; readonly output: string }> {
  const rawFetch = cfg.fetchImpl ?? fetch;
  // Every authenticated call: a 401 ends the command with the server's reason (expired, revoked…).
  const doFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await rawFetch(input, init);
    if (res.status === 401) throw new UnauthorizedError(await unauthorizedMessage(res));
    return res;
  }) as typeof fetch;
  const apiUrl = cfg.apiUrlExplicit ? cfg.apiUrl : (creds.apiUrl || cfg.apiUrl).replace(/\/$/, "");
  const authHeaders = {
    Authorization: `Bearer ${creds.token}`,
    "Content-Type": "application/json",
  };

  if (cmd === "tokens") {
    if (rest[0] === "revoke") {
      const prefix = rest[1];
      if (!prefix) return { exitCode: 1, output: "Usage: easier tokens revoke <prefix>" };
      const res = await doFetch(`${apiUrl}/v1/auth/tokens/${encodeURIComponent(prefix)}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      if (!res.ok) return { exitCode: 1, output: `Revoke failed (${res.status}): ${await res.text()}` };
      return { exitCode: 0, output: `Revoked ${prefix}…` };
    }
    if (rest[0] !== undefined && rest[0] !== "list") {
      return { exitCode: 1, output: "Usage: easier tokens list | easier tokens revoke <prefix>" };
    }
    const res = await doFetch(`${apiUrl}/v1/auth/tokens`, { headers: authHeaders });
    if (!res.ok) return { exitCode: 1, output: `Failed to list tokens (${res.status}): ${await res.text()}` };
    const { tokens } = (await res.json()) as {
      tokens: Array<{ prefix: string; kind: string; expires_at: string | null; last_used_at: string | null }>;
    };
    if (tokens.length === 0) return { exitCode: 0, output: "No active tokens." };
    const day = (iso: string | null, none: string) => (iso ? iso.slice(0, 10) : none);
    return {
      exitCode: 0,
      output: [
        `${"PREFIX".padEnd(14)} ${"KIND".padEnd(8)} ${"EXPIRES".padEnd(10)} LAST USED`,
        ...tokens.map(
          (t) => `${`${t.prefix}…`.padEnd(14)} ${t.kind.padEnd(8)} ${day(t.expires_at, "never").padEnd(10)} ${day(t.last_used_at, "-")}`,
        ),
      ].join("\n"),
    };
  }

  if (cmd === "logout") {
    if (rest.includes("--all")) {
      const res = await doFetch(`${apiUrl}/v1/auth/logout-all`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ agent_tokens: rest.includes("--agent-tokens") }),
      });
      if (!res.ok) return { exitCode: 1, output: `Sign out everywhere failed (${res.status}): ${await res.text()}` };
      forgetCreds(cfg);
      const { revoked } = (await res.json()) as { revoked: number };
      return {
        exitCode: 0,
        output: `Signed out everywhere: revoked ${revoked} session${revoked === 1 ? "" : "s"} and token${revoked === 1 ? "" : "s"}${rest.includes("--agent-tokens") ? " (agent tokens included)" : "; agent tokens keep working"}.`,
      };
    }
    // Revoke this CLI token server-side; forget it locally either way.
    const res = await rawFetch(`${apiUrl}/v1/auth/logout`, { method: "POST", headers: authHeaders }).catch(() => null);
    forgetCreds(cfg);
    return {
      exitCode: 0,
      output: res?.ok ? `Signed out ${creds.email} (token revoked)` : `Signed out ${creds.email} (local credentials removed)`,
    };
  }

  if (cmd === "usage" || cmd === "whoami") {
    const usageRes = await doFetch(`${apiUrl}/v1/me/usage`, { headers: authHeaders });
    const usage = usageRes.ok ? formatUsage((await usageRes.json()) as UsageReport) : null;
    if (cmd === "usage") {
      return usage
        ? { exitCode: 0, output: usage }
        : { exitCode: 1, output: `Failed to read your usage (${usageRes.status}): ${await usageRes.text()}` };
    }
    const meRes = await doFetch(`${apiUrl}/v1/me`, { headers: authHeaders });
    if (!meRes.ok) return { exitCode: 1, output: `Failed to read your account (${meRes.status})` };
    const me = (await meRes.json()) as { user: { email: string }; actor_type: string };
    const who = `Signed in as ${me.user.email} (${me.actor_type} token) on ${apiUrl}`;
    return { exitCode: 0, output: usage ? `${who}\n${usage}` : who };
  }

  if (cmd === "apps") {
    const res = await doFetch(`${apiUrl}/v1/apps`, { headers: authHeaders });
    if (!res.ok) return { exitCode: 1, output: `Failed to list apps (${res.status})` };
    const data = (await res.json()) as {
      apps: Array<{ slug: string; url: string; visibility: string; state: string; role: string }>;
    };
    if (data.apps.length === 0) {
      return { exitCode: 0, output: "No apps yet. Run `easier deploy` in any folder with an index.html." };
    }
    const lines = data.apps.map(
      (a) => `${a.slug.padEnd(24)} ${a.url.padEnd(36)} ${a.visibility.padEnd(11)} ${a.state.padEnd(12)} (${a.role})`,
    );
    return { exitCode: 0, output: lines.join("\n") };
  }

  if (cmd === "deploy") {
    const nameFlag = flagValue(rest, "--name");
    const targetArg = rest.find((a, i) => !a.startsWith("--") && rest[i - 1] !== "--name") ?? ".";
    const absTarget = resolve(targetArg);
    if (!existsSync(absTarget)) {
      return { exitCode: 1, output: `Path not found: ${absTarget}` };
    }

    const files = collectStaticFiles(absTarget);
    if (Object.keys(files).length === 0) {
      return { exitCode: 1, output: `No deployable files found in ${absTarget}` };
    }

    // Local Varlock secret leak scan before upload (RFC-003 §3)
    const leakLines: string[] = [];
    for (const [rel, content] of Object.entries(files)) {
      if (typeof content !== "string") continue;
      for (const f of scanTextForSecrets(content)) {
        leakLines.push(`  - ${rel}:${f.line} (${f.pattern})`);
      }
    }
    if (leakLines.length > 0) {
      return {
        exitCode: 3,
        output: `Blocked by Varlock scan — hardcoded secrets detected:\n${leakLines.join("\n")}\nMove secrets out of source code before deploying.`,
      };
    }

    // The app: --name, else easier.toml's `name`, else the folder's (or file's) name.
    const manifest = files["easier.toml"];
    const fromManifest = typeof manifest === "string" ? manifestName(manifest) : undefined;
    const appName = nameFlag ?? fromManifest ?? basename(absTarget).replace(/\.[^.]+$/, "");
    const nameSource = nameFlag !== undefined ? "--name" : fromManifest !== undefined ? "easier.toml" : "the folder's name";
    const createRes = await doFetch(`${apiUrl}/v1/apps`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: appName }),
    });
    if (!createRes.ok) {
      return { exitCode: 1, output: `Failed to register app (${createRes.status}): ${failureDetail(await createRes.text())}` };
    }
    const { app, created } = (await createRes.json()) as {
      app: { id: string; slug: string; url: string; visibility: string };
      created?: boolean;
    };
    // A name only easier.toml gave (a copied folder, a cloned repo) never deploys over an app that already exists
    // unless asked to: --name says which app on purpose, --yes accepts easier.toml's, and a folder that deployed this
    // very app before (remembered in the CLI's config dir: same folder, same API, same app id) updates it as usual.
    const folder = statSync(absTarget).isDirectory() ? absTarget : null;
    const deployedHereBefore = folder !== null && folderDeployedTo(cfg, folder, app.id, apiUrl);
    if (created === false && nameSource === "easier.toml" && !deployedHereBefore && !rest.includes("--yes")) {
      return {
        exitCode: 1,
        output: [
          `easier.toml names an existing app ${app.slug}; deploy with --name ${app.slug} to update it.`,
          `(Nothing was deployed: this folder didn't deploy ${app.slug} before. To make a separate app instead, change name in easier.toml or pass --name <new-name>.)`,
        ].join("\n"),
      };
    }
    // An app this deploy just created belongs to this folder even if its first build fails.
    if (folder !== null && created === true) rememberDeployedApp(cfg, folder, app, apiUrl);
    const why = nameSource === "easier.toml" && deployedHereBefore ? " (this folder deployed it before)" : "";
    cfg.onProgress?.(
      `Deploying to ${app.slug}${created === false ? " (an existing app: this replaces its live release)" : created ? " (a new app)" : ""}, named by ${nameSource}${why}…`,
    );

    // /deploy decides what to build: --build asks for a static site's `build` script to run on Easier, else the server
    // reads the manifest (`build = true` in easier.toml asks too) and publishes the files as they are when it doesn't.
    const build = rest.includes("--build");
    const depRes = await doFetch(`${apiUrl}/v1/apps/${app.id}/deploy`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(build ? { files, build: true } : { files }),
    });
    if (!depRes.ok) {
      return {
        exitCode: depRes.status === 422 ? 3 : 1,
        output: `Deploy failed (${depRes.status}): ${failureDetail(await depRes.text())}`,
      };
    }
    const depData = (await depRes.json()) as {
      app: { slug: string; url: string; visibility: string };
      release: { id: string; seq_num: number; file_count: number; runtime_tier?: string };
      build?: BuildState;
      /** Set when the release went out as static files but looks like it was meant to run as a server. */
      warning?: string;
      /** easier.toml keys Easier doesn't know, each ignored (a typo like `[[cron]]` leaves a job unscheduled). */
      manifest_warnings?: string[];
    };
    // Server apps, and static sites with a build script, are built first (202); the previous release stays live until
    // the new one is deployed.
    if (depData.build && depData.build.status !== "succeeded") {
      const tier = depData.release.runtime_tier;
      // A static site with a build script is built, then published (no runtime to deploy to).
      const target = tier === "container" ? "Amazon ECS" : tier === "static" ? "static hosting" : "AWS Lambda";
      cfg.onProgress?.(
        tier === "static"
          ? `Building release #${depData.release.seq_num} (static site)…`
          : `Building release #${depData.release.seq_num} for ${target}…`,
      );
      const outcome = await waitForBuild(
        doFetch,
        `${apiUrl}/v1/apps/${app.id}/status`,
        authHeaders,
        depData.release.id,
        cfg,
        target,
      );
      if (!outcome.ok) {
        return { exitCode: 1, output: `Release #${depData.release.seq_num} is not live. ${outcome.message}` };
      }
    }

    if (folder !== null) rememberDeployedApp(cfg, folder, app, apiUrl);
    return {
      exitCode: 0,
      output: [
        `Deployed ${depData.app.slug} (release #${depData.release.seq_num}, ${depData.release.file_count} files)`,
        `Live (${depData.app.visibility}): ${depData.app.url}`,
        `Share it: easier share ${depData.app.slug} colleague@acme.com   or   easier share ${depData.app.slug} --org`,
        ...(depData.warning ? [`Warning: ${toPlainText(depData.warning)}`] : []),
        ...(depData.manifest_warnings ?? []).map((w) => `Warning: ${toPlainText(w)}`),
      ].join("\n"),
    };
  }

  if (cmd === "share") {
    const appSlug = rest[0];
    if (!appSlug) return { exitCode: 1, output: "Usage: easier share <app> <email>|--org|--public|--private" };

    const body: Record<string, unknown> = {};
    if (rest.includes("--org")) body["visibility"] = "org";
    else if (rest.includes("--public")) body["visibility"] = "public";
    else if (rest.includes("--private") || rest.includes("--restricted")) body["visibility"] = "restricted";
    else {
      const email = rest[1];
      const role = (flagValue(rest, "--role") ?? "user") as "user" | "editor";
      if (!email || !email.includes("@")) {
        return { exitCode: 1, output: "Provide an email or one of --org / --public / --private" };
      }
      body["grant"] = { email, role };
    }

    const res = await doFetch(`${apiUrl}/v1/apps/${encodeURIComponent(appSlug)}/shares`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify(body),
    });
    if (!res.ok) return { exitCode: 1, output: `Share failed (${res.status}): ${failureDetail(await res.text())}` };
    const updated = (await res.json()) as { visibility: string; acl_epoch: number; grants: Array<{ principal_id: string; role: string }> };
    return {
      exitCode: 0,
      output: `Updated sharing for ${appSlug} (visibility=${updated.visibility}, acl_epoch=${updated.acl_epoch}, grants=${updated.grants.length})`,
    };
  }

  if (cmd === "unshare") {
    const [appSlug, email] = rest;
    if (!appSlug || !email) return { exitCode: 1, output: "Usage: easier unshare <app> <email>" };
    const res = await doFetch(`${apiUrl}/v1/apps/${encodeURIComponent(appSlug)}/shares`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ remove_email: email }),
    });
    if (!res.ok) return { exitCode: 1, output: `Unshare failed (${res.status}): ${await res.text()}` };
    return { exitCode: 0, output: `Revoked ${email} from ${appSlug} (propagated to IAP immediately)` };
  }

  if (cmd === "logs") {
    const appSlug = rest[0];
    if (!appSlug) return { exitCode: 1, output: "Usage: easier logs <app>" };
    const res = await doFetch(`${apiUrl}/v1/apps/${encodeURIComponent(appSlug)}/logs`, {
      headers: authHeaders,
    });
    if (!res.ok) return { exitCode: 1, output: `Failed to fetch logs (${res.status}): ${await res.text()}` };
    const data = (await res.json()) as {
      logs: Array<{ created_at: string; event_type: string; actor_email: string; message: string }>;
    };
    if (data.logs.length === 0) return { exitCode: 0, output: "No logs yet." };
    return {
      exitCode: 0,
      output: data.logs
        .map((l) => `${l.created_at}  [${l.event_type}]  (${l.actor_email})  ${l.message}`)
        .join("\n"),
    };
  }

  if (cmd === "env" && rest[0] === "set") {
    const appSlug = rest[1];
    const kv = rest[2];
    if (!appSlug || !kv || !kv.includes("=")) {
      return { exitCode: 1, output: "Usage: easier env set <app> KEY=VALUE" };
    }
    const eq = kv.indexOf("=");
    const key = kv.slice(0, eq).trim();
    const val = kv.slice(eq + 1);
    const res = await doFetch(`${apiUrl}/v1/apps/${encodeURIComponent(appSlug)}/secrets`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ secrets: { [key]: val } }),
    });
    if (!res.ok) return { exitCode: 1, output: `Failed to set secret (${res.status}): ${await res.text()}` };
    return { exitCode: 0, output: `Stored ${key} in Data Plane secrets for ${appSlug} (runtime log redaction active)` };
  }

  if (cmd === "rollback") {
    const appSlug = rest[0];
    const releaseId = rest[1];
    if (!appSlug) return { exitCode: 1, output: "Usage: easier rollback <app> [release_id]" };
    const res = await doFetch(`${apiUrl}/v1/apps/${encodeURIComponent(appSlug)}/rollback`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(releaseId ? { release_id: releaseId } : {}),
    });
    if (!res.ok) return { exitCode: 1, output: `Rollback failed (${res.status}): ${await res.text()}` };
    const data = (await res.json()) as {
      app: { id: string; slug: string; url: string };
      release: { id: string; seq_num: number };
      rollback?: { status: string };
    };
    const done = `Rolled back ${data.app.slug} to release #${data.release.seq_num}: ${data.app.url}`;
    if (data.rollback?.status !== "pending") return { exitCode: 0, output: done };
    // Container apps (a database, Streamlit or Gradio): the release goes live once its task is running.
    cfg.onProgress?.(`Rolling back ${data.app.slug} to release #${data.release.seq_num}; starting it…`);
    const outcome = await waitForRollback(
      doFetch,
      `${apiUrl}/v1/apps/${encodeURIComponent(data.app.id)}/status`,
      authHeaders,
      data.release,
      cfg,
    );
    if (!outcome.ok) {
      return { exitCode: 1, output: `Release #${data.release.seq_num} is not live. ${outcome.message}` };
    }
    return { exitCode: 0, output: done };
  }

  if (cmd === "always-on") {
    const [appSlug, value] = rest;
    if (!appSlug || (value !== undefined && value !== "on" && value !== "off")) {
      return { exitCode: 1, output: ALWAYS_ON_USAGE };
    }
    const appUrl = `${apiUrl}/v1/apps/${encodeURIComponent(appSlug)}`;
    if (value === undefined) {
      const res = await doFetch(`${appUrl}/status`, { headers: authHeaders });
      if (!res.ok) return { exitCode: 1, output: `Failed to read ${appSlug} (${res.status}): ${await res.text()}` };
      const { app } = (await res.json()) as { app: { slug: string; runtime_tier?: string; always_on?: number | boolean } };
      if (app.runtime_tier !== "container") return { exitCode: 0, output: neverSleeps(app.slug) };
      return { exitCode: 0, output: alwaysOnMessage(app.slug, !!app.always_on) };
    }
    const res = await doFetch(`${appUrl}/always-on`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ always_on: value === "on" }),
    });
    if (!res.ok) {
      return { exitCode: 1, output: `Always on failed (${res.status}): ${alwaysOnRefusal(await res.text())}` };
    }
    // Turning it off succeeds for any app; one that isn't a container never slept.
    const { app } = (await res.json()) as { app: { slug: string; runtime_tier?: string } };
    if (app.runtime_tier !== "container") return { exitCode: 0, output: neverSleeps(app.slug) };
    return { exitCode: 0, output: alwaysOnMessage(app.slug, value === "on") };
  }

  if (cmd === "quarantine" || cmd === "resume") {
    const appSlug = rest[0];
    if (!appSlug) return { exitCode: 1, output: `Usage: easier ${cmd} <app>` };
    const res = await doFetch(`${apiUrl}/v1/apps/${encodeURIComponent(appSlug)}/${cmd}`, {
      method: "POST",
      headers: authHeaders,
    });
    if (!res.ok) return { exitCode: 1, output: `${cmd} failed (${res.status}): ${await res.text()}` };
    return { exitCode: 0, output: `App ${appSlug} is now ${cmd === "quarantine" ? "quarantined" : "active"}` };
  }

  return {
    exitCode: 1,
    output: `Unknown command '${cmd}'.\n\n${formatHelp()}`,
  };
}

if (import.meta.main) {
  const res = await runCli(process.argv.slice(2));
  console.log(res.output);
  process.exit(res.exitCode);
}
