import type { DbAdapter } from "../db/adapter.ts";
import { parseSharing, widens } from "../funnel.ts";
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
/** The most a reported age (`first_ms_since`) counts: an IAP can move a first visit back at most this far. */
export const MAX_VISIT_AGE_MS = 24 * 60 * 60_000;
/** The latest epoch ms a Date holds: a reported time beyond it refuses the report. */
export const MAX_DATE_MS = 8.64e15;

const REMEMBERED_APPS = 10_000;

/** For a log line: never throws (a time no Date holds is logged as is). */
const iso = (ms: number) => (Math.abs(ms) <= MAX_DATE_MS ? new Date(ms).toISOString() : String(ms));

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
   * funnel reads the row). A report no earlier than the time this task knows costs nothing. One app failing (logged)
   * doesn't stop the others; its next reported visit records it. Returns how many rows this call created.
   */
  async noteVisits(envId: string, visits: Readonly<Record<string, VisitLine>>, now: number): Promise<number> {
    let recorded = 0;
    for (const [appId, line] of Object.entries(visits)) {
      if (line.viewer + line.anonymous === 0) continue;
      try {
        if (await this.noteVisit(envId, appId, line, now)) recorded++;
      } catch (err) {
        console.error(`[funnel] recording the first visit of app ${appId} (environment ${envId}) failed:`, err);
      }
    }
    return recorded;
  }

  /** One app's line of noteVisits: whether it created the row. */
  private async noteVisit(envId: string, appId: string, line: VisitLine, now: number): Promise<boolean> {
    const key = `${envId}:${appId}`;
    const at = this.visitTime(envId, appId, line, now);
    const cached = this.known.get(key);
    if (cached !== undefined && at >= cached) return false;
    let recorded = false;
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
        recorded = true;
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
    return recorded;
  }

  /**
   * A line's first visit time. The IAP's `firstAt` is bounded: no later than the report's receipt (clock skew up to
   * VISIT_FUTURE_SKEW_MS passes silently), and no earlier than the report interval (or the reported age, for visits
   * carried over from undelivered reports, up to MAX_VISIT_AGE_MS) plus a margin before it; outside, it's clamped to
   * the bound, logged once per environment (per task). Without it (an older IAP): the receipt minus the reported age
   * (up to MAX_VISIT_AGE_MS).
   */
  private visitTime(envId: string, appId: string, line: VisitLine, now: number): number {
    const age = Math.min(line.firstMsSince ?? 0, MAX_VISIT_AGE_MS);
    if (line.firstAt === undefined) return now - Math.min(age, now);
    const earliest = now - Math.max(VISIT_REPORT_INTERVAL_MS, age) - VISIT_PAST_MARGIN_MS;
    const bounded = Math.min(Math.max(line.firstAt, earliest), now);
    if ((line.firstAt > now + VISIT_FUTURE_SKEW_MS || line.firstAt < earliest) && !this.clampLogged.has(envId)) {
      if (this.clampLogged.size >= REMEMBERED_APPS) this.clampLogged.clear();
      this.clampLogged.add(envId);
      console.warn(
        `[funnel] clamped an IAP's first visit time (environment ${envId}, app ${appId}): reported ` +
          `${iso(line.firstAt)}, received ${iso(now)}, recorded ${iso(bounded)}; check the IAP task's clock ` +
          "(logged once per environment per control-plane task)",
      );
    }
    return bounded;
  }

  /**
   * The dashboard's first-run checklist (deploy → share → open as a viewer): when the user signed up and when they
   * first reached each milestone, as the activation funnel defines them (docs/operations/funnel.md, funnel.ts), over
   * every app they own, deleted ones included: a step once done stays done when its app is unshared or deleted.
   * First deploy: a release of theirs went live. First share: a sharing change that widened access. First viewer
   * visit: someone else opened one of their apps.
   */
  async firstRun(userId: string): Promise<{
    readonly signedUpAt: string | null;
    readonly firstDeployAt: string | null;
    readonly firstShareAt: string | null;
    readonly firstViewerVisit: { readonly appId: string; readonly at: number } | null;
  }> {
    const user = await this.db.get<{ created_at: string }>("SELECT created_at FROM users WHERE id = ?", userId);
    const deploy = await this.db.get<{ activated_at: string }>(
      `SELECT r.activated_at FROM releases r JOIN apps a ON a.id = r.app_id
       WHERE a.owner_user_id = ? AND r.activated_at IS NOT NULL ORDER BY r.activated_at LIMIT 1`,
      userId,
    );
    // Sharing changes are few per app; the first one that widened access counts.
    const shares = await this.db.all<{ metadata_json: string; created_at: string; owner_email: string }>(
      `SELECT e.metadata_json, e.created_at, a.owner_email FROM audit_events e JOIN apps a ON a.id = e.app_id
       WHERE a.owner_user_id = ? AND e.event_type = 'app.share.updated' ORDER BY e.created_at, e.id`,
      userId,
    );
    const share = shares.find((e) => widens(parseSharing(e.metadata_json), e.owner_email));
    const visit = await this.db.get<{ app_id: string; at: number | string }>(
      `SELECT v.app_id, v.at FROM app_first_visits v JOIN apps a ON a.id = v.app_id
       WHERE a.owner_user_id = ? ORDER BY v.at, v.app_id LIMIT 1`,
      userId,
    );
    return {
      signedUpAt: user?.created_at ?? null,
      firstDeployAt: deploy?.activated_at ?? null,
      firstShareAt: share?.created_at ?? null,
      firstViewerVisit: visit ? { appId: visit.app_id, at: Number(visit.at) } : null,
    };
  }

  /** A user signed in to an app at its IAP (the auth-code exchange): their own day-7 activity. */
  async noteSignIn(visitor: UserRecord, now = Date.now()): Promise<void> {
    await this.users.noteActiveIfInWindow(visitor.id, now);
  }
}
