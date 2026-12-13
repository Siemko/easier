import type { DbAdapter } from "../db/adapter.ts";
import type { AuditLog } from "./audit.ts";
import type { UserRecord } from "./records.ts";
import type { Users } from "./users.ts";

/**
 * An app's first visit by someone other than its owner (`app_first_visits`, and this audit event in the app's
 * activity log): from the IAPs' activity reports, without the visitor's identity.
 */
export const VIEWER_FIRST_VISIT = "app.viewer.first_visit";

/** One app's line of an IAP report's `visits`: requests since its previous report. */
export interface VisitLine {
  /** By signed-in users other than the owner. */
  readonly viewer: number;
  /** Page loads by visitors who aren't signed in (public apps). */
  readonly anonymous: number;
  /** How long before the report the first of them came (absent: at the report). */
  readonly firstMsSince?: number;
  /**
   * When the first of them came, by the IAP's clock (epoch ms): preferred, as the report's transit doesn't move it.
   * Absent from an IAP older than it (firstMsSince is used then).
   */
  readonly firstAt?: number;
}

/** The IAP's report interval (services/iap/internal/activity.Interval). */
export const VISIT_REPORT_INTERVAL_MS = 60_000;
/** How far back past the report interval (or the reported age) a first visit may be: transit, retries, clock skew. */
export const VISIT_PAST_MARGIN_MS = 5 * 60_000;
/** How far after the report's receipt a first visit may be, by the IAP's clock, before it's logged. */
export const VISIT_FUTURE_SKEW_MS = 30_000;

const REMEMBERED_APPS = 10_000;

/** Cached for ids that aren't an app of the reporting environment: no reported time gets through. */
const NOT_AN_APP = Number.NEGATIVE_INFINITY;

/** The activation funnel's durable records beyond what the audit log already holds (docs/operations/funnel.md). */
export class Activation {
  /**
   * Per process, by `env:app`: the recorded first visit's time (a report only gets through with an earlier one), or
   * NOT_AN_APP.
   */
  private readonly known = new Map<string, number>();
  /** Environments whose IAP reported a first visit out of bounds (logged once each). */
  private readonly clampLogged = new Set<string>();

  constructor(
    private readonly db: DbAdapter,
    private readonly audit: AuditLog,
    private readonly users: Users,
  ) {}

  /**
   * Records each reported app's first visit: the earliest reported, whichever control-plane task receives it and in
   * whatever order the reports arrive (an IAP's report can be delayed). The first insert (the row's primary key
   * decides) writes the audit event; a later report with an earlier visit only moves the row's time earlier (the
   * funnel reads the row). A report no earlier than the time this task knows costs nothing. Returns how many rows this
   * call created.
   */
  async noteVisits(envId: string, visits: Readonly<Record<string, VisitLine>>, now: number): Promise<number> {
    let recorded = 0;
    for (const [appId, line] of Object.entries(visits)) {
      if (line.viewer + line.anonymous === 0) continue;
      const key = `${envId}:${appId}`;
      const at = this.visitTime(envId, appId, line, now);
      const cached = this.known.get(key);
      if (cached !== undefined && at >= cached) continue;
      let firstAt = at;
      if (cached === undefined) {
        const app = await this.db.get<{ env_id: string }>("SELECT env_id FROM apps WHERE id = ?", appId);
        if (!app || app.env_id !== envId) firstAt = NOT_AN_APP;
      }
      if (firstAt !== NOT_AN_APP) {
        const kind = line.viewer > 0 ? "viewer" : "anonymous";
        const { changes } = await this.db.run(
          "INSERT INTO app_first_visits (app_id, at, kind) VALUES (?, ?, ?) ON CONFLICT (app_id) DO NOTHING",
          appId,
          at,
          kind,
        );
        if (changes === 1) {
          // Not in one transaction with the row: the funnel reads the row, the event is only the activity log.
          await this.audit.record(
            appId,
            "system",
            "system",
            VIEWER_FIRST_VISIT,
            kind === "viewer" ? "First visit by someone other than the owner" : "First visit by someone not signed in",
            { kind },
          );
          recorded++;
        } else {
          // Recorded already: moved earlier only (conditional, so concurrent reports keep the earliest).
          const moved = await this.db.run(
            "UPDATE app_first_visits SET at = ?, kind = ? WHERE app_id = ? AND at > ?",
            at,
            kind,
            appId,
            at,
          );
          if (moved.changes !== 1) {
            const row = await this.db.get<{ at: number | string }>("SELECT at FROM app_first_visits WHERE app_id = ?", appId);
            firstAt = Math.min(at, Number(row?.at ?? at));
          }
        }
      }
      if (this.known.size >= REMEMBERED_APPS) this.known.clear();
      this.known.set(key, firstAt);
    }
    return recorded;
  }

  /**
   * A line's first visit time. The IAP's `firstAt` is bounded: no later than the report's receipt (clock skew up to
   * VISIT_FUTURE_SKEW_MS passes silently), and no earlier than the report interval (or the reported age, for visits carried over
   * from undelivered reports) plus a margin before it; outside, it's clamped to the bound, logged once per environment
   * (per task). Without it (an older IAP): the receipt minus the reported age.
   */
  private visitTime(envId: string, appId: string, line: VisitLine, now: number): number {
    if (line.firstAt === undefined) return now - Math.min(line.firstMsSince ?? 0, now);
    const earliest = now - Math.max(VISIT_REPORT_INTERVAL_MS, line.firstMsSince ?? 0) - VISIT_PAST_MARGIN_MS;
    const bounded = Math.min(Math.max(line.firstAt, earliest), now);
    if (line.firstAt > now + VISIT_FUTURE_SKEW_MS || line.firstAt < earliest) {
      if (!this.clampLogged.has(envId)) {
        if (this.clampLogged.size >= REMEMBERED_APPS) this.clampLogged.clear();
        this.clampLogged.add(envId);
        console.warn(
          `[funnel] environment ${envId}: an IAP reported app ${appId}'s first visit at ${new Date(line.firstAt).toISOString()}, ` +
            `received ${new Date(now).toISOString()}; recorded at ${new Date(bounded).toISOString()} ` +
            "(is the IAP's clock off? logged once per environment)",
        );
      }
    }
    return bounded;
  }

  /** A user signed in to an app at its IAP (the auth-code exchange): their own day-7 activity. */
  async noteSignIn(visitor: UserRecord, now = Date.now()): Promise<void> {
    await this.users.noteActiveIfInWindow(visitor.id, now);
  }
}
