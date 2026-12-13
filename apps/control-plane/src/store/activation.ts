import type { DbAdapter } from "../db/adapter.ts";
import type { AuditLog } from "./audit.ts";
import type { AppRecord, UserRecord } from "./records.ts";
import type { Users } from "./users.ts";

/**
 * An app's first sign-in at its IAP by someone other than its owner. Recorded once per app (two control-plane tasks
 * may both record it at the same moment; the funnel takes the earliest), without the visitor's identity.
 */
export const VIEWER_FIRST_VISIT = "app.viewer.first_visit";

const REMEMBERED_APPS = 10_000;

/** The activation funnel's durable records beyond what the audit log already holds (docs/operations/funnel.md). */
export class Activation {
  /** Apps known to have their first-visit event (per process): later visits skip the lookup. */
  private readonly recorded = new Set<string>();

  constructor(
    private readonly db: DbAdapter,
    private readonly audit: AuditLog,
    private readonly users: Users,
  ) {}

  /**
   * A user signed in to `app` at its IAP (the auth-code exchange): the visitor's own day-7 activity, and the app's
   * first visit by a non-owner. Operators' visits (support) don't count as the app's first viewer.
   */
  async noteAppVisit(app: AppRecord, visitor: UserRecord, options: { readonly operator: boolean }, now = Date.now()) {
    await this.users.noteActive(visitor.id, now);
    if (visitor.id === app.owner_user_id || options.operator || this.recorded.has(app.id)) return;
    const existing = await this.db.get(
      "SELECT 1 AS found FROM audit_events WHERE event_type = ? AND app_id = ? LIMIT 1",
      VIEWER_FIRST_VISIT,
      app.id,
    );
    if (!existing) {
      await this.audit.record(app.id, "system", "system", VIEWER_FIRST_VISIT, "First visit by someone other than the owner");
    }
    if (this.recorded.size >= REMEMBERED_APPS) this.recorded.clear();
    this.recorded.add(app.id);
  }
}
