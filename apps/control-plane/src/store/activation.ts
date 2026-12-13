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
}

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
      const at = now - Math.min(line.firstMsSince ?? 0, now);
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

  /** A user signed in to an app at its IAP (the auth-code exchange): their own day-7 activity. */
  async noteSignIn(visitor: UserRecord, now = Date.now()): Promise<void> {
    await this.users.noteActiveIfInWindow(visitor.id, now);
  }
}
