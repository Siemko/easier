// Everything the harness writes out (transcripts, results.json, the summary, the log, issues) is public on a public
// repository. The agent runs Bash as the runner's user, so it CAN read the MCP server's config and its environment
// (/proc/<pid>/environ) and print the Easier token, and it has the Anthropic key in its own environment: redact the
// known values and anything shaped like a token, wherever output leaves the process. Redact before truncating: a
// token cut in half no longer matches its pattern.

/**
 * Token shapes: Easier (`eas_` + hex; 12+ hex so a cut-off token still matches), Anthropic (`sk-ant-…`), GitHub
 * (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), AWS access key ids (`AKIA…`, `ASIA…`).
 */
export const SECRET_PATTERNS: readonly RegExp[] = [
  /eas_[0-9a-f]{12,}/g,
  /sk-ant-[\w-]+/g,
  /gh[pousr]_\w+/g,
  /github_pat_\w+/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
];

export const REDACTED = "[REDACTED]";

/** The longest failure detail kept (a build error quoted in full could make `gh issue create` fail). */
export const DETAIL_MAX = 4000;

/** Any run of this many characters copied from a known secret is redacted (a secret cut by a truncation). */
export const FRAGMENT_MIN = 16;

/** Where in `text` a ≥ FRAGMENT_MIN-character piece of `secret` appears, as merged [start, end) ranges. */
function fragmentRanges(text: string, secret: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const seen = new Set<string>();
  for (let i = 0; i + FRAGMENT_MIN <= secret.length; i++) {
    const window = secret.slice(i, i + FRAGMENT_MIN);
    if (seen.has(window)) continue;
    seen.add(window);
    for (let at = text.indexOf(window); at >= 0; at = text.indexOf(window, at + 1)) ranges.push([at, at + FRAGMENT_MIN]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const r of ranges) {
    const last = merged.at(-1);
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

/**
 * `text` with every known secret (≥ 8 characters), every ≥ 16-character piece of one, and every token-shaped string
 * replaced.
 */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) if (s.length >= 8) out = out.replaceAll(s, REDACTED);
  for (const s of secrets) {
    if (s.length < FRAGMENT_MIN) continue;
    const ranges = fragmentRanges(out, s);
    for (let i = ranges.length - 1; i >= 0; i--) out = out.slice(0, ranges[i]![0]) + REDACTED + out.slice(ranges[i]![1]);
  }
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED);
  return out;
}

/** The secret values this process knows of (exact matches, on top of the patterns). */
export function knownSecrets(env: Record<string, string | undefined> = process.env): string[] {
  return ["EASIER_EVAL_TOKEN", "ANTHROPIC_API_KEY", "GH_TOKEN", "GITHUB_TOKEN"]
    .map((k) => env[k] ?? "")
    .filter((v) => v.length >= 8);
}

/**
 * Agent-influenced text made inert for GitHub markdown (issue bodies, the job summary): `@name` mentions and `#123`
 * references are broken with a zero-width space, so they notify nobody and link nothing.
 */
export function neutralize(text: string): string {
  return text.replace(/@/g, "@​").replace(/#(?=\d)/g, "#​");
}

/** A fenced block `text` can't close: the fence is one backtick longer than the longest run of backticks in it. */
export function fenced(text: string, info = "text"): string {
  const body = neutralize(text);
  const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${info}\n${body}\n${fence}`;
}

/** An inline code span `text` can't close, on one line (for table cells and list items). */
export function codeSpan(text: string): string {
  const body = neutralize(text).replace(/\s*[\r\n]+\s*/g, " ");
  if (body.length === 0) return "";
  const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  // A span that starts or ends with a backtick needs a space against the fence (CommonMark strips one).
  const pad = body.startsWith("`") || body.endsWith("`") ? " " : "";
  return `${ticks}${pad}${body}${pad}${ticks}`;
}
