import type { ControlPlaneStore } from "../store/index.ts";

export interface ContainerHoldArgs {
  /** App id or slug. */
  readonly app: string;
  readonly action: "on" | "off" | "status";
  /** Who is doing this (recorded in the app's audit log). */
  readonly operator: string;
}

export interface ContainerHoldResult {
  readonly ok: boolean;
  readonly message: string;
}

const USAGE =
  "Usage: bun scripts/ops/container-hold.ts --app <id|slug> (--on | --off | --status) --operator <email>\n" +
  "Env: DATABASE_URL (the control plane's database), or EASIER_DEV_DIR for a local SQLite control plane.";

export function parseContainerHoldArgs(argv: readonly string[]): ContainerHoldArgs | string {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length && !argv[i + 1]!.startsWith("--") ? argv[i + 1] : undefined;
  };
  const actions = (["on", "off", "status"] as const).filter((a) => argv.includes(`--${a}`));
  const app = value("--app");
  const operator = value("--operator") ?? "";
  if (!app || actions.length !== 1) return USAGE;
  if (actions[0] !== "status" && !/^[^@\s]+@[^@\s]+$/.test(operator)) return `--operator <email> is required\n${USAGE}`;
  return { app, action: actions[0]!, operator };
}

function describe(row: NonNullable<Awaited<ReturnType<ControlPlaneStore["containerServices"]["get"]>>>): string {
  const stopped = row.op_kind === "stop" && row.desired_count === 0 && row.phase === "idle";
  return [
    `maintenance_hold=${row.maintenance_hold === 1 ? "on" : "off"}`,
    `phase=${row.phase}`,
    `state=${row.state}`,
    `op=${row.op_kind || "-"}`,
    `desired=${row.desired_count}`,
    `queued=${row.next_op_kind || "-"}`,
    `capacity_reserved=${row.capacity_reserved}`,
    stopped ? "(confirmed STOPPED)" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * The operator's maintenance hold (restore runbook, docs/operations/containers.md): only for container apps, recorded
 * in the app's audit log. The control plane's reconcile loop applies it as a `stop` once the current op settles.
 */
export async function containerHold(store: ControlPlaneStore, args: ContainerHoldArgs): Promise<ContainerHoldResult> {
  const app = await store.apps.getByKey(args.app);
  if (!app || app.state === "deleted") return { ok: false, message: `No app ${args.app}` };
  const row = await store.containerServices.get(app.id);
  if (!row || app.runtime_tier !== "container") {
    return {
      ok: false,
      message: `${app.slug} (${app.id}) is not a container app (runtime: ${app.runtime_tier}); refusing`,
    };
  }
  if (args.action === "status") return { ok: true, message: `${app.slug} (${app.id}): ${describe(row)}` };

  const on = args.action === "on";
  if ((row.maintenance_hold === 1) === on) {
    return { ok: true, message: `${app.slug} (${app.id}): already ${describe(row)}` };
  }
  await store.containerServices.setHold(app.id, on);
  await store.audit.record(
    app.id,
    args.operator,
    "operator",
    on ? "app.maintenance_hold.on" : "app.maintenance_hold.off",
    on ? "Maintenance hold set: the app is stopped and deploys wait" : "Maintenance hold cleared: the app starts again",
    {},
  );
  const next = on
    ? "The control plane stops the app once its current op settles; run --status until it reports (confirmed STOPPED)."
    : "The control plane starts the active release again (or the queued deploy); watch the app's status.";
  return {
    ok: true,
    message: `${app.slug} (${app.id}): ${describe((await store.containerServices.get(app.id))!)}\n${next}`,
  };
}
