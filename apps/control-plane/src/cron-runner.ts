import { createHmac } from "node:crypto";
import type { ContainerRuntime } from "./container-runtime.ts";
import { cronPathError, type CronRule } from "./cron-rules.ts";
import type { AppRecord, ControlPlaneStore, CronRunOutcome, CronRunTrigger } from "./store/index.ts";

/**
 * One cron run, "Run now" or scheduled (docs/design/4b-ecs-efs.md §6.7, docs/operations/crons.md): a sleeping container
 * app is woken first, and the cron is sent only once it serves; then a POST to the cron's path on the app's URL, signed
 * for the IAP (`X-Easier-Cron-Signature: t=<unix>,v1=<hex(hmac-sha256(secret, t:appId:path))>`, valid for ±60 s, so
 * minted only right before each POST). The IAP checks the signature against the app's declared crons and passes the
 * request on with `X-Easier-Actor-Type: cron`. A POST the IAP answered for an app that never saw it
 * (`X-Easier-Undelivered: 1`: starting, a stale route) is sent again; the app's own answer, a redirect included, is
 * final. Everything happens within the deadline (120 s by default, under the control plane ALB's 130 s idle timeout).
 */

export const CRON_RUN_TIMEOUT_MS = 120_000;
const POLL_MS = 1_000;

export interface CronRunnerDeps {
  readonly store: ControlPlaneStore;
  readonly containerRuntime?: ContainerRuntime;
  /** The app's origin (`https://<hostname>`; the local IAP's port in development). */
  appUrl(hostname: string): string;
  /** Signs the IAP request (`EASIER_CRON_SECRET`); '' when not configured: nothing can run. */
  readonly cronSecret: string;
  /** The whole run's deadline, waking included (default `CRON_RUN_TIMEOUT_MS`). */
  readonly timeoutMs?: number;
  /** Between checks while the app starts, and before resending an undelivered request (default 1 s). */
  readonly pollMs?: number;
}

/** What became of the call. `not_run`: the app never got the request (safe to run again). */
export type CronCallResult =
  | { readonly kind: "answered"; readonly status: number; readonly body: string; readonly durationMs: number }
  | {
      readonly kind: "not_run";
      /** For the API: `app_starting` (504), `app_not_started` (409/503), `cron_secret_not_configured` (503). */
      readonly error: "app_starting" | "app_not_started" | "cron_secret_not_configured" | "invalid_cron_path";
      readonly httpStatus: number;
      readonly reason?: string;
      readonly message: string;
    }
  /** The request failed on the way (a network error, the deadline mid-request): the app may have seen it. */
  | { readonly kind: "error"; readonly message: string };

/** The development cron secret (the local IAP's default); never used while crons run on a schedule. */
export const DEV_CRON_SECRET = "dev-local-cron-secret";

/**
 * The cron secret this process signs with: `EASIER_CRON_SECRET`, or the development default outside production. With
 * `EASIER_CRON_SCHEDULER=enabled` the development default is refused whatever `NODE_ENV` says (set or defaulted): ''
 * then, and the control plane refuses to start (`loadCronSchedulerConfig`).
 */
export function cronSecretFromEnv(env: Record<string, string | undefined> = process.env): string {
  const secret = env["EASIER_CRON_SECRET"] ?? (env["NODE_ENV"] === "production" ? "" : DEV_CRON_SECRET);
  if (secret === DEV_CRON_SECRET && (env["EASIER_CRON_SCHEDULER"] ?? "").trim() === "enabled") return "";
  return secret;
}

/** Wakes the app if needed and sends the cron's signed POST (see the module comment). Never throws for the app's sake. */
export async function callCron(
  deps: CronRunnerDeps,
  app: AppRecord,
  cron: CronRule,
  trigger: "run_now" | "cron",
): Promise<CronCallResult> {
  const pathError = cronPathError(cron.path);
  if (pathError) {
    return { kind: "not_run", error: "invalid_cron_path", httpStatus: 400, message: `The cron's path ${pathError}.` };
  }
  const baseOrigin = deps.appUrl(app.hostname);
  const targetUrl = new URL(cron.path, baseOrigin);
  if (targetUrl.origin !== new URL(baseOrigin).origin) {
    return { kind: "not_run", error: "invalid_cron_path", httpStatus: 400, message: "The cron's path leaves the app." };
  }
  if (!deps.cronSecret) {
    return {
      kind: "not_run",
      error: "cron_secret_not_configured",
      httpStatus: 503,
      message: "Crons can't run here: the control plane has no cron secret (EASIER_CRON_SECRET).",
    };
  }
  const pollMs = deps.pollMs ?? POLL_MS;
  const started = Date.now();
  const deadline = started + (deps.timeoutMs ?? CRON_RUN_TIMEOUT_MS);
  const notRun = (message: string): CronCallResult => ({
    kind: "not_run",
    error: "app_starting",
    httpStatus: 504,
    message: `${message}; nothing ran. Try again.`,
  });
  const containers = deps.containerRuntime;
  if (app.runtime_tier === "container" && containers) {
    const answer = await containers.wake(app, { trigger, anonymous: false });
    if (answer.state === "refused" || answer.state === "failed") {
      return {
        kind: "not_run",
        error: "app_not_started",
        httpStatus: answer.state === "failed" ? 503 : 409,
        reason: answer.state === "refused" ? answer.reason : "failed",
        message: answer.message,
      };
    }
    // Until it runs; it stops early once the wake ended without starting it (a failed wake, a dropped one).
    for (;;) {
      const row = await deps.store.containerServices.get(app.id);
      if (row?.state === "running") break;
      const settled = row?.phase === "idle" && !row.next_op_kind;
      const ended = !row || row.state === "failed" || row.state === "stopped" || (row.state === "asleep" && settled);
      if (ended) {
        const cooling = row && row.wake_failed_until > containers.now();
        const failed = Boolean(cooling) || row?.state === "failed";
        return {
          kind: "not_run",
          error: "app_not_started",
          httpStatus: failed ? 503 : 409,
          reason: failed ? "failed" : (row?.state ?? "not_found"),
          message: `${row?.last_error || "The app didn't start"}; nothing ran.`,
        };
      }
      if (Date.now() >= deadline) return notRun("The app didn't start in time");
      await Bun.sleep(pollMs);
    }
  }
  try {
    for (;;) {
      // Never past the deadline: not a single POST after it (the caller is told nothing ran).
      const left = deadline - Date.now();
      if (left <= 0) return notRun("The app didn't take the request in time");
      // Minted only now: signatures are valid for ±60 s, and waking may have taken longer.
      const ts = Math.floor(Date.now() / 1000).toString();
      const sig = createHmac("sha256", deps.cronSecret).update(`${ts}:${app.id}:${cron.path}`).digest("hex");
      const res = await fetch(targetUrl.toString(), {
        method: "POST",
        headers: { "X-Easier-Cron-Signature": `t=${ts},v1=${sig}` },
        // The app's answer, a redirect included, is final: following it would send the signed POST elsewhere.
        redirect: "manual",
        signal: AbortSignal.timeout(left),
      });
      const body = await res.text();
      // The IAP answered for an app that never saw the request (starting, a stale route): safe to send again.
      if (res.headers.get("X-Easier-Undelivered") === "1") {
        if (Date.now() + pollMs >= deadline) return notRun("The app didn't take the request in time");
        await Bun.sleep(pollMs);
        continue;
      }
      return { kind: "answered", status: res.status, body, durationMs: Date.now() - started };
    }
  } catch (err) {
    return { kind: "error", message: err instanceof Error ? err.message : String(err) };
  }
}

/** How a call is recorded: an answer below 400 succeeded; any other answer, or a request lost on the way, failed. */
export function outcomeOf(result: CronCallResult, durationMs: number): CronRunOutcome {
  if (result.kind === "answered") {
    return {
      status: result.status < 400 ? "succeeded" : "failed",
      httpStatus: result.status,
      durationMs: result.durationMs,
      detail: result.status < 400 ? "" : `The app answered HTTP ${result.status}.`,
    };
  }
  if (result.kind === "not_run") return { status: "missed", durationMs, detail: result.message };
  return { status: "failed", durationMs, detail: `The request failed: ${result.message}` };
}

/**
 * `callCron`, recorded as a run (`cron_runs`): null when `runKey` was taken already (that run happened, or is
 * happening, elsewhere).
 */
export async function runCron(
  deps: CronRunnerDeps,
  app: AppRecord,
  cron: CronRule,
  run: {
    readonly trigger: CronRunTrigger;
    readonly runKey: string;
    readonly scheduledAt?: number;
    readonly actorEmail?: string;
  },
): Promise<{ readonly runId: string; readonly result: CronCallResult; readonly outcome: CronRunOutcome } | null> {
  const started = Date.now();
  const runId = await deps.store.crons.startRun({
    appId: app.id,
    cronName: cron.name,
    trigger: run.trigger,
    runKey: run.runKey,
    ...(run.scheduledAt !== undefined ? { scheduledAt: run.scheduledAt } : {}),
    ...(run.actorEmail !== undefined ? { actorEmail: run.actorEmail } : {}),
    now: started,
  });
  if (!runId) return null;
  const result = await callCron(deps, app, cron, run.trigger === "manual" ? "run_now" : "cron");
  const outcome = outcomeOf(result, Date.now() - started);
  await deps.store.crons.finishRun(runId, outcome, Date.now());
  return { runId, result, outcome };
}
