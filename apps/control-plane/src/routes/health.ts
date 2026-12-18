import pkg from "../../package.json" with { type: "json" };
import type { DbAdapter } from "../db/adapter.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";

/**
 * The version this control plane reports (`/healthz`, `/v1/meta`): the image's `EASIER_VERSION`, which the Deploy
 * workflow sets from `cp_version` when it builds the image (so an image-only rollback reports the version it runs),
 * else `package.json`'s (a local run).
 */
export function controlPlaneVersion(env: Record<string, string | undefined> = process.env): string {
  const baked = env["EASIER_VERSION"]?.trim();
  return baked ? baked : pkg.version;
}

/** How long the database must keep answering while the outbox reader stays stalled before `/healthz` fails. */
export const STALLED_READER_UNHEALTHY_MS = 3 * 60_000;
/** The probe's limit for connecting and answering, well inside the ALB's 5 s health check timeout. */
export const PROBE_TIMEOUT_MS = 2_000;
/**
 * How long a probe's answer stands for later checks: `/healthz` is public, so requests in a row while the reader is
 * stalled share one fresh connection per this long instead of opening one each. Well under the ALB's 15 s interval.
 */
export const PROBE_REUSE_MS = 5_000;
/** The outbox reader's kind of query: it waits for the same table locks as the reader's reads. */
const PROBE_SQL = "SELECT seq FROM iap_events ORDER BY seq DESC LIMIT 1";

/** Postgres: a fresh connection outside the pool (whatever state the pool is in). SQLite: the database itself. */
export function outboxProbe(db: DbAdapter, timeoutMs = PROBE_TIMEOUT_MS): () => Promise<unknown> {
  return () => (db.probe ? db.probe(PROBE_SQL, timeoutMs) : db.get(PROBE_SQL));
}

export interface StalledReaderCheckOptions {
  /** The outbox reader has had no successful read for a while (`IapSseHub.isStalled`). */
  readonly isStalled: () => boolean;
  /** Reads the outbox as the reader does, but on a fresh connection; rejects if the database doesn't answer in time. */
  readonly probe: () => Promise<unknown>;
  readonly unhealthyAfterMs?: number;
  /** A probe still running after this long counts as no answer (the probe has its own, shorter limit). */
  readonly probeGuardMs?: number;
  /** A finished probe's result is reused by checks within this long of its end (default `PROBE_REUSE_MS`). */
  readonly probeReuseMs?: number;
  readonly now?: () => number;
}

/**
 * Tells a broken task from a broken database. While the outbox reader is stalled, IAP streams on this task get no
 * events (new ones are refused), so the task should be replaced, but not when the database is the problem (an outage,
 * a lock on the outbox): every task stalls then, and replacing them would only add a restart loop. So each check that
 * finds the reader stalled reads the outbox on a fresh connection (`probe`). The task is broken (unhealthy) once the
 * probe has answered on every check for `unhealthyAfterMs` while the reader stayed stalled, re-checked after the probe
 * returns. A probe that fails or doesn't answer in time means the database is the problem: healthy, and the grace
 * starts over. Checks while the reader isn't stalled never query the database; one probe runs at a time, and checks
 * within `probeReuseMs` of a probe's end take its result instead of probing again.
 */
export class StalledReaderCheck {
  private readonly unhealthyAfterMs: number;
  private readonly probeGuardMs: number;
  private readonly probeReuseMs: number;
  private readonly now: () => number;
  /** Since when every probe answered during the current stall (null: not stalled, or the last probe failed). */
  private answeringSince: number | null = null;
  private inFlightProbe: Promise<string | null> | null = null;
  /** The last finished probe's result (null: it answered) and when it finished. */
  private lastProbe: { readonly failure: string | null; readonly at: number } | null = null;
  /** Bumped when the reader recovers: a probe's result is kept only for the stall it started in. */
  private stall = 0;
  private loggedVerdict: "broken" | "database" | null = null;

  constructor(private readonly options: StalledReaderCheckOptions) {
    this.unhealthyAfterMs = options.unhealthyAfterMs ?? STALLED_READER_UNHEALTHY_MS;
    this.probeGuardMs = options.probeGuardMs ?? PROBE_TIMEOUT_MS + 1_000;
    this.probeReuseMs = options.probeReuseMs ?? PROBE_REUSE_MS;
    this.now = options.now ?? Date.now;
  }

  /** How long the database has answered while the reader stayed stalled (ms), when the task is broken; else null. */
  async brokenFor(): Promise<number | null> {
    if (!this.options.isStalled()) return this.recovered();
    const failure = await this.probeOnce();
    // The reader may have recovered while the probe ran: its stall is over, whatever the probe said.
    if (!this.options.isStalled()) return this.recovered();
    if (failure !== null) {
      this.answeringSince = null;
      this.log(
        "database",
        `[health] outbox reader stalled, but the database doesn't answer a fresh connection (${failure}): healthy`,
      );
      return null;
    }
    const now = this.now();
    this.answeringSince ??= now;
    const answeringFor = now - this.answeringSince;
    if (answeringFor < this.unhealthyAfterMs) return null;
    const seconds = Math.round(answeringFor / 1000);
    this.log(
      "broken",
      `[health] outbox reader stalled while the database answers a fresh connection (for ${seconds} s): unhealthy`,
    );
    return answeringFor;
  }

  private recovered(): null {
    this.answeringSince = null;
    this.loggedVerdict = null;
    this.lastProbe = null;
    this.stall += 1;
    return null;
  }

  /** Null when the probe answered; else why not. */
  private async probeOnce(): Promise<string | null> {
    const last = this.lastProbe;
    if (last && this.now() - last.at < this.probeReuseMs) return last.failure;
    // A probe still running is waited on again rather than joined by another.
    const stall = this.stall;
    this.inFlightProbe ??= this.options
      .probe()
      .then(
        () => null,
        (err: unknown) => String((err as Error)?.message ?? err),
      )
      .then((failure) => {
        // Kept for later checks of this stall only: a probe finishing after the reader recovered says nothing about
        // the next one.
        if (this.stall === stall && this.options.isStalled()) this.lastProbe = { failure, at: this.now() };
        return failure;
      })
      .finally(() => {
        this.inFlightProbe = null;
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(`no answer within ${this.probeGuardMs} ms`), this.probeGuardMs);
    });
    try {
      return await Promise.race([this.inFlightProbe, guard]);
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
  const version = controlPlaneVersion();
  const stalledReader = new StalledReaderCheck({
    isStalled: () => sse.isStalled(),
    probe: outboxProbe(store.db),
    unhealthyAfterMs: config.stalledReaderUnhealthyMs,
  });

  // No database query unless the outbox reader is stalled (the ALB checks every 15 s): see StalledReaderCheck.
  router.get("/healthz", "public", async () => {
    const health = {
      service: "easier-control-plane",
      version,
      db: store.db.kind,
      iap_subscribers: sse.subscriberCount(),
    };
    const brokenFor = await stalledReader.brokenFor();
    if (brokenFor !== null) {
      return jsonResponse(
        { ok: false, ...health, error: "outbox_reader_stalled", db_answering_for_s: Math.round(brokenFor / 1000) },
        503,
      );
    }
    return jsonResponse({ ok: true, ...health });
  });

  router.get("/v1/meta", "public", async () =>
    jsonResponse({
      service: "easier-control-plane",
      version,
      app_domain: await store.apps.appDomainFor(store.defaultEnvId),
      iap_port: config.iapPort,
    }),
  );
}
