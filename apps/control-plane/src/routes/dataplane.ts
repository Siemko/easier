import { readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { wakeStatus, type WakeTrigger } from "../container-wake.ts";
import { jsonResponse } from "../http/respond.ts";
import { MAX_DATE_MS, type VisitLine } from "../store/activation.ts";
import { REQUEST_CLASSES, type ActivityLine, type ActivityReport, type RequestClass } from "../store/index.ts";

const TASK_ARN = /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]{1,255}\/[A-Za-z0-9]{1,64}$/;
const MAX_REPORTED_APPS = 10_000;

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isRequestClass = (v: unknown): v is RequestClass => REQUEST_CLASSES.includes(v as RequestClass);

/** One app's line of a report, or null when malformed. */
function parseLine(raw: unknown): ActivityLine | null {
  const line = raw as Record<string, unknown> | null;
  if (!line || typeof line !== "object" || !isCount(line["ms_since_last_request"]) || !isCount(line["in_flight"])) {
    return null;
  }
  const auth = line["ms_since_last_authenticated_request"];
  if (auth !== undefined && auth !== null && !isCount(auth)) return null;
  const requests: Partial<Record<RequestClass, number>> = {};
  const rawRequests = line["requests"];
  if (rawRequests !== undefined && rawRequests !== null) {
    if (typeof rawRequests !== "object" || Array.isArray(rawRequests)) return null;
    for (const [cls, n] of Object.entries(rawRequests)) {
      if (!isRequestClass(cls) || !isCount(n)) return null;
      requests[cls] = n;
    }
  }
  const first = line["first_request"] as Record<string, unknown> | null | undefined;
  if (first !== undefined && first !== null && (!isRequestClass(first["class"]) || !isCount(first["ms_since"]))) {
    return null;
  }
  return {
    ms_since_last_request: line["ms_since_last_request"],
    in_flight: line["in_flight"],
    ...(isCount(auth) ? { ms_since_last_authenticated_request: auth } : {}),
    requests,
    ...(first
      ? { first_request: { class: first["class"] as RequestClass, ms_since: first["ms_since"] as number } }
      : {}),
  };
}

/**
 * A report's `visits` (the activation funnel's first viewer visits, docs/operations/funnel.md): per app, requests by
 * signed-in non-owners and anonymous page loads since the IAP's previous report, and when the first of them came
 * (`first_at_ms`, and its age `first_ms_since`). Empty when absent; null when malformed.
 */
function parseVisits(raw: unknown): Record<string, VisitLine> | null {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_REPORTED_APPS) return null;
  const out: Record<string, VisitLine> = {};
  for (const [appId, value] of entries) {
    const v = value as Record<string, unknown> | null;
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const [viewer, anonymous, first, firstAt] = [v["viewer"] ?? 0, v["anonymous"] ?? 0, v["first_ms_since"], v["first_at_ms"]];
    if (!isCount(viewer) || !isCount(anonymous)) return null;
    if (first !== undefined && !isCount(first)) return null;
    // A time no Date can hold refuses the report (before any of it is recorded).
    if (firstAt !== undefined && (!isCount(firstAt) || firstAt > MAX_DATE_MS)) return null;
    out[appId] = {
      viewer,
      anonymous,
      ...(first !== undefined ? { firstMsSince: first as number } : {}),
      // An IAP older than first_at_ms sends only first_ms_since.
      ...(firstAt !== undefined ? { firstAt: firstAt as number } : {}),
    };
  }
  return out;
}

/** A report as the IAP sends it (see services/iap/internal/activity), or null when malformed. */
function parseReport(body: unknown): ActivityReport | null {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b["task_arn"] !== "string" || !TASK_ARN.test(b["task_arn"])) return null;
  if (!isCount(b["seq"]) || b["seq"] === 0 || (b["bye"] !== undefined && typeof b["bye"] !== "boolean")) return null;
  const apps = b["apps"] ?? {};
  if (typeof apps !== "object" || Array.isArray(apps)) return null;
  const entries = Object.entries(apps as Record<string, unknown>);
  if (entries.length > MAX_REPORTED_APPS) return null;
  const out: Record<string, ActivityLine> = {};
  for (const [appId, raw] of entries) {
    const line = parseLine(raw);
    if (!line) return null;
    out[appId] = line;
  }
  if (b["wake"] !== undefined && !isCount(b["wake"])) return null;
  return {
    task_arn: b["task_arn"],
    seq: b["seq"],
    bye: b["bye"] === true,
    ...(isCount(b["wake"]) ? { wake: b["wake"] } : {}),
    apps: out,
  };
}

/**
 * IAP-facing endpoints, authenticated with the environment's data-plane token: the router refuses (403) a route's
 * `:envId` other than the token's; `/v1/auth/exchange` (no `:envId`) checks the app's environment itself.
 */
export function registerDataPlaneRoutes(
  router: AppRouter,
  { store, sse, containerRuntime, noteDataPlaneRefusal }: AppContext,
): void {
  const now = () => containerRuntime?.now() ?? Date.now();
  const production = () => process.env["NODE_ENV"] === "production";
  /** Membership exists only while sleep is evaluated (see ContainerSleep.registerIap). */
  const membership = () => containerRuntime !== undefined && containerRuntime.sleep.mode !== "disabled";

  router.get("/v1/dataplane/environments/:envId/stream", "dataplane", async ({ req, url, params, dataplane }) => {
    const envId = params["envId"]!;
    const snapshotOnly = url.searchParams.get("oneshot") === "1";
    // An IAP on ECS registers as a member (its activity reports count for sleep decisions) before it gets any route.
    // In production every IAP runs on ECS and must say which task it is; local development runs without. While sleep
    // is disabled there is no membership, and the stream keeps its old contract (so an older IAP can still connect).
    const task = req.headers.get("x-easier-iap-task") ?? "";
    if (!membership()) {
      if (task && !TASK_ARN.test(task))
        console.warn(`[dataplane] ignoring a malformed X-Easier-Iap-Task: ${task.slice(0, 200)}`);
    } else if (!TASK_ARN.test(task)) {
      if (production()) return jsonResponse({ error: task ? "invalid_iap_task" : "iap_task_required" }, 400);
      if (task) console.warn(`[dataplane] ignoring a malformed X-Easier-Iap-Task: ${task.slice(0, 200)}`);
    } else if (task.split("/")[1] !== `easier-${envId}`) {
      // Its token is the environment's; the task must be too: an IAP may only stream (and register) as its own.
      console.warn(`[dataplane] refused the stream of ${task}: its cluster isn't easier-${envId}`);
      return jsonResponse({ error: "iap_task_rejected" }, 403);
    } else {
      // Serving never waits on AWS: an inconclusive lookup registers the IAP unverified (it blocks sleeps) and streams.
      const verdict = await containerRuntime!.sleep.registerIap(envId, task);
      if (verdict === "rejected") {
        console.warn(`[dataplane] refused the stream of ${task}: not an IAP task of environment ${envId}`);
        return jsonResponse({ error: "iap_task_rejected" }, 403);
      }
    }
    // Registration above may take a while: the credential is checked again once the stream is subscribed, so a token
    // revoked since it authenticated (whose resync marker this stream would have missed) gets no snapshot.
    const stream = await sse.subscribeAuthorized(
      envId,
      dataplane.recheck,
      () => store.dataplane.snapshot(envId),
      !snapshotOnly,
    );
    if (stream) return stream;
    noteDataPlaneRefusal(
      dataplane.prefix,
      `${dataplane.prefix}: revoked while its stream was being opened (or reset repeatedly)`,
    );
    return jsonResponse({ error: "unauthorized_dataplane" }, 401);
  });

  // Activity reports of the environment's IAPs (docs/design/4b-ecs-efs.md §6.4): a cumulative snapshot every minute,
  // and a last one with `bye` on graceful shutdown. Its first visits are recorded in every mode; the rest is
  // acknowledged but dropped while sleep is disabled (no membership).
  router.post("/v1/dataplane/environments/:envId/activity", "dataplane", async ({ req, params }) => {
    const body = await readJson<Record<string, unknown>>(req, 2 * 1024 * 1024);
    const report = parseReport(body);
    const visits = parseVisits(body?.["visits"]);
    if (!report || !visits) return jsonResponse({ error: "invalid_report" }, 400);
    const envId = params["envId"]!;
    // Never fails the report: a first visit lost here is recorded at the app's next reported visit.
    await store.activation
      .noteVisits(envId, visits, now())
      .catch((err) => console.error("[funnel] recording first visits failed:", err));
    if (!membership()) return new Response(null, { status: 204 });
    const outcome = await store.iapActivity.report(envId, report, now());
    if (outcome === "retired") {
      // A live IAP outside the membership: its traffic doesn't count for sleep decisions.
      console.warn(`[dataplane] WARNING: retired IAP ${report.task_arn} (environment ${envId}) still reports`);
    }
    return outcome === "ok" ? new Response(null, { status: 204 }) : jsonResponse({ error: outcome }, 409);
  });

  // An IAP asks for a sleeping app to be woken (§6.6), after its own checks passed: a session with a role, a public
  // app (`anonymous`, with the visitor's address key), a verified webhook or a signed cron. Works in every sleep mode
  // (an awake app answers `running`).
  router.post("/v1/dataplane/environments/:envId/apps/:appId/wake", "dataplane", async ({ req, params }) => {
    const body = await readJson<{ trigger: string; anonymous: boolean; client: string; class: string }>(req);
    const triggers: readonly WakeTrigger[] = ["request", "cron", "webhook", "status"];
    const trigger = body?.trigger as WakeTrigger;
    const client = typeof body?.client === "string" ? body.client.slice(0, 100) : "";
    const requestClass = body?.class ?? "";
    if (
      !triggers.includes(trigger) ||
      typeof body?.anonymous !== "boolean" ||
      (requestClass !== "" && !REQUEST_CLASSES.includes(requestClass as RequestClass))
    ) {
      return jsonResponse({ error: "invalid_wake" }, 400);
    }
    const app = await store.apps.getById(params["appId"]!);
    if (!containerRuntime || !app || app.env_id !== params["envId"]) {
      return jsonResponse({ state: "refused", reason: "not_found", retry_after: 60, message: "No such app" }, 404);
    }
    const answer = await containerRuntime.wake(app, {
      trigger: body.anonymous ? "anonymous" : trigger,
      anonymous: body.anonymous,
      client,
      requestClass,
    });
    return jsonResponse(answer, wakeStatus(answer));
  });

  // Backchannel exchange of the one-time code an IAP received on its /__easier/callback.
  router.post("/v1/auth/exchange", "dataplane", async ({ req, dataplane }) => {
    const body = await readJson<{ code: string; app_id: string }>(req);
    if (typeof body?.code !== "string" || typeof body.app_id !== "string" || !body.code || !body.app_id) {
      return jsonResponse({ error: "invalid_request" }, 400);
    }
    // Only the app's own environment may redeem its codes; checked before the (single-use) code is consumed, and the
    // consumption itself is constrained to the app and the environment.
    const app = await store.apps.getById(body.app_id);
    if (!app) return jsonResponse({ error: "app_not_found" }, 404);
    if (dataplane.envId !== null && app.env_id !== dataplane.envId) {
      noteDataPlaneRefusal(
        dataplane.prefix,
        `${dataplane.prefix}: env mismatch (it belongs to ${dataplane.envId}; auth code exchange for app ${app.id} ` +
          `of ${app.env_id})`,
      );
      return jsonResponse({ error: "dataplane_env_mismatch" }, 403);
    }
    const user = await store.sessions.consumeAuthCode(body.code, app.id, dataplane.envId);
    if (!user) return jsonResponse({ error: "invalid_or_expired_code" }, 401);
    const role = await store.apps.roleOf(app, user);
    if (!role) return jsonResponse({ error: "access_denied" }, 403);
    // The visitor's own day-7 activity (docs/operations/funnel.md); never fails the sign-in. Their visit itself comes
    // with the IAP's next activity report.
    await store.activation
      .noteSignIn(user)
      .catch((err) => console.error("[funnel] recording an app sign-in failed:", err));
    return jsonResponse({
      user_id: user.id,
      email: user.email,
      display_name: user.display_name,
      org_domain: user.org_domain,
      role,
      session_ver: user.session_ver,
    });
  });
}
