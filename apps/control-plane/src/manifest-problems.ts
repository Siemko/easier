/**
 * easier.toml problems in plain words, for people and agents (issue #75): which field, what's wrong, and what it takes,
 * instead of the schema's raw dump. Also the keys a manifest has that Easier doesn't know (ignored, so a typo like
 * `[[cron]]` would otherwise leave a job silently unscheduled).
 */
import { ParseResult } from "effect";

/** The schema's message for a webhook or cron path that can't be used: "Expected a path that <problem>, actual …". */
const GATE_PATH_ISSUE = /^Expected a path that (.*), actual /s;

/** What a webhook's or cron's path takes: the proxy matches it exactly (the form is checked in packages/schema). */
const PATH_RULE =
  'A webhook or cron path starts with /, uses only ASCII letters, digits and - . _ ~ / (e.g. "/hooks/github"), and has no // and no . or .. segment; a trailing / is allowed and then part of the path (requests must use it).';

/**
 * The start of the schema's message for two gate paths the proxy can't tell apart (`gatePathCollisions`: spelled
 * differently, or one a webhook's and one a cron's): the message says what to do, with no need for the path rules.
 */
const GATE_PATH_COLLISION = /^(differs only in|is also the path of) /;

/** What each field takes, by its path with list indexes as `[]` (`crons[].path`). */
const FIELD_HELP: Readonly<Record<string, string>> = {
  name: 'the app\'s name, a string (e.g. name = "team-board")',
  env: "the environment's name, a string",
  runtime: 'one of "auto" (the default), "static", "serverless" or "container"',
  build: "true or false: whether a static site's package.json build script runs on Easier before it is published",
  static: "a table: [static]",
  "static.output": 'the folder a build publishes, inside the project (e.g. output = "dist")',
  "static.spa_fallback": "true or false",
  resources: "a table: [resources]",
  "resources.memory":
    '"512mb" (the default), "1gb" or "2gb" (a serverless app also takes "128mb" or "256mb")',
  "resources.idle_timeout": 'a duration, a string (e.g. "15m")',
  "resources.warm_schedule": "a string",
  "resources.timezone": 'an IANA time zone, a string (e.g. "Europe/Warsaw")',
  storage: "a table: [storage]",
  "storage.database": 'one of "none", "sqlite" or "postgres"',
  "storage.files": "true or false",
  connectors: 'a table of name = { use = "<connector>", reason = "…" }',
  crons: "a list of tables, one [[crons]] (double brackets) per job, each with name, schedule and path",
  "crons[]": "a table with name, schedule and path (and optionally timezone)",
  "crons[].name": 'the job\'s name, unique in the app (e.g. name = "daily-digest")',
  "crons[].schedule":
    'when it runs: a 5-field cron like "0 7 * * *" (07:00 every day), "cron(0 9 ? * MON *)", "rate(1 hour)" or "@daily"',
  "crons[].timezone": 'optional: the IANA time zone the schedule is in (e.g. "Europe/Warsaw"; default UTC)',
  "crons[].path": 'the path on the app Easier POSTs to when the job runs (e.g. path = "/cron/digest")',
  webhooks: "a list of tables, one [[webhooks]] (double brackets) per path",
  "webhooks[]": "a table with path and methods (and optionally verify)",
  "webhooks[].path": 'the path opened to callers that don\'t sign in (e.g. path = "/hooks/github")',
  "webhooks[].methods": 'a list of "GET", "POST", "PUT", "PATCH" or "DELETE" (e.g. methods = ["POST"])',
  "webhooks[].methods[]": 'one of "GET", "POST", "PUT", "PATCH" or "DELETE"',
  "webhooks[].verify":
    'how Easier checks a request\'s signature: { type = "hmac-sha256", header = "X-Hub-Signature-256", secret_env = "WEBHOOK_SECRET", prefix = "sha256=" } or { type = "slack-signing", secret_env = "SLACK_SIGNING_SECRET" }',
  "webhooks[].verify.type": '"hmac-sha256" or "slack-signing"',
  "webhooks[].verify.header": "the request header carrying the signature, a string",
  "webhooks[].verify.secret_env": "the name of the app secret holding the signing key, a string",
  "webhooks[].verify.prefix": 'what the signature starts with, a string (e.g. "sha256=")',
};

/** `["crons", 0, "path"]` → `crons[0].path`. */
function pathLabel(path: readonly PropertyKey[]): string {
  return path.reduce<string>(
    (out, part) => (typeof part === "number" ? `${out}[${part}]` : out ? `${out}.${String(part)}` : String(part)),
    "",
  );
}

/** `["crons", 0, "path"]` → `crons[].path`, the key of `FIELD_HELP`. */
function helpKey(path: readonly PropertyKey[]): string {
  return path.reduce<string>(
    (out, part) => (typeof part === "number" ? `${out}[]` : out ? `${out}.${String(part)}` : String(part)),
    "",
  );
}

/** The value a type issue was given (`… actual "4gb"` → `"4gb"`), shortened. */
function actualOf(message: string): string | null {
  const match = /actual (.*)$/s.exec(message);
  if (!match) return null;
  const actual = match[1]!;
  return actual.length > 60 ? `${actual.slice(0, 57)}…` : actual;
}

/**
 * One line per field that is wrong: "crons[0].path is missing: the path on the app Easier POSTs to …". A field's
 * alternatives (each literal it could have been) make one line, and an optional table's "Expected undefined" is dropped
 * when a field inside it says what is actually wrong.
 */
export function manifestProblems(error: ParseResult.ParseError): string[] {
  const issues = ParseResult.ArrayFormatter.formatErrorSync(error);
  const byPath = new Map<
    string,
    { path: readonly PropertyKey[]; missing: boolean; actual: string | null; onlyUndefined: boolean; pathProblem: string | null }
  >();
  for (const issue of issues) {
    const label = pathLabel(issue.path);
    const seen = byPath.get(label);
    const isUndefinedBranch = issue.message.startsWith("Expected undefined");
    const entry = seen ?? { path: issue.path, missing: false, actual: null, onlyUndefined: true, pathProblem: null };
    if (issue._tag === "Missing") entry.missing = true;
    // A webhook's or cron's path the IAP couldn't match (packages/schema `gatePathProblem`): say why.
    entry.pathProblem ??= GATE_PATH_ISSUE.exec(issue.message)?.[1] ?? null;
    entry.actual ??= actualOf(issue.message);
    if (!isUndefinedBranch) entry.onlyUndefined = false;
    byPath.set(label, entry);
  }
  const labels = [...byPath.keys()];
  const lines: string[] = [];
  for (const [label, entry] of byPath) {
    // A table's "Expected undefined" (its optional branch) is noise when a field inside it has the real problem.
    if (entry.onlyUndefined && labels.some((other) => other !== label && (other.startsWith(`${label}.`) || other.startsWith(`${label}[`)))) {
      continue;
    }
    const help = FIELD_HELP[helpKey(entry.path)];
    const where = label || "easier.toml";
    const what = entry.missing ? "is missing" : entry.actual !== null ? `is ${entry.actual}` : "isn't valid";
    if (entry.pathProblem !== null) {
      const rule = GATE_PATH_COLLISION.test(entry.pathProblem) ? "" : ` ${PATH_RULE}`;
      lines.push(`${where} ${what}; it ${entry.pathProblem}.${rule}`);
      continue;
    }
    lines.push(help ? `${where} ${what}; it takes ${help}.` : `${where} ${what}.`);
  }
  return lines;
}

/** Where agents and people find the whole format. */
export const MANIFEST_REFERENCE_HINT =
  "The easier.toml reference: the MCP tool get_manifest_reference, or https://github.com/Siemko/easier/blob/main/docs/manifest.md.";

const KNOWN: Readonly<Record<string, readonly string[]>> = {
  "": ["name", "env", "runtime", "resources", "storage", "build", "static", "connectors", "webhooks", "crons", "security"],
  security: ["allow_cross_site_requests"],
  resources: ["memory", "idle_timeout", "warm_schedule", "timezone"],
  storage: ["database", "files"],
  static: ["spa_fallback", "output"],
  "crons[]": ["name", "schedule", "timezone", "path"],
  "webhooks[]": ["path", "methods", "verify"],
  "webhooks[].verify": ["type", "header", "secret_env", "prefix"],
  "connectors.*": ["use", "reason"],
};

/** Common words for a key Easier knows under another name (the first whose key is known where it's used wins). */
const ALIASES: readonly (readonly [string, string])[] = [
  ["cron", "crons"],
  ["cron", "schedule"],
  ["jobs", "crons"],
  ["job", "crons"],
  ["schedules", "crons"],
  ["scheduled", "crons"],
  ["tasks", "crons"],
  ["webhook", "webhooks"],
  ["hooks", "webhooks"],
  ["tz", "timezone"],
  ["time_zone", "timezone"],
  ["url", "path"],
  ["endpoint", "path"],
  ["route", "path"],
  ["method", "methods"],
];

/** The key a misspelled one most likely meant (an alias, or one or two letters off), or null. */
function closest(key: string, known: readonly string[]): string | null {
  const alias = ALIASES.find(([from, to]) => from === key.toLowerCase() && known.includes(to));
  if (alias) return alias[1];
  // Two letters off is too loose for a short key (`ram` isn't `name`).
  const limit = key.length <= 4 ? 1 : 2;
  let best: { key: string; distance: number } | null = null;
  for (const candidate of known) {
    const distance = editDistance(key.toLowerCase(), candidate);
    if (distance <= limit && (!best || distance < best.distance)) best = { key: candidate, distance };
  }
  return best?.key ?? null;
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length]!;
}

const isTable = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Keys in a parsed easier.toml that Easier doesn't read, each as a sentence: "`cron` isn't an easier.toml key, so it was
 * ignored; did you mean [[crons]]?". Empty when there are none (or the manifest isn't a table).
 */
export function unknownManifestKeys(manifest: unknown): string[] {
  if (!isTable(manifest)) return [];
  const out: string[] = [];
  const check = (table: Record<string, unknown>, scope: string, label: string) => {
    const known = KNOWN[scope] ?? [];
    for (const key of Object.keys(table)) {
      if (known.includes(key)) continue;
      const guess = closest(key, known);
      const meant = guess
        ? scope === "" && (guess === "crons" || guess === "webhooks")
          ? `[[${guess}]]`
          : `\`${guess}\``
        : null;
      out.push(
        `\`${label ? `${label}.` : ""}${key}\` isn't an easier.toml key, so it was ignored${meant ? `; did you mean ${meant}?` : "."}`,
      );
    }
  };
  check(manifest, "", "");
  for (const scope of ["resources", "storage", "static", "security"] as const) {
    const table = manifest[scope];
    if (isTable(table)) check(table, scope, scope);
  }
  for (const scope of ["crons", "webhooks"] as const) {
    const list = manifest[scope];
    if (!Array.isArray(list)) continue;
    list.forEach((item, i) => {
      if (!isTable(item)) return;
      check(item, `${scope}[]`, `${scope}[${i}]`);
      if (scope === "webhooks" && isTable(item["verify"])) {
        check(item["verify"], "webhooks[].verify", `webhooks[${i}].verify`);
      }
    });
  }
  const connectors = manifest["connectors"];
  if (isTable(connectors)) {
    for (const [name, binding] of Object.entries(connectors)) {
      if (isTable(binding)) check(binding, "connectors.*", `connectors.${name}`);
    }
  }
  return out;
}
