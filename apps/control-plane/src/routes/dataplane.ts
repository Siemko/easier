import { readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import type { ActivityReport } from "../store/index.ts";

const TASK_ARN = /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]{1,255}\/[A-Za-z0-9]{1,64}$/;
const MAX_REPORTED_APPS = 10_000;

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** A report as the IAP sends it (see services/iap/internal/activity), or null when malformed. */
function parseReport(body: unknown): ActivityReport | null {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b["task_arn"] !== "string" || !TASK_ARN.test(b["task_arn"])) return null;
  if (!isCount(b["seq"]) || b["seq"] === 0 || (b["bye"] !== undefined && typeof b["bye"] !== "boolean")) return null;
  const apps = b["apps"] ?? {};
  if (typeof apps !== "object" || Array.isArray(apps)) return null;
  const entries = Object.entries(apps as Record<string, unknown>);
  if (entries.length > MAX_REPORTED_APPS) return null;
  const out: Record<string, ActivityReport["apps"][string]> = {};
  for (const [appId, raw] of entries) {
    const line = raw as Record<string, unknown> | null;
    const auth = line?.["ms_since_last_authenticated_request"];
    if (!line || !isCount(line["ms_since_last_request"]) || !isCount(line["in_flight"])) return null;
    if (auth !== undefined && auth !== null && !isCount(auth)) return null;
    out[appId] = {
      ms_since_last_request: line["ms_since_last_request"],
      in_flight: line["in_flight"],
      ...(isCount(auth) ? { ms_since_last_authenticated_request: auth } : {}),
    };
  }
  return { task_arn: b["task_arn"], seq: b["seq"], bye: b["bye"] === true, apps: out };
}

/** IAP-facing endpoints, authenticated with EASIER_DATAPLANE_TOKEN. */
export function registerDataPlaneRoutes(router: AppRouter, { store, sse, containerRuntime }: AppContext): void {
  const now = () => containerRuntime?.now() ?? Date.now();

  router.get("/v1/dataplane/environments/:envId/stream", "dataplane", async ({ req, url, params }) => {
    const envId = params["envId"]!;
    const snapshotOnly = url.searchParams.get("oneshot") === "1";
    // An IAP on ECS registers as a member (its activity reports count for sleep decisions) before it gets any route.
    const task = req.headers.get("x-easier-iap-task");
    if (task) {
      if (TASK_ARN.test(task)) await store.iapActivity.register(envId, task, now());
      else console.warn(`[dataplane] ignoring a malformed X-Easier-Iap-Task: ${task.slice(0, 200)}`);
    }
    return sse.subscribe(envId, () => store.dataplane.snapshot(envId), !snapshotOnly);
  });

  // Activity reports of the environment's IAPs (docs/design/4b-ecs-efs.md §6.4): a cumulative snapshot every minute,
  // and a last one with `bye` on graceful shutdown.
  router.post("/v1/dataplane/environments/:envId/activity", "dataplane", async ({ req, params }) => {
    const report = parseReport(await readJson<Record<string, unknown>>(req, 2 * 1024 * 1024));
    if (!report) return jsonResponse({ error: "invalid_report" }, 400);
    const outcome = await store.iapActivity.report(params["envId"]!, report, now());
    return outcome === "ok" ? new Response(null, { status: 204 }) : jsonResponse({ error: outcome }, 409);
  });

  // Backchannel exchange of the one-time code an IAP received on its /__easier/callback.
  router.post("/v1/auth/exchange", "dataplane", async ({ req }) => {
    const body = await readJson<{ code: string; app_id: string }>(req);
    if (typeof body?.code !== "string" || typeof body.app_id !== "string" || !body.code || !body.app_id) {
      return jsonResponse({ error: "invalid_request" }, 400);
    }
    const user = await store.sessions.consumeAuthCode(body.code, body.app_id);
    if (!user) return jsonResponse({ error: "invalid_or_expired_code" }, 401);
    const app = await store.apps.getById(body.app_id);
    if (!app) return jsonResponse({ error: "app_not_found" }, 404);
    const role = await store.apps.roleOf(app, user);
    if (!role) return jsonResponse({ error: "access_denied" }, 403);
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
