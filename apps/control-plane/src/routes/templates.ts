import { randomBytes } from "node:crypto";
import { findTemplate, type Template, TEMPLATES, templateInfo } from "@easier/templates";
import { publishAppChangeInTx, publishRouteDeleteInTx } from "../app-events.ts";
import type { RuntimeSupport } from "../deploy.ts";
import { DomainError } from "../errors.ts";
import type { DbQueries } from "../db/adapter.ts";
import type { DeployFiles } from "../files.ts";
import { optionalString, readJson } from "../http/body.ts";
import type { AppContext, AppRouter, Session } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import { type AppRecord, slugify } from "../store/index.ts";
import { isDynamicRelease } from "../store/releases.ts";
import { buildPayload } from "./deploys.ts";

/** Tries at a free `<template slug>-<4 hex>` name before giving up (a clash is 1 in 65 536 per try). */
const NAME_ATTEMPTS = 5;

/** Why this environment can't run a template for this user (null: it can). */
export function unavailableReason(t: Pick<Template, "runtime">, support: RuntimeSupport): string | null {
  if (t.runtime === "static") return null;
  if (t.runtime === "server" && !support.server) {
    return "Server apps aren't enabled for your account here yet. Start with a static template.";
  }
  if (t.runtime === "sqlite" && !support.sqlite) {
    return "Apps with a database aren't enabled for your account here yet. Start with a static template.";
  }
  return null;
}

function encodeFiles(files: Readonly<Record<string, string>>): DeployFiles {
  const encoder = new TextEncoder();
  return Object.fromEntries(Object.entries(files).map(([path, text]) => [path, encoder.encode(text)]));
}

/**
 * Starter templates (`@easier/templates`): listed for the dashboard's gallery and the MCP server, and deployed in one
 * request into a new private app, the shortest way from sign-in to a live URL (docs/operations/templates.md).
 */
export function registerTemplateRoutes(router: AppRouter, ctx: AppContext): void {
  const { store, sse } = ctx;

  /**
   * Creates a new app for `t`, never reusing one: `name` when given (409 when taken), else a free random name. `admit`
   * runs before the app is created, under the owner's account lock (the deploy's quotas): a refusal creates nothing.
   */
  const createApp = async (
    session: Session,
    t: Template,
    name: string | undefined,
    admit: (tx: DbQueries) => Promise<void>,
  ): Promise<AppRecord> => {
    const create = (slug: string) =>
      store.db.transaction(async (tx) => {
        const result = await store.apps.createOrGet(session.user, slug, tx, { admit, actorType: session.actorType });
        if (result.created) await publishAppChangeInTx(store, sse, tx, result.app.id, { acl: true, secrets: false });
        return result;
      });
    if (name !== undefined) {
      const { app, created } = await create(slugify(name));
      if (!created) {
        throw new DomainError("app_slug_taken", 409, `The name ${app.slug} is taken. Pick another name, or leave it out.`);
      }
      return app;
    }
    for (let i = 0; i < NAME_ATTEMPTS; i++) {
      const { app, created } = await create(`${t.slug}-${randomBytes(2).toString("hex")}`);
      if (created) return app;
    }
    throw new DomainError("app_slug_taken", 409, "Couldn't find a free name for the app. Try again, or give it a name.");
  };

  /**
   * Removes an app this request created whose first deploy was still refused (a scan, or a quota a concurrent deploy
   * used up after the admission), so no empty app is left behind. Audited as the caller (a person or their agent).
   */
  const removeApp = async (app: AppRecord, session: Session) => {
    try {
      await store.db.transaction(async (tx) => {
        await store.apps.delete(app.id, session.user, tx, session.actorType);
        await ctx.containerRuntime?.stopAppInTx(tx, app.id, session.user);
        await publishRouteDeleteInTx(store, sse, tx, app.id);
      });
      ctx.containerRuntime?.kick();
      ctx.deploys.pruner.pruneLater(app.id);
    } catch (err) {
      console.error("[templates] removing the app of a refused template deploy failed:", err);
    }
  };

  // The dashboard's first-run checklist (deploy → share → open as a viewer): each step's first time, as the funnel
  // counts it, so deleting or unsharing an app never un-ticks a step.
  router.get("/v1/me/first-run", "session", async ({ session }) => {
    const { signedUpAt, firstDeployAt, firstShareAt, firstViewerVisit: visit } = await store.activation.firstRun(
      session.user.id,
    );
    return jsonResponse({
      signed_up_at: signedUpAt,
      first_deploy_at: firstDeployAt,
      first_share_at: firstShareAt,
      first_viewer_visit: visit ? { app_id: visit.appId, at: new Date(visit.at).toISOString() } : null,
    });
  });

  router.get("/v1/templates", "session", async ({ session }) => {
    const support = ctx.deploys.runtimeSupport(session.user.email);
    return jsonResponse({
      templates: TEMPLATES.map((t) => {
        const reason = unavailableReason(t, support);
        return { ...templateInfo(t), files: Object.keys(t.files), available: reason === null, unavailable_reason: reason };
      }),
    });
  });

  // Its files, to read or customize before deploying (an agent starting from a template).
  router.get("/v1/templates/:id", "session", async ({ params }) => {
    const t = findTemplate(params["id"]!);
    if (!t) return jsonResponse({ error: "template_not_found" }, 404);
    return jsonResponse({ template: t });
  });

  // Creates a new private app and deploys the template to it. The deploy's quotas are checked before the app is created
  // (a refusal creates nothing); a deploy refused after that (a scan) removes the app again.
  router.post("/v1/templates/:id/deploy", "session", async ({ req, params, session }) => {
    const t = findTemplate(params["id"]!);
    if (!t) return jsonResponse({ error: "template_not_found" }, 404);
    const body = await readJson<{ name: string }>(req);
    if (body && body.name !== undefined && typeof body.name !== "string") {
      return jsonResponse({ error: "name must be a string" }, 400);
    }
    const name = optionalString(body?.name)?.trim() || undefined;
    const reason = unavailableReason(t, ctx.deploys.runtimeSupport(session.user.email));
    if (reason) return jsonResponse({ error: "template_unavailable", message: reason }, 422);

    const files = encodeFiles(t.files);
    const size = {
      bytes: Object.values(files).reduce((sum, content) => sum + content.byteLength, 0),
      needsBuild: isDynamicRelease(files),
    };
    const app = await createApp(session, t, name, (tx) => store.quotas.assertCanDeploy(tx, session.user.id, size));
    let published: Awaited<ReturnType<typeof ctx.deploys.publish>>;
    try {
      published = await ctx.deploys.publish(app, session.user, session.actorType, files);
    } catch (err) {
      await removeApp(app, session);
      throw err;
    }
    const { app: updated, release, build } = published;
    const envSchema = build ? { ...updated, env_schema_json: release.env_schema_json } : updated;
    return jsonResponse(
      {
        template: templateInfo(t),
        app: await ctx.appPayload(updated, session.user),
        release,
        ...(build ? { build: buildPayload(build) } : {}),
        missing_required_env: store.appConfig.envSchemaSummary(envSchema).missing_required,
      },
      build ? 202 : 201,
    );
  });
}
