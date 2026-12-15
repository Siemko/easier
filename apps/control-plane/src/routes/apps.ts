import { publishAppChangeInTx, publishRouteDeleteInTx } from "../app-events.ts";
import { idleWindow, sleepDecision, type ContainerSleepMode } from "../container-sleep.ts";
import { DomainError } from "../errors.ts";
import { mayDeleteApps } from "../eval-account.ts";
import { optionalString, readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import { parseSchedule } from "../cron-expression.ts";
import { cronPathError, scheduleNameFor, type CronRule } from "../cron-rules.ts";
import { runsCronsOnSchedule } from "../cron-scheduler.ts";
import { heldNameMessage } from "../store/apps.ts";
import type { AppRecord, ContainerServiceRecord, CronRunRecord, ReleaseRecord } from "../store/index.ts";

/**
 * A container app's runtime as the status API reports it; its error, diagnostics and log tail (they can quote app
 * data) only for editors.
 */
function containerRuntimeStatus(
  row: ContainerServiceRecord,
  releases: readonly ReleaseRecord[],
  canEdit: boolean,
  sleep: { readonly mode: ContainerSleepMode; readonly now: number },
): Record<string, unknown> {
  const serving = releases.find((r) => r.id === row.serving_release_id);
  let diagnostics: unknown = null;
  try {
    diagnostics = row.diagnostics_json ? JSON.parse(row.diagnostics_json) : null;
  } catch {
    diagnostics = null;
  }
  return {
    kind: "container",
    state: row.state,
    phase: row.phase,
    pending_op: row.next_op_kind || (row.phase === "stopping" || row.phase === "starting" ? row.op_kind : null),
    last_error: canEdit ? row.last_error || null : null,
    diagnostics: canEdit ? diagnostics : null,
    log_tail: canEdit ? row.log_tail || null : null,
    serving_release: serving ? { id: serving.id, seq_num: Number(serving.seq_num) } : null,
    maintenance_hold: row.maintenance_hold === 1,
    sleep: canEdit && sleep.mode !== "disabled" ? sleepStatus(row, sleep.mode, sleep.now) : null,
    // Wakes are refused until then after a failed wake (an editor's deploy, rollback or resume ends it).
    wake_failed_until:
      canEdit && row.wake_failed_until > sleep.now ? new Date(row.wake_failed_until).toISOString() : null,
  };
}

/**
 * When the app would sleep (shadow mode: nothing is stopped yet) and what keeps it awake. `sleeps_in_s` is shown
 * while only the idle window (or the confirmation) stands in the way.
 */
function sleepStatus(row: ContainerServiceRecord, mode: ContainerSleepMode, now: number): Record<string, unknown> {
  const decision = sleepDecision(row);
  const { dueAt, windowMs } = idleWindow(row);
  const timed = decision === "recent_request" || decision === "confirming";
  return {
    mode,
    decision,
    blocked_by: row.sleep_blocked_by || null,
    sleeps_in_s: timed ? Math.max(0, Math.ceil((dueAt - now) / 1000)) : null,
    idle_window_min: windowMs / 60_000,
    asleep_since: row.slept_at ? new Date(row.slept_at).toISOString() : null,
    last_request_at: row.last_request_at ? new Date(row.last_request_at).toISOString() : null,
    last_authenticated_request_at: row.last_authenticated_request_at
      ? new Date(row.last_authenticated_request_at).toISOString()
      : null,
  };
}

function cronRunView(run: CronRunRecord, canEdit: boolean): Record<string, unknown> {
  const iso = (ms: number) => (ms > 0 ? new Date(ms).toISOString() : null);
  return {
    trigger: run.trigger,
    status: run.status,
    scheduled_at: iso(run.scheduled_at),
    started_at: iso(run.started_at),
    finished_at: iso(run.finished_at),
    http_status: run.http_status || null,
    duration_ms: run.duration_ms,
    detail: run.detail || null,
    // Who pressed "Run now": for editors only, like the rest of who-did-what.
    actor_email: canEdit ? run.actor_email || null : null,
  };
}

/**
 * The app's crons as the Jobs tab shows them: each with its schedule's state in EventBridge (when crons are
 * scheduled here; `scheduling` null otherwise), its last run and recent runs (scheduled and "Run now", newest first).
 */
async function cronsView(
  ctx: AppContext,
  app: AppRecord,
  crons: readonly CronRule[],
  canEdit: boolean,
): Promise<Record<string, unknown>[]> {
  if (crons.length === 0) return [];
  const runs = await ctx.store.crons.recentRuns(app.id);
  const scheduled = Boolean(ctx.config.cronScheduler);
  const records = scheduled ? await ctx.store.crons.schedulesForApp(app.id) : [];
  const isPreview = scheduled && (await ctx.store.crons.isPreview(app.id));
  // What the owner's plan keeps off the schedule (the pass decides the same way).
  const overPlan =
    scheduled && !isPreview && runsCronsOnSchedule(app)
      ? await ctx.config.cronScheduler!.overPlan(app)
      : new Map<string, string>();
  return crons.map((cron) => {
    const recent = (runs.get(cron.name) ?? []).map((r) => cronRunView(r, canEdit));
    let scheduling: Record<string, unknown> | null = null;
    if (scheduled) {
      const parsed = parseSchedule(cron.schedule, cron.timezone);
      const pathError = cronPathError(cron.path);
      const name = scheduleNameFor(app.id, cron.name);
      const record = records.find((r) => r.schedule_name === name);
      const off = (reason: string) => ({ state: "not_scheduled", reason });
      if (isPreview) scheduling = off("Pull request previews don't run crons on a schedule; use Run now.");
      else if (!runsCronsOnSchedule(app)) scheduling = off(`The app is ${app.state}: its crons don't run until it's resumed.`);
      else if (!parsed.ok) scheduling = off(`The schedule can't be used: ${parsed.error}.`);
      else if (pathError) scheduling = off(`The path ${pathError}.`);
      else if (overPlan.has(name)) scheduling = { ...off(overPlan.get(name)!), over_plan: true };
      else {
        const current = record && record.expression === parsed.schedule.expression && record.timezone === parsed.schedule.timezone;
        scheduling = {
          state: current ? record.state : "pending",
          expression: parsed.schedule.expression,
          timezone: parsed.schedule.timezone,
          min_interval_minutes: parsed.schedule.minIntervalMinutes,
          error: current && record.state === "error" ? record.last_error || null : null,
        };
      }
    }
    return { ...cron, scheduling, last_run: recent[0] ?? null, recent_runs: recent };
  });
}

export function registerAppRoutes(router: AppRouter, ctx: AppContext): void {
  const { store, sse } = ctx;

  router.get("/v1/apps", "session", async ({ session }) => {
    const listed = await store.apps.listForUser(session.user);
    const apps = await Promise.all(listed.map((a) => ctx.appView(a, session.user)));
    return jsonResponse({ apps });
  });

  router.post("/v1/apps", "session", async ({ req, session }) => {
    const body = await readJson<{ name: string; slug: string }>(req);
    const slugInput = optionalString(body?.slug) ?? optionalString(body?.name);
    if (!slugInput) return jsonResponse({ error: "name or slug required" }, 400);
    // A new app's route and ACL events commit with it.
    const { app, created } = await store.db.transaction(async (tx) => {
      const result = await store.apps.createOrGet(session.user, slugInput, tx, { actorType: session.actorType });
      if (result.created) await publishAppChangeInTx(store, sse, tx, result.app.id, { acl: true, secrets: false });
      return result;
    });
    if (!created && app.state === "deleted") {
      // Grants survive an app's delete, so an editor of someone else's deleted app mustn't be told what it is: a taken
      // name, as before.
      if (app.owner_user_id !== session.user.id) return jsonResponse({ error: "app_slug_taken_or_forbidden" }, 403);
      // The caller's own deleted app that didn't give its name up (createOrGet): an operator's hold or an uncleared
      // content flag, or a pull request's preview a reopened PR restores. Never answered as if it were the app asked for.
      const hold = await store.apps.nameHold(app);
      return jsonResponse(
        {
          error: hold === "review" ? "name_held_for_review" : "name_held_by_deleted_app",
          message: heldNameMessage(app.slug, hold),
        },
        409,
      );
    }
    if (!created && !(await store.apps.canEdit(app, session.user))) {
      return jsonResponse({ error: "app_slug_taken_or_forbidden" }, 403);
    }
    return jsonResponse({ app: await ctx.appPayload(app, session.user), created }, created ? 201 : 200);
  });

  router.get("/v1/apps/:id/status", "session", async ({ params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "view");
    if (app instanceof Response) return app;
    const manifest = store.apps.manifest(app);
    const fn = app.lambda_arn ? await store.lambdaFunctions.get(app.id) : null;
    const container = await store.containerServices.get(app.id);
    const build = await store.builds.latestForApp(app.id);
    // Build logs can quote source lines, so only editors see them.
    const canEdit = await store.apps.canEdit(app, session.user);
    const releases = await store.releases.list(app.id);
    return jsonResponse({
      app: await ctx.appView(app, session.user),
      grants: await store.apps.grants(app.id),
      releases,
      // Build of the latest release (null when it needed none); the deploy is live once it has succeeded.
      build: build && !canEdit ? { ...build, log_tail: null } : build,
      // Whether the app's Lambda function still has to pick up a config/secrets change or a rollback.
      runtime_sync:
        fn && app.runtime_tier === "serverless"
          ? {
              pending: fn.deployed_release_id !== app.active_release_id || fn.synced_env_gen < fn.env_gen,
              error: fn.last_error || null,
            }
          : null,
      // SQLite apps on ECS: what the app's task is doing (null for apps that never ran in a container).
      runtime: container
        ? containerRuntimeStatus(container, releases, canEdit, {
            mode: ctx.containerRuntime?.sleep.modeFor(app.owner_email) ?? "disabled",
            now: ctx.containerRuntime?.now() ?? Date.now(),
          })
        : null,
      env_schema: store.appConfig.envSchemaSummary(app),
      webhooks: manifest.webhooks ?? [],
      crons: await cronsView(ctx, app, manifest.crons ?? [], canEdit),
      // "enabled": crons run on their schedules (EventBridge Scheduler); "disabled": only with "Run now".
      cron_scheduling: ctx.config.cronScheduler ? "enabled" : "disabled",
    });
  });

  // Always on (§6.2): the owner keeps a container app awake; it holds one of their capacity slots (409 when none is
  // free). Never set from the manifest.
  router.put("/v1/apps/:id/always-on", "session", async ({ req, params, session }) => {
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_set_always_on" }, 403);
    const app = await ctx.loadApp(params["id"]!, session, "view");
    if (app instanceof Response) return app;
    if (app.owner_user_id !== session.user.id) return jsonResponse({ error: "only_owner_can_set_always_on" }, 403);
    const body = await readJson<{ always_on: boolean }>(req);
    if (typeof body?.always_on !== "boolean") return jsonResponse({ error: "always_on (boolean) required" }, 400);
    if (!ctx.containerRuntime) return jsonResponse({ error: "not_a_container_app" }, 409);
    const updated = await ctx.containerRuntime.setAlwaysOn(app, body.always_on, session.user);
    return jsonResponse({ app: await ctx.appView(updated, session.user) });
  });

  // Owner kill switch: rename, quarantine, resume & delete
  router.patch("/v1/apps/:id", "session", async ({ req, params, session }) => {
    // Renames free the old hostname for anyone to claim, so like deletes they need a human.
    if (session.actorType === "agent") return jsonResponse({ error: "agents_cannot_rename_apps" }, 403);
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const body = await readJson<{ slug: string }>(req);
    const slug = body?.slug;
    if (typeof slug !== "string" || !slug.trim()) return jsonResponse({ error: "slug required" }, 400);
    // The new route (its old hostname gone) commits with the rename.
    const renamed = await store.db.transaction(async (tx) => {
      const next = await store.apps.rename(app.id, slug, session.user, tx);
      await sse.publishInTx(tx, { type: "route.upsert", route: store.dataplane.routeRecord(next) }, next.env_id);
      return next;
    });
    return jsonResponse({ app: await ctx.appView(renamed, session.user) });
  });

  router.delete("/v1/apps/:id", "session", async ({ params, session }) => {
    // Except the eval account's harness, cleaning up after its agents (eval-account.ts).
    if (!mayDeleteApps(session)) return jsonResponse({ error: "agents_cannot_delete_apps" }, 403);
    const app = await ctx.loadApp(params["id"]!, session, "view");
    if (app instanceof Response) return app;
    if (app.owner_user_id !== session.user.id) return jsonResponse({ error: "only_owner_can_delete" }, 403);
    const containers = ctx.containerRuntime;
    // The app's state, its task's stop and the IAPs' route.delete commit together.
    await store.db.transaction(async (tx) => {
      await store.apps.delete(app.id, session.user, tx);
      await containers?.stopAppInTx(tx, app.id, session.user);
      await publishRouteDeleteInTx(store, sse, tx, app.id);
    });
    containers?.kick();
    // Its crons' schedules go.
    ctx.config.cronScheduler?.kick();
    // A deleted app keeps no releases: its files go, and with them its storage.
    ctx.deploys.pruner.pruneLater(app.id);
    return jsonResponse({ ok: true, deleted_app_id: app.id });
  });

  for (const action of ["quarantine", "resume"] as const) {
    router.post(`/v1/apps/:id/${action}`, "session", async ({ params, session }) => {
      if (action === "resume" && session.actorType === "agent") {
        return jsonResponse({ error: "agents_cannot_resume_quarantined_apps" }, 403);
      }
      const app = await ctx.loadApp(params["id"]!, session, "edit");
      if (app instanceof Response) return app;
      if (action === "resume" && app.operator_quarantined) {
        return jsonResponse(
          {
            error: "operator_quarantined",
            message: "This app was paused by an Easier operator and cannot be resumed here.",
          },
          403,
        );
      }
      const nextState = action === "quarantine" ? "quarantined" : "active";
      const containers = ctx.containerRuntime;
      // A container app needs its capacity slot back before it may run again (refused otherwise).
      const restart =
        action === "resume" && app.state === "quarantined" && (await containers?.prepareResume(app, session.user));
      // The app's state, its task's stop (or restart) and the IAPs' app.state event commit together, under the owner's
      // account lock, and only from the state read above: an app deleted meanwhile (its slot maybe taken since) is never
      // brought back.
      const updated = await store.db.transaction(async (tx) => {
        await store.quotas.lock(tx, app.owner_user_id);
        // An operator's hold may have come since the read above (it takes this lock too): never lifted here.
        if (action === "resume" && (await store.apps.getById(app.id, tx))?.operator_quarantined) {
          throw new DomainError(
            "operator_quarantined",
            403,
            "This app was paused by an Easier operator and cannot be resumed here.",
          );
        }
        const next = await store.apps.setState(app.id, nextState, session.user.email, session.actorType, tx, [
          app.state,
        ]);
        if (action === "quarantine") await containers?.stopAppInTx(tx, app.id, session.user);
        if (restart) await containers!.resumeInTx(tx, next, session.user);
        await sse.publishInTx(tx, { type: "app.state", app_id: next.id, state: next.state }, next.env_id);
        return next;
      });
      containers?.kick();
      // A paused app's crons stop (their schedules are deleted); a resumed app's come back.
      ctx.config.cronScheduler?.kick();
      return jsonResponse({ app: await ctx.appView(updated, session.user) });
    });
  }
}
