import pkg from "../../package.json" with { type: "json" };
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";

/** How long the outbox reader may stay stalled, the database answering, before `/healthz` fails. */
export const STALLED_READER_UNHEALTHY_MS = 3 * 60_000;
/** Well inside the ALB's 5 s health check timeout: a database slower than this counts as the database's trouble. */
const DB_PING_TIMEOUT_MS = 2_000;

export interface StalledReaderCheckOptions {
  /** The outbox reader has had no successful read for a while (`IapSseHub.isStalled`). */
  readonly isStalled: () => boolean;
  /** A trivial query on the task's pool. */
  readonly ping: () => Promise<unknown>;
  readonly unhealthyAfterMs?: number;
  readonly pingTimeoutMs?: number;
  readonly now?: () => number;
}

/**
 * Tells a broken task from a broken database. While the outbox reader is stalled, IAP streams on this task get no
 * events (new ones are refused), so the task should be replaced, but not during a database outage, when every task
 * stalls and replacing them would only add a restart loop. So: once the reader has been seen stalled for
 * `unhealthyAfterMs` in a row, a `SELECT 1` on the pool decides. It answers: the task is broken (unhealthy). It fails or
 * takes longer than `pingTimeoutMs`: the database is, and the task stays healthy. The database is only queried in that
 * state, never on a normal health check; one query at a time.
 */
export class StalledReaderCheck {
  private readonly unhealthyAfterMs: number;
  private readonly pingTimeoutMs: number;
  private readonly now: () => number;
  /** When a check first saw the current stall (null: not stalled). */
  private stalledSince: number | null = null;
  private ping: Promise<boolean> | null = null;
  private loggedVerdict: "broken" | "database" | null = null;

  constructor(private readonly options: StalledReaderCheckOptions) {
    this.unhealthyAfterMs = options.unhealthyAfterMs ?? STALLED_READER_UNHEALTHY_MS;
    this.pingTimeoutMs = options.pingTimeoutMs ?? DB_PING_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
  }

  /** How long the stall has been seen with the database answering (ms), when the task is broken; else null. */
  async brokenFor(): Promise<number | null> {
    if (!this.options.isStalled()) {
      this.stalledSince = null;
      this.loggedVerdict = null;
      return null;
    }
    const now = this.now();
    this.stalledSince ??= now;
    const stalledFor = now - this.stalledSince;
    if (stalledFor < this.unhealthyAfterMs) return null;
    const seconds = Math.round(stalledFor / 1000);
    if (!(await this.databaseAnswers())) {
      this.log("database", `[health] outbox reader stalled for ${seconds} s, but the database doesn't answer: healthy`);
      return null;
    }
    this.log("broken", `[health] outbox reader stalled for ${seconds} s while the database answers: unhealthy`);
    return stalledFor;
  }

  private async databaseAnswers(): Promise<boolean> {
    // A ping still running (a hung database) is waited on again rather than joined by another query.
    this.ping ??= this.options
      .ping()
      .then(
        () => true,
        () => false,
      )
      .finally(() => {
        this.ping = null;
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), this.pingTimeoutMs)));
    try {
      return await Promise.race([this.ping, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private log(verdict: "broken" | "database", message: string): void {
    if (this.loggedVerdict === verdict) return;
    this.loggedVerdict = verdict;
    if (verdict === "broken") console.error(message);
    else console.warn(message);
  }
}

export function registerHealthRoutes(router: AppRouter, { store, sse, config }: AppContext): void {
  const stalledReader = new StalledReaderCheck({
    isStalled: () => sse.isStalled(),
    ping: () => store.db.get("SELECT 1 AS ok"),
    unhealthyAfterMs: config.stalledReaderUnhealthyMs,
  });

  // No database query unless the outbox reader is stalled (the ALB checks every 15 s): see StalledReaderCheck.
  router.get("/healthz", "public", async () => {
    const health = {
      service: "easier-control-plane",
      version: pkg.version,
      db: store.db.kind,
      iap_subscribers: sse.subscriberCount(),
    };
    const brokenFor = await stalledReader.brokenFor();
    if (brokenFor !== null) {
      return jsonResponse(
        { ok: false, ...health, error: "outbox_reader_stalled", stalled_for_s: Math.round(brokenFor / 1000) },
        503,
      );
    }
    return jsonResponse({ ok: true, ...health });
  });

  router.get("/v1/meta", "public", async () =>
    jsonResponse({
      service: "easier-control-plane",
      version: pkg.version,
      app_domain: await store.apps.appDomainFor(store.defaultEnvId),
      iap_port: config.iapPort,
    }),
  );
}
