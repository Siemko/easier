import type { ControlPlaneStore, IapMemberRecord } from "../store/index.ts";

export interface IapRetireArgs {
  readonly task: string;
  readonly action: "retire" | "status";
  /** Who is doing this, and why (recorded in the environment's audit log). */
  readonly operator: string;
  readonly reason: string;
}

export interface IapRetireResult {
  readonly ok: boolean;
  readonly message: string;
}

/** A member that reported this recently is alive: an operator never retires it. */
const FRESH_MS = 2 * 60_000;

const USAGE =
  "Usage: bun scripts/ops/iap-retire.ts --task <IAP task ARN> (--status | --retire --operator <email> --reason <text>)\n" +
  "Env: DATABASE_URL (the control plane's database), or EASIER_DEV_DIR for a local SQLite control plane.";

export function parseIapRetireArgs(argv: readonly string[]): IapRetireArgs | string {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length && !argv[i + 1]!.startsWith("--") ? argv[i + 1] : undefined;
  };
  const actions = (["retire", "status"] as const).filter((a) => argv.includes(`--${a}`));
  const task = value("--task") ?? "";
  if (!/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[^/]+\/[A-Za-z0-9]+$/.test(task) || actions.length !== 1) {
    return USAGE;
  }
  const operator = value("--operator") ?? "";
  const reason = value("--reason") ?? "";
  if (actions[0] === "retire" && (!/^[^@\s]+@[^@\s]+$/.test(operator) || !reason.trim())) {
    return `--retire needs --operator <email> and --reason <text>\n${USAGE}`;
  }
  return { task, action: actions[0]!, operator, reason: reason.trim() };
}

function describe(m: IapMemberRecord, now: number): string {
  const ago = (t: number) => (t ? `${Math.round((now - t) / 1000)} s ago` : "never");
  return [
    `env=${m.env_id}`,
    `registered ${ago(m.registered_at)}`,
    `last report ${ago(m.last_report_at)}`,
    m.verified ? "" : `unverified (${m.verify_error})`,
    m.bye_at ? `bye ${ago(m.bye_at)}` : "",
    m.retired_at ? `retired ${ago(m.retired_at)} (${m.retired_reason})` : "member",
    m.retired_reports ? `${m.retired_reports} report(s) after retirement, last ${ago(m.last_retired_report_at)}` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * Retires a ghost IAP member (docs/operations/containers.md): one whose task is gone but that ECS can't confirm
 * STOPPED, e.g. because DescribeTasks on a task ECS already forgot is denied by the tag condition (inconclusive, so
 * it keeps blocking every sleep). Refuses a member that reported in the last 2 minutes (a live IAP), and records the
 * retirement in the environment's audit log (`app_id` = `env:<env>`).
 */
export async function iapRetire(
  store: ControlPlaneStore,
  args: IapRetireArgs,
  now: number = Date.now(),
): Promise<IapRetireResult> {
  const member = await store.iapActivity.member(args.task);
  if (!member) return { ok: false, message: `No IAP member ${args.task}` };
  if (args.action === "status") return { ok: true, message: `${args.task}: ${describe(member, now)}` };
  if (member.retired_at) return { ok: true, message: `${args.task}: already ${describe(member, now)}` };
  if (member.last_report_at >= now - FRESH_MS) {
    return {
      ok: false,
      message: `${args.task} reported ${Math.round((now - member.last_report_at) / 1000)} s ago: a live IAP; refusing`,
    };
  }
  await store.iapActivity.retire(args.task, `operator ${args.operator}: ${args.reason}`, now);
  await store.audit.record(
    `env:${member.env_id}`,
    args.operator,
    "operator",
    "iap.member.retired",
    `IAP member ${args.task} retired by an operator: ${args.reason}`,
    { task_arn: args.task, reason: args.reason },
  );
  return { ok: true, message: `${args.task}: ${describe((await store.iapActivity.member(args.task))!, now)}` };
}
