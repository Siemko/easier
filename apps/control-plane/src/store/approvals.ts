import type { Visibility } from "@easier/schema";
import type { DbAdapter } from "../db/adapter.ts";
import { DomainError } from "../errors.ts";
import type { Apps } from "./apps.ts";
import type { AuditLog } from "./audit.ts";
import { makeId, parseJsonOr, type AppRecord, type ApprovalRecord, type UserRecord } from "./records.ts";

export class Approvals {
  constructor(
    private readonly db: DbAdapter,
    private readonly apps: Apps,
    private readonly audit: AuditLog,
  ) {}

  /**
   * A request for access to a PR preview is filed against its parent: the preview follows the parent's sharing, so
   * that is where the access can be granted (and approving it opens the preview too).
   */
  async createAccessRequest(requested: AppRecord, requester: UserRecord): Promise<ApprovalRecord> {
    // previewOf skips a deleted parent: its preview no longer follows it and takes requests itself.
    const parentOf = await this.apps.previewOf(requested.id);
    const parent = parentOf ? await this.apps.getById(parentOf.id) : null;
    const app = parent ?? requested;
    const viaPreview = app === requested ? undefined : { id: requested.id, slug: requested.slug };
    const existing = await this.db.get<ApprovalRecord>(
      "SELECT * FROM approval_requests WHERE app_id = ? AND requested_by = ? AND action_kind = 'access_request' AND status = 'pending'",
      app.id,
      requester.id,
    );
    if (existing) return existing;

    const id = makeId("apr");
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const record: ApprovalRecord = {
      id,
      app_id: app.id,
      app_slug: app.slug,
      requested_by: requester.id,
      requested_by_email: requester.email,
      actor_type: "human",
      action_kind: "access_request",
      payload_json: JSON.stringify({ email: requester.email, requested_role: "user", via_preview: viaPreview }),
      status: "pending",
      expires_at: expiresAt,
      created_at: now,
    };

    await this.db.run(
      `INSERT INTO approval_requests (id, app_id, app_slug, requested_by, requested_by_email, actor_type, action_kind, payload_json, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      record.id,
      record.app_id,
      record.app_slug,
      record.requested_by,
      record.requested_by_email,
      record.actor_type,
      record.action_kind,
      record.payload_json,
      expiresAt,
      now,
    );
    await this.audit.record(
      app.id,
      requester.email,
      "human",
      "approval.requested",
      viaPreview
        ? `${requester.email} requested access to ${app.slug} (from its preview ${viaPreview.slug})`
        : `${requester.email} requested access to ${app.slug}`,
      { approval_id: id, ...(viaPreview ? { via_preview: viaPreview } : {}) },
    );
    return record;
  }

  async createShareWiden(
    app: AppRecord,
    requester: UserRecord,
    targetVisibility: Visibility,
    grant?: { readonly email: string; readonly role: "user" | "editor" },
  ): Promise<ApprovalRecord> {
    const id = makeId("apr");
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const record: ApprovalRecord = {
      id,
      app_id: app.id,
      app_slug: app.slug,
      requested_by: requester.id,
      requested_by_email: requester.email,
      actor_type: "agent",
      action_kind: "share_widen",
      payload_json: JSON.stringify({ current_visibility: app.visibility, target_visibility: targetVisibility, grant }),
      status: "pending",
      expires_at: expiresAt,
      created_at: now,
    };

    await this.db.run(
      `INSERT INTO approval_requests (id, app_id, app_slug, requested_by, requested_by_email, actor_type, action_kind, payload_json, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'agent', 'share_widen', ?, 'pending', ?, ?)`,
      record.id,
      record.app_id,
      record.app_slug,
      record.requested_by,
      record.requested_by_email,
      record.payload_json,
      expiresAt,
      now,
    );
    await this.audit.record(
      app.id,
      requester.email,
      "agent",
      "approval.requested",
      `Agent requested widening ${app.slug} visibility to '${targetVisibility}' (requires human approval)`,
      { approval_id: id, target_visibility: targetVisibility },
    );
    return record;
  }

  async listPendingForOwner(owner: UserRecord): Promise<readonly ApprovalRecord[]> {
    return this.db.all<ApprovalRecord>(
      `SELECT ar.* FROM approval_requests ar
       JOIN apps a ON a.id = ar.app_id
       WHERE a.owner_user_id = ? AND ar.status = 'pending'
       ORDER BY ar.created_at DESC`,
      owner.id,
    );
  }

  async decide(
    approvalId: string,
    decider: UserRecord,
    decision: "approved" | "denied",
    grantRole: "user" | "editor" = "user",
  ): Promise<{ readonly approval: ApprovalRecord; readonly updatedApp: AppRecord | null }> {
    const req = await this.db.get<ApprovalRecord>("SELECT * FROM approval_requests WHERE id = ?", approvalId);
    if (!req) throw new DomainError("approval_not_found", 404, "Approval request not found");

    const app = await this.apps.getById(req.app_id);
    if (!app || !(await this.apps.canEdit(app, decider))) {
      throw new DomainError("forbidden", 403);
    }
    if (req.status !== "pending") throw new DomainError("approval_already_decided", 409, "Approval request already decided");

    if (req.expires_at && Date.parse(req.expires_at) < Date.now()) {
      await this.db.run("UPDATE approval_requests SET status = 'expired' WHERE id = ? AND status = 'pending'", approvalId);
      throw new DomainError("approval_expired", 410, "Approval request has expired");
    }

    const payload = parseJsonOr<{
      target_visibility?: Visibility;
      grant?: { email: string; role: "user" | "editor" };
    }>(req.payload_json, {});
    // The decision and the change it approves commit together: a change refused (e.g. the owner's public apps
    // limit, checked under their account's lock) leaves the request pending.
    const result = await this.db.transaction(async (tx) => {
      // The decider's permission again, under the owner's account lock (every sharing change and delete takes it): an
      // editor removed since the check above can't decide. An app deleted since can't have the request approved: it
      // expires (denying it is still recorded). So does a sharing change on a PR preview (filed before previews were
      // refused one, issue #24): it can't apply, and would otherwise stay pending until it expires on its own.
      const locked = await this.apps.lockSharing(tx, app.id, decider, { allowDeleted: true });
      const changesSharing = req.action_kind === "access_request" || req.action_kind === "share_widen";
      const parent =
        decision === "approved" && changesSharing && locked.state !== "deleted"
          ? await this.apps.previewOf(app.id, tx)
          : null;
      if ((locked.state === "deleted" || parent) && decision === "approved") {
        const expired = await tx.run(
          "UPDATE approval_requests SET status = 'expired' WHERE id = ? AND status = 'pending'",
          approvalId,
        );
        if (expired.changes !== 1) {
          throw new DomainError("approval_already_decided", 409, "Approval request already decided");
        }
        await this.audit.record(
          app.id,
          decider.email,
          "human",
          "approval.expired",
          // Not naming the parent: the preview's log is read by its editors, who may not see it.
          `Approval of ${req.action_kind} (${approvalId}) refused: ${
            parent ? "the app is a pull request's preview and follows its parent's sharing" : "the app was deleted"
          }`,
          { approval_id: approvalId, action_kind: req.action_kind },
          tx,
        );
        if (!parent) return null;
        const canSeeParent = (await this.apps.previewOfFor(app.id, decider, tx)) !== null;
        return { expired: "preview" as const, parent, canSeeParent };
      }
      // Conditional update: only one concurrent decision can win.
      const decided = await tx.run(
        "UPDATE approval_requests SET status = ?, decided_by = ? WHERE id = ? AND status = 'pending'",
        decision,
        decider.id,
        approvalId,
      );
      if (decided.changes !== 1) {
        throw new DomainError("approval_already_decided", 409, "Approval request already decided");
      }

      let updatedApp: AppRecord | null = null;
      if (decision === "approved") {
        if (req.action_kind === "access_request") {
          updatedApp = await this.apps.updateSharing(
            app.id,
            decider,
            { upsertGrant: { email: req.requested_by_email, role: grantRole } },
            "human",
            tx,
          );
        } else if (req.action_kind === "share_widen") {
          updatedApp = await this.apps.updateSharing(
            app.id,
            decider,
            { visibility: payload.target_visibility, upsertGrant: payload.grant },
            "human",
            tx,
          );
        }
      }

      await this.audit.record(
        app.id,
        decider.email,
        "human",
        `approval.${decision}`,
        `Human ${decision} ${req.action_kind} (${approvalId})`,
        { approval_id: approvalId, action_kind: req.action_kind },
        tx,
      );

      const updatedApproval = (await tx.get<ApprovalRecord>("SELECT * FROM approval_requests WHERE id = ?", approvalId))!;
      return { approval: updatedApproval, updatedApp };
    });
    if (!result) {
      throw new DomainError("app_not_found", 404, "The app was deleted; the approval request has expired");
    }
    if ("expired" in result) {
      throw this.apps.previewFollowsParent(
        app,
        result.canSeeParent ? result.parent : null,
        "This request was made before that, and has expired.",
      );
    }
    return result;
  }
}
