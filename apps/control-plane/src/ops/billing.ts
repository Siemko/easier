import { Billing } from "../billing.ts";
import type { PolarConfig } from "../billing-config.ts";
import type { PolarApi } from "../polar.ts";
import type { ControlPlaneStore } from "../store/index.ts";

/** `scripts/ops/billing.ts`: an account's subscriptions as recorded, or the reconcile against Polar's API, now. */
export type BillingArgs = { readonly action: "show"; readonly account: string } | { readonly action: "reconcile" };

const USAGE = [
  "Usage: bun scripts/ops/billing.ts --account <email>   the account's plan and its subscriptions as recorded",
  "       bun scripts/ops/billing.ts --reconcile         apply Polar's subscriptions now (needs EASIER_POLAR)",
  "Env: DATABASE_URL (the control plane's database), or EASIER_DEV_DIR for a local SQLite control plane.",
].join("\n");

export function parseBillingArgs(argv: readonly string[]): BillingArgs | string {
  if (argv.includes("--reconcile")) return { action: "reconcile" };
  const i = argv.indexOf("--account");
  const account = i >= 0 ? argv[i + 1] : undefined;
  return account && account.includes("@") ? { action: "show", account } : USAGE;
}

const at = (ms: number) => (ms > 0 ? new Date(ms).toISOString() : "-");

export async function billingOps(
  store: ControlPlaneStore,
  args: BillingArgs,
  polar: { readonly config: PolarConfig; readonly api: PolarApi } | null,
): Promise<{ readonly ok: boolean; readonly message: string }> {
  if (args.action === "reconcile") {
    if (!polar) return { ok: false, message: "EASIER_POLAR is not set: billing is off" };
    const billing = new Billing(store, polar.config, polar.api, { webOrigin: process.env["WEB_ORIGIN"] ?? "" });
    const r = await billing.reconcile();
    return {
      ok: true,
      message:
        `${r.updated} subscription(s) updated, ${r.planChanges} plan change(s), ${r.unknownCustomers} of unknown customers` +
        (r.gone ? `, ${r.gone} unknown to Polar (404; no longer asked about)` : ""),
    };
  }
  const user = await store.users.getByEmail(args.account);
  if (!user) return { ok: false, message: `No account ${args.account}` };
  const account = await store.quotas.account(user.id);
  const summary = await store.quotas.billingSummary(user.id);
  const lines = [
    `${user.email} (${user.id}): plan ${account.plan}`,
    `  status ${summary?.status || "none"}, interval ${summary?.interval || "-"}, period end ${summary?.period_end ?? "-"}` +
      `${summary?.cancel_at_period_end ? " (cancels then)" : ""}, Pro limits until ${summary?.grace_until ?? "-"} (grace)`,
  ];
  const subs = await store.billing.subscriptions(user.id);
  if (subs.length === 0) lines.push("  no subscriptions recorded");
  for (const s of subs) {
    lines.push(
      `  ${s.id} ${s.status} product ${s.productId} customer ${s.customerId || "-"} period end ${at(s.currentPeriodEnd)}` +
        `${s.cancelAtPeriodEnd ? " (cancels)" : ""} past due ${at(s.pastDueAt)} ended ${at(s.endedAt)} modified ${at(s.modifiedAt)}`,
    );
  }
  return { ok: true, message: lines.join("\n") };
}
