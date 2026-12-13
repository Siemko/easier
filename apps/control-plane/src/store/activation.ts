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

/** The activation funnel's durable records beyond what the audit log already holds (docs/operations/funnel.md). */
export class Activation {
  /** Apps whose first visit is recorded, and ids that aren't an app of the reporting environment (per process). */
  private readonly known = new Set<string>();

  constructor(
    private readonly db: DbAdapter,
    private readonly audit: AuditLog,
    private readonly users: Users,
  ) {}

  /**
   * Records the first visit of each reported app of `envId` that has none yet: once per app whichever control-plane
   * task gets there first (the row's primary key decides), then its audit event. Apps already known cost
   * nothing. Returns how many this call recorded.
   */
  async noteVisits(envId: string, visits: Readonly<Record<string, VisitLine>>, now: number): Promise<number> {
    let recorded = 0;
    for (const [appId, line] of Object.entries(visits)) {
      if (line.viewer + line.anonymous === 0 || this.known.has(`${envId}:${appId}`)) continue;
      const app = await this.db.get<{ env_id: string }>("SELECT env_id FROM apps WHERE id = ?", appId);
      if (app && app.env_id === envId) {
        const kind = line.viewer > 0 ? "viewer" : "anonymous";
        const at = now - Math.min(line.firstMsSince ?? 0, now);
        // The row decides (its primary key): only the task whose insert landed writes the audit event. Not in one
        // transaction with it: the funnel reads the row, the event is only the app's activity log.
        const { changes } = await this.db.run(
          "INSERT INTO app_first_visits (app_id, at, kind) VALUES (?, ?, ?) ON CONFLICT (app_id) DO NOTHING",
          appId,
          at,
          kind,
        );
        const inserted = changes === 1;
        if (inserted) {
          await this.audit.record(
            appId,
            "system",
            "system",
            VIEWER_FIRST_VISIT,
            kind === "viewer" ? "First visit by someone other than the owner" : "First visit by someone not signed in",
            { kind },
          );
        }
        if (inserted) recorded++;
      }
      if (this.known.size >= REMEMBERED_APPS) this.known.clear();
      this.known.add(`${envId}:${appId}`);
    }
    return recorded;
  }

  /** A user signed in to an app at its IAP (the auth-code exchange): their own day-7 activity. */
  async noteSignIn(visitor: UserRecord, now = Date.now()): Promise<void> {
    await this.users.noteActiveIfInWindow(visitor.id, now);
  }
}
