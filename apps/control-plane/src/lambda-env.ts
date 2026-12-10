import { DomainError } from "./errors.ts";

const LAMBDA_ENV_KEY = /^[A-Za-z][A-Za-z0-9_]+$/;
/** Lambda's limit on the environment, measured like Lambda does: the serialized variables map. */
export const LAMBDA_ENV_LIMIT_BYTES = 4 * 1024;
/** Comma-separated names of the secret variables; the runtime shim redacts their values from the app's logs. */
export const REDACT_KEYS_VAR = "EASIER_REDACT_KEYS";

const PLATFORM_KEYS = new Set(["PORT", "EASIER_APP_ID", REDACT_KEYS_VAR]);

/** Keys Lambda reserves or the platform sets; the Lambda Web Adapter's own AWS_LWA_* settings stay configurable. */
function isReservedKey(key: string): boolean {
  if (key.startsWith("AWS_LWA_")) return false;
  return key.startsWith("AWS_") || key.startsWith("LAMBDA_") || PLATFORM_KEYS.has(key);
}

export function lambdaEnvironmentSize(vars: Readonly<Record<string, string>>): number {
  return Buffer.byteLength(JSON.stringify(vars));
}

/**
 * The function's environment: config, then secrets (secrets win), then the platform's values, mirroring the IAP's
 * local runtime. Keys Lambda would reject are skipped. The Lambda Web Adapter forwards requests to $PORT.
 * Throws 413 `lambda_environment_too_large` (a fixed message, never values) when it would exceed Lambda's limit.
 */
export function lambdaEnvironment(
  appId: string,
  config: Readonly<Record<string, string>>,
  secrets: Readonly<Record<string, string>>,
): Record<string, string> {
  const vars: Record<string, string> = {};
  const secretKeys = new Set<string>();
  for (const [source, isSecret] of [
    [config, false],
    [secrets, true],
  ] as const) {
    for (const [key, value] of Object.entries(source)) {
      if (!LAMBDA_ENV_KEY.test(key) || isReservedKey(key)) continue;
      vars[key] = value;
      if (isSecret) secretKeys.add(key);
      else secretKeys.delete(key);
    }
  }
  vars["PORT"] = "8080";
  vars["EASIER_APP_ID"] = appId;
  if (secretKeys.size > 0) vars[REDACT_KEYS_VAR] = [...secretKeys].sort().join(",");
  const size = lambdaEnvironmentSize(vars);
  if (size > LAMBDA_ENV_LIMIT_BYTES) {
    throw new DomainError(
      "lambda_environment_too_large",
      413,
      `Config and secrets would take ${size} bytes, but AWS Lambda allows at most 4 KB of environment variables`,
      { size_bytes: size, limit_bytes: LAMBDA_ENV_LIMIT_BYTES },
    );
  }
  return vars;
}

/** Where a container app's data lives (its EFS access point, mounted at /data) and the shim's writer lock. */
export const CONTAINER_DATA_ENV = {
  EASIER_DATA_DIR: "/data",
  EASIER_DB_PATH: "/data/app.db",
  EASIER_WRITER_LOCK: "/data/.easier/writer.lock",
} as const;

/**
 * A container app's environment: the same rules (and 4 KB limit) as on Lambda, plus where its data lives. The writer
 * lock's tuning comes from the control plane's configuration, never from the app's own config.
 */
export function containerEnvironment(
  appId: string,
  config: Readonly<Record<string, string>>,
  secrets: Readonly<Record<string, string>>,
  writerLock: { readonly stallSeconds?: number; readonly timeoutSeconds?: number } = {},
): Record<string, string> {
  const vars = lambdaEnvironment(appId, config, secrets);
  for (const key of Object.keys(vars)) if (key.startsWith("EASIER_WRITER_LOCK")) delete vars[key];
  Object.assign(vars, CONTAINER_DATA_ENV);
  if (writerLock.stallSeconds) vars["EASIER_WRITER_LOCK_STALL"] = String(writerLock.stallSeconds);
  if (writerLock.timeoutSeconds) vars["EASIER_WRITER_LOCK_TIMEOUT"] = String(writerLock.timeoutSeconds);
  return vars;
}

/**
 * The end of a log for an app's editors: every form of the app's secrets redacted (the whole text first, so a cut can't
 * split a secret), each line and the whole capped, the newest lines kept.
 */
export function redactedLogTail(
  lines: readonly string[],
  secrets: readonly string[],
  limits: { readonly lines: number; readonly lineChars: number; readonly bytes: number },
): string {
  const text = redactSecrets(lines.slice(-limits.lines).join("\n"), secrets)
    .split("\n")
    .map((l) => l.slice(0, limits.lineChars))
    .join("\n");
  const bytes = Buffer.from(text);
  return bytes.byteLength <= limits.bytes
    ? text
    : bytes
        .subarray(bytes.byteLength - limits.bytes)
        .toString()
        .replace(/^[^\n]*\n/, "");
}

/** Every form a secret value can take in error text: raw, JSON-escaped, base64, and each line of multi-line values. */
function secretForms(secret: string): string[] {
  const forms = new Set([secret, JSON.stringify(secret).slice(1, -1), Buffer.from(secret).toString("base64")]);
  for (const line of secret.split(/\r?\n/)) if (line.trim().length >= 8) forms.add(line.trim());
  return [...forms].filter((f) => f.length >= 4).sort((a, b) => b.length - a.length);
}

/** Removes every form of every secret from `text`. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) for (const form of secretForms(secret)) out = out.split(form).join("***");
  return out;
}

/** Error text from AWS is shown to users and audited; make sure no secret value can ride along. */
export function redact(text: string, secrets: readonly string[]): string {
  return redactSecrets(text, secrets).slice(0, 500);
}
