import { requestWake, type WakeAnswer } from "../container-wake.ts";
import type { AppRecord, CapacityLimits, ControlPlaneStore } from "../store/index.ts";

export interface ContainerWakeArgs {
  /** One app (id or slug), or every sleeping app. */
  readonly app: string | "all";
  /** Who is doing this (recorded in each app's audit log). */
  readonly operator: string;
}

const USAGE =
  "Usage: bun scripts/ops/container-wake.ts (--all | --app <id|slug>) --operator <email>\n" +
  "Env: DATABASE_URL (the control plane's database), or EASIER_DEV_DIR for a local SQLite control plane;\n" +
  "EASIER_CONTAINER_CAP_PER_ENV / EASIER_CONTAINER_CAP_PER_OWNER (the caps still apply; default 25 / the owner's\n" +
  "plan, see docs/operations/quotas.md).";

export function parseContainerWakeArgs(argv: readonly string[]): ContainerWakeArgs | string {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length && !argv[i + 1]!.startsWith("--") ? argv[i + 1] : undefined;
  };
  const app = argv.includes("--all") ? "all" : value("--app");
  const operator = value("--operator") ?? "";
  if (!app || (argv.includes("--all") && value("--app"))) return USAGE;
  if (!/^[^@\s]+@[^@\s]+$/.test(operator)) return `--operator <email> is required\n${USAGE}`;
  return { app, operator };
}

/** The caps from the control plane's environment variables (as loadContainerRuntimeConfig reads them). */
export function capacityFromEnv(env: Record<string, string | undefined>): CapacityLimits {
  const n = (name: string, fallback: number) => {
    const v = Number(env[name]);
    return Number.isInteger(v) && v > 0 ? v : fallback;
  };
  const perOwner = n("EASIER_CONTAINER_CAP_PER_OWNER", 0);
  return { perEnvironment: n("EASIER_CONTAINER_CAP_PER_ENV", 25), ...(perOwner > 0 ? { perOwner } : {}) };
}

function describe(app: AppRecord, answer: WakeAnswer): string {
  if (answer.state === "starting") return `${app.slug} (${app.id}): waking`;
  if (answer.state === "running") return `${app.slug} (${app.id}): already awake`;
  const why = answer.state === "refused" ? `${answer.reason}: ${answer.message}` : answer.message;
  return `${app.slug} (${app.id}): not woken (${answer.state}, ${why})`;
}

/**
 * Wakes sleeping container apps (docs/operations/containers.md), e.g. before setting ContainerSleep back to
 * shadow or disabled: each through the same path as a request (the caps apply; the failed-wake cooldown doesn't),
 * recorded in its audit log. The control plane's reconcile loop starts them.
 */
export async function containerWake(
  store: ControlPlaneStore,
  args: ContainerWakeArgs,
  capacity: CapacityLimits,
  now: number = Date.now(),
): Promise<{ readonly ok: boolean; readonly message: string }> {
  let apps: AppRecord[];
  if (args.app === "all") {
    const rows = await store.db.all<{ app_id: string }>(
      `SELECT c.app_id FROM container_services c JOIN apps a ON a.id = c.app_id
       WHERE c.state = 'asleep' AND a.state = 'active' ORDER BY a.slug`,
    );
    apps = (await Promise.all(rows.map((r) => store.apps.getById(r.app_id)))).filter((a): a is AppRecord => !!a);
  } else {
    const app = await store.apps.getByKey(args.app);
    if (!app || app.state === "deleted") return { ok: false, message: `No app ${args.app}` };
    apps = [app];
  }
  if (apps.length === 0) return { ok: true, message: "No sleeping apps" };
  const lines: string[] = [];
  let ok = true;
  for (const app of apps) {
    const answer = await requestWake(
      store,
      app,
      { trigger: "operator", anonymous: false, ignoreCooldown: true },
      {
        capacity,
        now,
      },
    );
    if (answer.state === "starting") {
      await store.audit.record(app.id, args.operator, "operator", "app.wake.requested", "Woken by an operator", {});
    }
    if (answer.state === "refused" || answer.state === "failed") ok = false;
    lines.push(describe(app, answer));
  }
  return { ok, message: lines.join("\n") };
}
