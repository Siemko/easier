import type { AppRole, Visibility } from "@easier/schema";
import { DomainError } from "../errors.ts";
import { readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";

/** Attaches a scanner abuse report (and emails operators) when sharing is refused because the app is content-flagged. */
async function reportIfContentFlagged(ctx: AppContext, appId: string, err: unknown): Promise<never> {
  if (err instanceof DomainError && err.code === "content_flagged") {
    const app = await ctx.store.apps.getById(appId);
    if (app) {
      const reportId = await ctx.reportContentFlag(app, app.content_flag_summary ?? "");
      throw new DomainError(err.code, err.status, err.message, { ...err.details, report_id: reportId });
    }
  }
  throw err;
}

/** App sharing (with the agent approval escalation gate), access requests and approvals. */
export function registerSharingRoutes(router: AppRouter, ctx: AppContext): void {
  const { store } = ctx;

  router.get("/v1/apps/:id/shares", "session", async ({ params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "view");
    if (app instanceof Response) return app;
    return jsonResponse({
      app_id: app.id,
      visibility: app.visibility,
      org_domain: app.org_domain,
      acl_epoch: app.acl_epoch,
      ...(await store.apps.previewInfoFor(app.id, session.user)),
      grants: await store.apps.grants(app.id),
    });
  });

  router.put("/v1/apps/:id/shares", "session", async ({ req, params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const body = await readJson<{
      visibility: Visibility;
      grant: { email: string; role: "user" | "editor" };
      remove_email: string;
    }>(req);
    if (!body) return jsonResponse({ error: "invalid_json" }, 400);
    if (body.visibility !== undefined && !["restricted", "org", "public"].includes(body.visibility)) {
      return jsonResponse({ error: "invalid_visibility" }, 400);
    }
    if (
      body.grant &&
      (typeof body.grant.email !== "string" || (body.grant.role !== "user" && body.grant.role !== "editor"))
    ) {
      return jsonResponse({ error: "invalid_role_must_be_user_or_editor" }, 400);
    }
    // Before an agent's approval is asked for: approving it couldn't apply the change (updateSharing checks again).
    await store.apps.assertNotPreview(app, session.user);

    // Agents require human approval for ANY visibility widening OR new principal grant.
    const isWidening =
      body.visibility !== undefined &&
      body.visibility !== app.visibility &&
      (body.visibility === "org" || body.visibility === "public");
    const isNewGrant = body.grant !== undefined;

    // Over the public-sharing guardrail, content flag, or owner's public apps limit, an agent learns it now rather
    // than sending a human an approval link that can't be applied.
    if (session.actorType === "agent" && body.visibility !== undefined) {
      try {
        await store.abuse.assertCanWidenSharing(store.db, app, body.visibility, {
          self: session.user.id === app.owner_user_id,
        });
      } catch (err) {
        await reportIfContentFlagged(ctx, app.id, err);
      }
    }
    if (session.actorType === "agent" && body.visibility === "public" && app.visibility !== "public") {
      await store.quotas.assertCanMakePublic(store.db, app, { self: session.user.id === app.owner_user_id });
    }

    if (session.actorType === "agent" && (isWidening || isNewGrant)) {
      const approval = await store.approvals.createShareWiden(
        app,
        session.user,
        body.visibility ?? app.visibility,
        body.grant,
      );
      return jsonResponse(
        {
          status: "approval_required",
          approval_id: approval.id,
          approval_url: ctx.approvalUrl(approval.id),
          expires_at: approval.expires_at,
          message: `Human confirmation required before agent can modify sharing on '${app.slug}'. Open the approval link to confirm.`,
        },
        202,
      );
    }

    // Its ACL event (and its previews') commits with the change (Apps.publishAclInTx).
    try {
      const updated = await store.apps.updateSharing(
        app.id,
        session.user,
        {
          visibility: body.visibility,
          upsertGrant: body.grant,
          removeEmail: typeof body.remove_email === "string" ? body.remove_email : undefined,
        },
        session.actorType,
      );
      return jsonResponse({
        status: "applied",
        app_id: updated.id,
        visibility: updated.visibility,
        acl_epoch: updated.acl_epoch,
        grants: await store.apps.grants(updated.id),
      });
    } catch (err) {
      return await reportIfContentFlagged(ctx, app.id, err);
    }
  });

  router.get("/v1/approvals", "session", async ({ session }) => {
    const approvals = (await store.approvals.listPendingForOwner(session.user)).map((a) => {
      let payload: unknown = null;
      try {
        payload = JSON.parse(a.payload_json);
      } catch {
        // leave payload null for malformed legacy rows
      }
      return { ...a, approval_url: ctx.approvalUrl(a.id), payload };
    });
    return jsonResponse({ approvals });
  });

  router.post("/v1/approvals/:id/decide", "session", async ({ req, params, session }) => {
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_decide_approvals" }, 403);
    const body = await readJson<{ decision: string; role: Exclude<AppRole, "owner"> }>(req);
    if (body?.decision !== "approved" && body?.decision !== "denied") {
      return jsonResponse({ error: "decision must be 'approved' or 'denied'" }, 400);
    }
    if (body.role !== undefined && body.role !== "user" && body.role !== "editor") {
      return jsonResponse({ error: "invalid_role" }, 400);
    }
    // An approved change's ACL event commits with the decision.
    try {
      const { approval } = await store.approvals.decide(params["id"]!, session.user, body.decision, body.role ?? "user");
      return jsonResponse({ approval });
    } catch (err) {
      if (err instanceof DomainError && err.code === "content_flagged") {
        const reqRow = await store.db.get<{ app_id: string }>(
          "SELECT app_id FROM approval_requests WHERE id = ?",
          params["id"]!,
        );
        if (reqRow) return await reportIfContentFlagged(ctx, reqRow.app_id, err);
      }
      throw err;
    }
  });
}
