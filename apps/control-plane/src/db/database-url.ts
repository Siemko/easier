/**
 * The control plane's database URL from the environment: `DATABASE_URL`, with `PGPASSWORD` as its password when the
 * URL carries none. On RDS the task definition has the URL without a password and ECS injects `PGPASSWORD` from
 * Secrets Manager (docs/operations/database.md), so the password is never in the task definition. Percent-encoded:
 * any character is safe. Aurora's URL still has its password inside and is used as it is.
 *
 * Returns undefined without a `DATABASE_URL` (SQLite). Everything that opens the database (the control plane,
 * scripts/ops) reads it through here.
 */
export function databaseUrlFromEnv(
  env: Record<string, string | undefined> = process.env,
  warn: (message: string) => void = console.warn,
): string | undefined {
  const url = env["DATABASE_URL"];
  if (!url) return undefined;
  const password = env["PGPASSWORD"];
  if (!password) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Nothing of the value: it may hold a password.
    warn("[db] DATABASE_URL is not a URL, so PGPASSWORD wasn't put into it; passing it to the driver as it is");
    return url;
  }
  if (parsed.password) return url;
  parsed.password = encodeURIComponent(password);
  return parsed.href;
}
