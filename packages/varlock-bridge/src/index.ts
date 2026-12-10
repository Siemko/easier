export interface EnvSchemaEntry {
  readonly key: string;
  readonly type: string;
  readonly sensitive: boolean;
  readonly required: boolean;
  readonly buildArg: boolean;
  readonly connector?: string;
  readonly defaultValue?: string;
  readonly description?: string;
}

export interface ParsedEnvSchema {
  readonly defaultSensitive: boolean;
  readonly defaultRequired: boolean;
  readonly entries: readonly EnvSchemaEntry[];
}

/**
 * Lightweight `@env-spec` / Varlock `.env.schema` parser for AI-safe metadata extraction.
 * Never returns plaintext secrets from runtime environments—only schema declarations.
 */
export function parseEnvSchema(source: string): ParsedEnvSchema {
  let defaultSensitive = true;
  let defaultRequired = false;
  const entries: EnvSchemaEntry[] = [];

  let pendingDecorators: Record<string, string> = {};
  let pendingDescription: string[] = [];
  let inHeader = true;

  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      pendingDecorators = {};
      pendingDescription = [];
      continue;
    }

    if (line === "# ---") {
      inHeader = false;
      pendingDecorators = {};
      pendingDescription = [];
      continue;
    }

    if (line.startsWith("#")) {
      const comment = line.slice(1).trim();
      const matches = [...comment.matchAll(/@([A-Za-z0-9_]+)(?:=([^\s]+))?/g)];
      if (matches.length > 0) {
        for (const match of matches) {
          const name = match[1];
          const val = match[2] ?? "true";
          if (!name) continue;
          if (inHeader && name === "defaultSensitive") {
            defaultSensitive = val === "true";
          } else if (inHeader && name === "defaultRequired") {
            defaultRequired = val === "true";
          } else {
            pendingDecorators[name] = val;
          }
        }
      } else if (!inHeader) {
        pendingDescription.push(comment);
      }
      continue;
    }

    inHeader = false;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;

    const key = line.slice(0, eqIndex).trim();
    const rawVal = line.slice(eqIndex + 1).trim();
    const unquoted =
      (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'"))
        ? rawVal.slice(1, -1)
        : rawVal;

    const sensitive =
      pendingDecorators["sensitive"] !== undefined
        ? pendingDecorators["sensitive"] === "true"
        : defaultSensitive;
    const required =
      pendingDecorators["required"] !== undefined
        ? pendingDecorators["required"] === "true"
        : defaultRequired;

    entries.push({
      key,
      type: pendingDecorators["type"] ?? "string",
      sensitive,
      required,
      buildArg: pendingDecorators["buildArg"] === "true" && !sensitive,
      connector: pendingDecorators["connector"],
      defaultValue: unquoted.length > 0 && !sensitive ? unquoted : undefined,
      description: pendingDescription.length > 0 ? pendingDescription.join(" ") : undefined,
    });

    pendingDecorators = {};
    pendingDescription = [];
  }

  return { defaultSensitive, defaultRequired, entries };
}

const SECRET_PATTERNS: ReadonlyArray<{ readonly name: string; readonly regex: RegExp }> = [
  { name: "AWS_ACCESS_KEY_ID", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "STRIPE_LIVE_KEY", regex: /\bsk_live_[0-9A-Za-z]{16,}\b/g },
  { name: "OPENAI_KEY", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { name: "GITHUB_TOKEN", regex: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{30,}\b/g },
  { name: "GITHUB_PAT", regex: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g },
  { name: "SLACK_TOKEN", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "GOOGLE_API_KEY", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "SENDGRID_KEY", regex: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g },
  { name: "DB_URL_PASSWORD", regex: /\bpostgres(?:ql)?:\/\/[^:\s]+:[^@\s]{6,}@/gi },
  { name: "PEM_PRIVATE_KEY", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
];

export interface SecretFinding {
  readonly pattern: string;
  readonly line: number;
}

export function scanTextForSecrets(text: string): readonly SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    for (const rule of SECRET_PATTERNS) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(line)) {
        findings.push({ pattern: rule.name, line: i + 1 });
      }
    }
  }
  return findings;
}
