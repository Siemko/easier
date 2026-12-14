import { DomainError } from "../errors.ts";
import type { ControlPlaneStore } from "../store/index.ts";
import type { AbuseReportStatus } from "../store/records.ts";

export type AbuseArgs =
  | { readonly action: "reports"; readonly status: AbuseReportStatus | "all" }
  | { readonly action: "reviews" }
  | { readonly action: "suspended" }
  | { readonly action: "account"; readonly key: string }
  | { readonly action: "approve-public"; readonly key: string; readonly operator: string; readonly reason: string }
  | { readonly action: "revoke-public"; readonly key: string; readonly operator: string; readonly reason: string }
  | { readonly action: "quarantine"; readonly key: string; readonly operator: string; readonly reason: string }
  | { readonly action: "resume"; readonly key: string; readonly operator: string; readonly reason: string }
  | { readonly action: "clear-flag"; readonly key: string; readonly operator: string; readonly reason: string }
  | { readonly action: "suspend"; readonly key: string; readonly operator: string; readonly reason: string }
  | { readonly action: "unsuspend"; readonly key: string; readonly operator: string; readonly reason: string }
  | {
      readonly action: "resolve";
      readonly reportId: string;
      readonly status: "resolved" | "dismissed";
      readonly operator: string;
      readonly note: string;
    };

const USAGE = [
  "Usage: bun scripts/ops/abuse.ts reports [--status open|resolved|dismissed|all]",
  "       bun scripts/ops/abuse.ts reviews",
  "       bun scripts/ops/abuse.ts suspended",
  "       bun scripts/ops/abuse.ts account <email-or-user-id>",
  "       bun scripts/ops/abuse.ts approve-public <email-or-user-id> --operator <email> --reason <text>",
  "       bun scripts/ops/abuse.ts revoke-public <email-or-user-id> --operator <email> --reason <text>",
  "       bun scripts/ops/abuse.ts quarantine <app-id-or-slug> --operator <email> --reason <text>",
  "       bun scripts/ops/abuse.ts resume <app-id-or-slug> --operator <email> --reason <text>",
  "       bun scripts/ops/abuse.ts clear-flag <app-id-or-slug> --operator <email> --reason <text>",
  "       bun scripts/ops/abuse.ts suspend <email-or-user-id> --operator <email> --reason <text>",
  "       bun scripts/ops/abuse.ts unsuspend <email-or-user-id> --operator <email> --reason <text>",
  "       bun scripts/ops/abuse.ts resolve <report-id> [--dismiss] --operator <email> [--note <text>]",
  "Env: DATABASE_URL (the control plane's database), or EASIER_DEV_DIR for a local SQLite control plane.",
].join("\n");

export function parseAbuseArgs(argv: readonly string[]): AbuseArgs | string {
  const cmd = argv[0];
  if (!cmd || cmd === "--help" || cmd === "-h") return USAGE;

  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length && !argv[i + 1]!.startsWith("--") ? argv[i + 1] : undefined;
  };
  const requireOperator = (): string | null => {
    const op = value("--operator") ?? "";
    return /^[^@\s]+@[^@\s]+$/.test(op) ? op : null;
  };

  if (cmd === "reports") {
    const raw = value("--status") ?? "open";
    if (raw !== "open" && raw !== "resolved" && raw !== "dismissed" && raw !== "all") {
      return `--status must be open, resolved, dismissed, or all\n${USAGE}`;
    }
    return { action: "reports", status: raw };
  }
  if (cmd === "reviews") return { action: "reviews" };
  if (cmd === "suspended") return { action: "suspended" };

  const target = argv[1];
  if (!target || target.startsWith("--")) return `Missing target argument for '${cmd}'\n${USAGE}`;
  if (cmd === "account") return { action: "account", key: target };

  const operator = requireOperator();
  if (!operator) return `--operator <email> is required\n${USAGE}`;

  if (cmd === "resolve") {
    const status = argv.includes("--dismiss") ? "dismissed" : "resolved";
    const note = value("--note")?.trim() ?? "";
    return { action: "resolve", reportId: target, status, operator, note };
  }

  const reason = value("--reason")?.trim() ?? "";
  if (!reason) return `--reason <text> is required (it goes into the audit log)\n${USAGE}`;

  switch (cmd) {
    case "approve-public":
    case "revoke-public":
    case "quarantine":
    case "resume":
    case "clear-flag":
    case "suspend":
    case "unsuspend":
      return { action: cmd, key: target, operator, reason };
    default:
      return `Unknown command '${cmd}'\n${USAGE}`;
  }
}

export async function runAbuseOp(
  store: ControlPlaneStore,
  args: AbuseArgs,
): Promise<{ readonly ok: boolean; readonly message: string }> {
  try {
    if (args.action === "reports") {
      const reports = await store.abuse.listReports({ status: args.status });
      if (reports.length === 0) return { ok: true, message: `No ${args.status} abuse reports.` };
      const lines = reports.map(
        (r) =>
          `${r.id}  [${r.status}]  ${r.source}/${r.reason}  ${r.app_hostname || r.app_slug || "(unresolved)"}  owner=${r.owner_email || "—"}  ${r.created_at}` +
          (r.details ? `\n    ${r.details.replace(/\s+/g, " ").slice(0, 140)}` : ""),
      );
      return { ok: true, message: lines.join("\n") };
    }

    if (args.action === "reviews") {
      const pending = await store.abuse.listPendingReviews();
      if (pending.length === 0) return { ok: true, message: "No pending public-sharing review requests." };
      const lines = pending.map(
        (p) =>
          `${p.email} (${p.user_id})  apps=${p.app_count}  requested=${p.requested_at}` +
          (p.note ? `\n    ${p.note.replace(/\s+/g, " ").slice(0, 140)}` : ""),
      );
      return { ok: true, message: lines.join("\n") };
    }

    if (args.action === "suspended") {
      const accounts = await store.abuse.listSuspendedAccounts();
      if (accounts.length === 0) return { ok: true, message: "No suspended accounts." };
      const lines = accounts.map(
        (a) =>
          `${a.email} (${a.user_id})  apps=${a.app_count}  by=${a.suspended_by}  at=${a.suspended_at}` +
          (a.suspended_reason ? `  reason=${a.suspended_reason}` : ""),
      );
      return { ok: true, message: lines.join("\n") };
    }

    if (args.action === "account") {
      const acct = await store.abuse.getAccountDetails(args.key);
      if (!acct) return { ok: false, message: `No account '${args.key}'` };
      const lines = [
        `${acct.email} (${acct.user_id})`,
        `  plan: ${acct.plan}  org: ${acct.org_domain}  created: ${acct.created_at}`,
        `  public_sharing: ${acct.public_sharing.allowed ? `allowed (${acct.public_sharing.reason})` : `blocked (${acct.public_sharing.reason})`}` +
          (acct.public_sharing.requested_at ? `  requested=${acct.public_sharing.requested_at}` : ""),
        `  suspended: ${acct.suspended ? `YES (by ${acct.suspended_by} at ${acct.suspended_at}: ${acct.suspended_reason})` : "no"}`,
        `  apps (${acct.apps.length}):`,
        ...acct.apps.map(
          (a) =>
            `    ${a.slug} (${a.id})  vis=${a.visibility}  state=${a.state}` +
            (a.operator_quarantined ? "  [operator-quarantined]" : "") +
            ((a.content_flagged_at ?? 0) > 0 ? `  [flagged: ${a.content_flag_summary}]` : ""),
        ),
      ];
      return { ok: true, message: lines.join("\n") };
    }

    if (args.action === "approve-public") {
      const res = await store.abuse.approvePublicSharing(args.key, args.operator, args.reason);
      return { ok: true, message: `Approved public sharing for ${res.user.email} (${res.user.id}).` };
    }

    if (args.action === "revoke-public") {
      const res = await store.abuse.revokePublicSharing(args.key, args.operator, args.reason);
      return { ok: true, message: `Revoked public sharing approval for ${res.user.email} (${res.user.id}).` };
    }

    if (args.action === "quarantine") {
      const app = await store.abuse.operatorQuarantineApp(args.key, args.operator, args.reason, {
        stopContainerInTx: async (tx, a) => {
          if (await store.containerServices.get(a.id, tx)) {
            await store.containerServices.preemptStop(tx, a.id, { id: args.operator, type: "human" });
          }
        },
      });
      return { ok: true, message: `Operator-quarantined ${app.slug} (${app.id}).` };
    }

    if (args.action === "resume") {
      // A container app needs its capacity slot and task back (the control plane's container runtime): not from here.
      const target = await store.abuse.findAppByKey(args.key);
      if (target?.runtime_tier === "container" && (await store.containerServices.get(target.id))) {
        return {
          ok: false,
          message: `${target.slug} runs with persistent storage: resume it from /ops/abuse (or the API), which restarts its task.`,
        };
      }
      const app = await store.abuse.operatorResumeApp(args.key, args.operator, args.reason);
      return { ok: true, message: `Resumed ${app.slug} (${app.id}).` };
    }

    if (args.action === "clear-flag") {
      const app = await store.abuse.clearAppContentFlag(args.key, args.operator, args.reason);
      return { ok: true, message: `Cleared content flag on ${app.slug} (${app.id}).` };
    }

    if (args.action === "suspend") {
      const res = await store.abuse.suspendAccount(args.key, args.operator, args.reason, {
        stopContainerInTx: async (tx, a) => {
          if (await store.containerServices.get(a.id, tx)) {
            await store.containerServices.preemptStop(tx, a.id, { id: args.operator, type: "human" });
          }
        },
      });
      return {
        ok: true,
        message: `Suspended ${res.email} (${res.user_id}): revoked ${res.revoked_tokens} token(s), session_ver=${res.session_ver}, quarantined ${res.quarantined_apps.length} app(s).`,
      };
    }

    if (args.action === "unsuspend") {
      const res = await store.abuse.unsuspendAccount(args.key, args.operator, args.reason);
      return {
        ok: true,
        message: `Unsuspended ${res.email} (${res.user_id}). Note: quarantined apps stay quarantined until resumed individually.`,
      };
    }

    const report = await store.abuse.resolveReport(args.reportId, args.status, args.operator, args.note);
    return { ok: true, message: `Report ${report.id} marked ${report.status}.` };
  } catch (err) {
    if (err instanceof DomainError) return { ok: false, message: err.message };
    throw err;
  }
}
