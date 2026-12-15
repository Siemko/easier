// Everything the harness writes out (transcripts, results.json, the summary, the log, issues) is public on a public
// repository. The agent runs Bash as the runner's user, so it CAN read the MCP server's config and its environment
// (/proc/<pid>/environ) and print the Easier token, and it has the Anthropic key in its own environment: redact the
// known values and anything shaped like a token, wherever output leaves the process.

/** Token shapes: Easier (`eas_` + hex), Anthropic (`sk-ant-…`), GitHub (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`). */
export const SECRET_PATTERNS: readonly RegExp[] = [
  /eas_[0-9a-f]{40,}/g,
  /sk-ant-[\w-]+/g,
  /gh[pousr]_\w+/g,
  /github_pat_\w+/g,
];

export const REDACTED = "[REDACTED]";

/** `text` with every known secret (≥ 8 characters) and every token-shaped string replaced. */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) if (s.length >= 8) out = out.replaceAll(s, REDACTED);
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED);
  return out;
}

/** The secret values this process knows of (exact matches, on top of the patterns). */
export function knownSecrets(env: Record<string, string | undefined> = process.env): string[] {
  return ["EASIER_EVAL_TOKEN", "ANTHROPIC_API_KEY", "GH_TOKEN", "GITHUB_TOKEN"]
    .map((k) => env[k] ?? "")
    .filter((v) => v.length >= 8);
}
