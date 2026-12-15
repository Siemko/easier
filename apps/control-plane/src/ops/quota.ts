import { formatQuantity, PLANS, QUOTA_LIMITS, validateOverrides, type QuotaLimit, type QuotaOverrides } from "../plans.ts";
import type { ControlPlaneStore } from "../store/index.ts";

export type QuotaArgs =
  | { readonly action: "plans" }
  | { readonly action: "show"; readonly account: string }
  | {
      readonly action: "change";
      readonly account: string;
      /** A new plan. */
      readonly plan?: string;
      /** Overrides to set (limit → max). */
      readonly set: QuotaOverrides;
      /** Overrides to remove (the plan's value applies again). */
      readonly clear: readonly QuotaLimit[];
      readonly clearAll: boolean;
      /** Who is doing this, and why (both recorded in the account's audit log). */
      readonly operator: string;
      readonly reason: string;
    };

const USAGE = [
  "Usage: bun scripts/ops/quota.ts --plans",
  "       bun scripts/ops/quota.ts --account <email> [--show]",
  "       bun scripts/ops/quota.ts --account <email> [--plan <plan>] [--set <limit>=<max> …] [--clear <limit> …]",
  "                                [--clear-all] --operator <email> --reason <text>",
  `Limits: ${QUOTA_LIMITS.join(", ")} (storage_bytes in bytes).`,
  "Env: DATABASE_URL (the control plane's database), or EASIER_DEV_DIR for a local SQLite control plane.",
].join("\n");

export function parseQuotaArgs(argv: readonly string[]): QuotaArgs | string {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length && !argv[i + 1]!.startsWith("--") ? argv[i + 1] : undefined;
  };
  const values = (flag: string) =>
    argv.flatMap((a, i) => (a === flag && i + 1 < argv.length && !argv[i + 1]!.startsWith("--") ? [argv[i + 1]!] : []));
  if (argv.includes("--plans")) return { action: "plans" };
  const account = value("--account");
  if (!account || !account.includes("@")) return USAGE;
  const plan = value("--plan");
  const setPairs = values("--set");
  const clear = values("--clear");
  const clearAll = argv.includes("--clear-all");
  if (!plan && setPairs.length === 0 && clear.length === 0 && !clearAll) return { action: "show", account };

  const raw: Record<string, number> = {};
  for (const pair of setPairs) {
    const m = /^([a-z_]+)=(\d+)$/.exec(pair);
    if (!m) return `--set expects <limit>=<whole number>, got '${pair}'\n${USAGE}`;
    raw[m[1]!] = Number(m[2]);
  }
  const set = validateOverrides(raw);
  if (typeof set === "string") return `${set}\n${USAGE}`;
  for (const limit of clear) {
    if (!(QUOTA_LIMITS as readonly string[]).includes(limit)) return `unknown limit '${limit}'\n${USAGE}`;
  }
  if (plan && !Object.hasOwn(PLANS, plan)) return `unknown plan '${plan}' (one of ${Object.keys(PLANS).join(", ")})`;
  const operator = value("--operator") ?? "";
  if (!/^[^@\s]+@[^@\s]+$/.test(operator)) return `--operator <email> is required\n${USAGE}`;
  const reason = value("--reason")?.trim() ?? "";
  if (!reason) return `--reason <text> is required (it goes into the audit log)\n${USAGE}`;
  return { action: "change", account, plan, set, clear: clear as QuotaLimit[], clearAll, operator, reason };
}

function describePlans(): string {
  const lines = [`${"limit".padEnd(24)} ${Object.keys(PLANS).map((p) => p.padStart(12)).join(" ")}`];
  for (const limit of QUOTA_LIMITS) {
    const cells = Object.values(PLANS).map((p) => formatQuantity(limit, p.limits[limit]).padStart(12));
    lines.push(`${limit.padEnd(24)} ${cells.join(" ")}`);
  }
  return lines.join("\n");
}

async function describeAccount(store: ControlPlaneStore, userId: string, email: string): Promise<string> {
  const usage = await store.quotas.usage(userId);
  const lines = [`${email} (${userId}): plan ${usage.plan.id}`];
  const b = usage.billing;
  if (b?.status) {
    // Billing (docs/operations/billing.md): what Polar's subscriptions last added up to.
    const parts = [
      `subscription ${b.status}`,
      b.interval ? `${b.interval}ly` : "",
      b.period_end ? `${b.cancel_at_period_end ? "ends" : "period ends"} ${b.period_end}` : "",
      b.grace_until ? `Pro limits until ${b.grace_until} (grace)` : "",
    ].filter(Boolean);
    lines.push(`  ${parts.join(", ")}`);
  }
  for (const l of usage.limits) {
    const flag = l.overridden ? "  (override)" : "";
    const resets = l.resets_at ? `  resets ${l.resets_at}` : "";
    lines.push(
      `  ${l.name.padEnd(24)} ${formatQuantity(l.name, l.used).padStart(10)} / ${formatQuantity(l.name, l.max).padEnd(10)}${flag}${resets}`,
    );
  }
  return lines.join("\n");
}

/**
 * Shows an account's plan and usage, or changes its plan and limit overrides (docs/operations/quotas.md). Every change
 * is recorded in the audit log under `account:<user id>`, with the operator and the reason.
 */
export async function quota(store: ControlPlaneStore, args: QuotaArgs): Promise<{ readonly ok: boolean; readonly message: string }> {
  if (args.action === "plans") return { ok: true, message: describePlans() };
  const user = await store.users.getByEmail(args.account);
  if (!user) return { ok: false, message: `No account ${args.account}` };
  if (args.action === "show") return { ok: true, message: await describeAccount(store, user.id, user.email) };

  const before = await store.quotas.account(user.id);
  if (args.plan && args.plan !== before.plan) await store.quotas.setPlan(user.id, args.plan, args.operator, args.reason);
  if (args.clearAll || args.clear.length > 0 || Object.keys(args.set).length > 0) {
    const next: QuotaOverrides = args.clearAll ? {} : { ...before.overrides };
    for (const limit of args.clear) delete next[limit];
    Object.assign(next, args.set);
    await store.quotas.setOverrides(user.id, next, args.operator, args.reason);
  }
  return { ok: true, message: await describeAccount(store, user.id, user.email) };
}
