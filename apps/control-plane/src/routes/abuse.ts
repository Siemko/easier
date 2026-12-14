import { notifyOperatorsOfAbuseReport, notifyOperatorsOfPublicSharingRequest } from "../abuse-email.ts";
import { optionalString, readForm, readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { htmlCsp, htmlResponse, jsonResponse } from "../http/respond.ts";
import { isOperator } from "../operators.ts";
import { renderReportAbusePage, renderReportReceivedPage, USER_REPORT_REASONS } from "../report-page.ts";
import { hashReporterIp } from "../store/abuse.ts";
import type { AbuseReportReason, AbuseReportStatus, AppRecord } from "../store/records.ts";

const ALLOWED_USER_REASONS: ReadonlySet<string> = new Set(USER_REPORT_REASONS.map((r) => r.value));
const FOREIGN_FORM_HTML = "<h1>Request refused</h1><p>This form must be submitted from Easier's abuse report page.</p>";

function sanitizePagePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith("/") || trimmed.startsWith("//") || /[\r\n]/.test(trimmed)) return "";
  return trimmed.slice(0, 512);
}

function extractHost(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    if (/^https?:\/\//i.test(trimmed)) return new URL(trimmed).hostname.toLowerCase();
  } catch {
    // fall through to plain host parsing
  }
  return trimmed.replace(/\/.*$/, "").replace(/:\d+$/, "").toLowerCase();
}

function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]?.trim() ?? "";
  return req.headers.get("x-real-ip")?.trim() ?? "";
}

function requireOperator(session: {
  readonly user: { readonly email: string };
  readonly actorType: "human" | "agent";
  readonly tokenKind: string;
}): Response | null {
  if (session.actorType === "agent" || session.tokenKind === "service") {
    return jsonResponse({ error: "agents_cannot_use_ops" }, 403);
  }
  if (!isOperator(session.user.email)) return jsonResponse({ error: "operator_only" }, 403);
  return null;
}

/**
 * Abuse reporting (public form + API), free-account public-sharing review requests, and operator Trust & Safety
 * endpoints (`/v1/ops/abuse/*`).
 */
export function registerAbuseRoutes(router: AppRouter, ctx: AppContext): void {
  const { store, config } = ctx;

  const resolveReportedApp = async (appParam: string, hostParam: string): Promise<AppRecord | null> => {
    if (appParam) {
      const byKey = await store.abuse.findAppByKey(appParam);
      if (byKey && byKey.state !== "deleted") return byKey;
    }
    const host = extractHost(hostParam);
    if (host) {
      const byHost = await store.abuse.findAppByKey(host);
      if (byHost && byHost.state !== "deleted") return byHost;
    }
    return null;
  };

  // ---------------------------------------------------------------------------------------------------------------
  // Public abuse report form (served on the control plane origin, targeted by IAP's /__easier/report & header)

  router.get("/report", "public", async ({ url }) => {
    const appParam = (url.searchParams.get("app") ?? "").trim();
    const hostParam = (url.searchParams.get("host") ?? "").trim();
    const pagePath = sanitizePagePath(url.searchParams.get("path") ?? "");
    const app = await resolveReportedApp(appParam, hostParam);
    // Never reveal a restricted/org app's hostname or slug from an opaque id lookup.
    const visibleHost = app && app.visibility === "public" ? app.hostname : extractHost(hostParam);
    return htmlResponse(
      renderReportAbusePage({
        appId: app ? app.id : "",
        appHost: visibleHost,
        pagePath,
      }),
      200,
      { "Content-Security-Policy": htmlCsp([]) },
    );
  });

  router.post("/report", "public", async ({ req }) => {
    if (!ctx.isTrustedFormOrigin(req)) return htmlResponse(FOREIGN_FORM_HTML, 403);
    const form = await readForm(req);
    if (!form) return htmlResponse("<h1>Invalid form submission</h1>", 400);

    // Honeypot: bots filling the hidden field get a silent 200 with no report or email.
    if (String(form.get("website") ?? "").trim()) {
      return htmlResponse(renderReportReceivedPage({ reportId: "", target: "" }), 200);
    }

    const appParam = String(form.get("app") ?? "").trim();
    const hostParam = String(form.get("host") ?? "").trim();
    const pagePath = sanitizePagePath(String(form.get("path") ?? ""));
    const reason = String(form.get("reason") ?? "other").trim();
    const details = String(form.get("details") ?? "").trim();
    const reporterEmail = String(form.get("reporter_email") ?? "").trim();

    const app = await resolveReportedApp(appParam, hostParam);
    const cleanHost = extractHost(hostParam);
    if (!app && !cleanHost) {
      return htmlResponse(
        renderReportAbusePage({
          appId: appParam,
          appHost: hostParam,
          pagePath,
          reason,
          details,
          reporterEmail,
          error: "Enter the URL or hostname of the app you are reporting.",
        }),
        400,
        { "Content-Security-Policy": htmlCsp([]) },
      );
    }
    if (!ALLOWED_USER_REASONS.has(reason)) {
      return htmlResponse(
        renderReportAbusePage({
          appId: app?.id ?? "",
          appHost: app?.visibility === "public" ? app.hostname : cleanHost,
          pagePath,
          reason: "other",
          details,
          reporterEmail,
          error: "Choose a valid abuse category.",
        }),
        400,
        { "Content-Security-Policy": htmlCsp([]) },
      );
    }

    const ipHash = hashReporterIp(clientIp(req));
    if (!(await store.abuse.checkReportRateLimit(ipHash, app?.id ?? ""))) {
      return htmlResponse(
        renderReportAbusePage({
          appId: app?.id ?? "",
          appHost: app?.visibility === "public" ? app.hostname : cleanHost,
          pagePath,
          reason,
          details,
          reporterEmail,
          error: "Too many reports submitted recently. Please try again later.",
        }),
        429,
        { "Content-Security-Policy": htmlCsp([]) },
      );
    }

    const report = await store.abuse.createReport({
      app,
      appHostnameFallback: cleanHost,
      source: "user",
      reason: reason as AbuseReportReason,
      details,
      pagePath,
      reporterEmail,
      reporterIpHash: ipHash,
    });
    const notified = await notifyOperatorsOfAbuseReport(report, {
      webOrigin: config.webOrigin,
      send: config.emailSender,
    });
    await store.abuse.markReportNotified(report.id, notified);

    const visibleTarget = app && app.visibility === "public" ? app.hostname : cleanHost;
    return htmlResponse(renderReportReceivedPage({ reportId: report.id, target: visibleTarget }), 200, {
      "Content-Security-Policy": htmlCsp([]),
    });
  });

  // JSON endpoint for programmatic abuse reporting (same validation, rate limits and operator email).
  router.post("/v1/abuse/reports", "public", async ({ req }) => {
    const body = await readJson<{
      app?: string;
      host?: string;
      path?: string;
      reason?: string;
      details?: string;
      reporter_email?: string;
    }>(req);
    if (!body) return jsonResponse({ error: "invalid_json" }, 400);
    const appParam = optionalString(body.app) ?? "";
    const hostParam = optionalString(body.host) ?? "";
    const cleanHost = extractHost(hostParam);
    const app = await resolveReportedApp(appParam, hostParam);
    if (!app && !cleanHost) {
      return jsonResponse({ error: "app_or_host_required", message: "Provide an app id/slug or hostname." }, 400);
    }
    const reason = (optionalString(body.reason) ?? "other").toLowerCase();
    if (!ALLOWED_USER_REASONS.has(reason)) {
      return jsonResponse(
        { error: "invalid_reason", message: `reason must be one of ${[...ALLOWED_USER_REASONS].join(", ")}` },
        400,
      );
    }
    const ipHash = hashReporterIp(clientIp(req));
    if (!(await store.abuse.checkReportRateLimit(ipHash, app?.id ?? ""))) {
      return jsonResponse({ error: "rate_limited", message: "Too many abuse reports recently. Try again later." }, 429);
    }
    const report = await store.abuse.createReport({
      app,
      appHostnameFallback: cleanHost,
      source: "user",
      reason: reason as AbuseReportReason,
      details: optionalString(body.details) ?? "",
      pagePath: sanitizePagePath(optionalString(body.path) ?? ""),
      reporterEmail: optionalString(body.reporter_email) ?? "",
      reporterIpHash: ipHash,
    });
    const notified = await notifyOperatorsOfAbuseReport(report, {
      webOrigin: config.webOrigin,
      send: config.emailSender,
    });
    await store.abuse.markReportNotified(report.id, notified);
    return jsonResponse(
      {
        report: {
          id: report.id,
          status: report.status,
          created_at: report.created_at,
          notified: notified.delivered,
        },
      },
      201,
    );
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Free-plan account public-sharing review request

  router.post("/v1/me/public-sharing-review", "session", async ({ req, session }) => {
    if (session.actorType === "agent" || session.tokenKind === "service") {
      return jsonResponse({ error: "agents_cannot_request_review" }, 403);
    }
    const body = await readJson<{ note?: string }>(req);
    const note = optionalString(body?.note) ?? "";
    const outcome = await store.abuse.requestPublicSharingReview(session.user, note);
    if (outcome.status === "already_approved") {
      return jsonResponse({
        status: "already_approved",
        public_sharing: outcome.eligibility,
        message: "Your account can already share apps publicly.",
      });
    }
    if (outcome.status === "already_pending") {
      return jsonResponse({
        status: "pending",
        requested_at: outcome.requested_at,
        message: "Your review request is already pending. An operator will review your account shortly.",
      });
    }
    await notifyOperatorsOfPublicSharingRequest(
      {
        userId: session.user.id,
        email: session.user.email,
        orgDomain: session.user.org_domain,
        note: outcome.note,
        appCount: outcome.app_count,
      },
      { webOrigin: config.webOrigin, send: config.emailSender },
    );
    return jsonResponse(
      {
        status: "requested",
        requested_at: outcome.requested_at,
        message: "Review request sent to the Easier team. You'll be able to share publicly once approved.",
      },
      202,
    );
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Operator Trust & Safety API (/v1/ops/abuse/*)

  router.get("/v1/ops/abuse/overview", "session", async ({ url, session }) => {
    const denied = requireOperator(session);
    if (denied) return denied;
    const rawStatus = url.searchParams.get("status") ?? "open";
    const status: AbuseReportStatus | "all" =
      rawStatus === "resolved" || rawStatus === "dismissed" || rawStatus === "all" ? rawStatus : "open";
    const [reports, pending_reviews, suspended_accounts, held_apps] = await Promise.all([
      store.abuse.listReports({ status }),
      store.abuse.listPendingReviews(),
      store.abuse.listSuspendedAccounts(),
      store.abuse.listFlaggedOrQuarantinedApps(),
    ]);
    return jsonResponse(
      {
        reports,
        pending_reviews,
        suspended_accounts,
        held_apps: held_apps.map(({ container_token: _, ...app }) => ({ ...app, url: ctx.appUrl(app.hostname) })),
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  router.get("/v1/ops/abuse/reports", "session", async ({ url, session }) => {
    const denied = requireOperator(session);
    if (denied) return denied;
    const rawStatus = url.searchParams.get("status") ?? "open";
    const status: AbuseReportStatus | "all" =
      rawStatus === "resolved" || rawStatus === "dismissed" || rawStatus === "all" ? rawStatus : "open";
    return jsonResponse({ reports: await store.abuse.listReports({ status }) }, 200, { "Cache-Control": "no-store" });
  });

  router.post("/v1/ops/abuse/reports/:id/resolve", "session", async ({ req, params, session }) => {
    const denied = requireOperator(session);
    if (denied) return denied;
    const body = await readJson<{ status?: string; note?: string }>(req);
    const status = body?.status === "dismissed" ? "dismissed" : "resolved";
    const report = await store.abuse.resolveReport(params["id"]!, status, session.user.email, optionalString(body?.note) ?? "");
    return jsonResponse({ report });
  });

  router.get("/v1/ops/abuse/accounts/:key", "session", async ({ params, session }) => {
    const denied = requireOperator(session);
    if (denied) return denied;
    const account = await store.abuse.getAccountDetails(decodeURIComponent(params["key"]!));
    if (!account) return jsonResponse({ error: "user_not_found" }, 404);
    return jsonResponse({ account }, 200, { "Cache-Control": "no-store" });
  });

  router.post("/v1/ops/abuse/accounts/:key/approve-public-sharing", "session", async ({ req, params, session }) => {
    const denied = requireOperator(session);
    if (denied) return denied;
    const body = await readJson<{ reason?: string }>(req);
    const res = await store.abuse.approvePublicSharing(
      decodeURIComponent(params["key"]!),
      session.user.email,
      optionalString(body?.reason) ?? "",
    );
    return jsonResponse(res);
  });

  router.post("/v1/ops/abuse/accounts/:key/revoke-public-sharing", "session", async ({ req, params, session }) => {
    const denied = requireOperator(session);
    if (denied) return denied;
    const body = await readJson<{ reason?: string }>(req);
    const res = await store.abuse.revokePublicSharing(
      decodeURIComponent(params["key"]!),
      session.user.email,
      optionalString(body?.reason) ?? "",
    );
    return jsonResponse(res);
  });

  router.post("/v1/ops/abuse/accounts/:key/suspend", "session", async ({ req, params, session }) => {
    const denied = requireOperator(session);
    if (denied) return denied;
    const body = await readJson<{ reason?: string }>(req);
    const containers = ctx.containerRuntime;
    const res = await store.abuse.suspendAccount(
      decodeURIComponent(params["key"]!),
      session.user.email,
      optionalString(body?.reason) ?? "",
      {
        stopContainerInTx: containers ? (tx, app) => containers.stopAppInTx(tx, app.id, session.user) : undefined,
      },
    );
    containers?.kick();
    return jsonResponse(res);
  });

  router.post("/v1/ops/abuse/accounts/:key/unsuspend", "session", async ({ req, params, session }) => {
    const denied = requireOperator(session);
    if (denied) return denied;
    const body = await readJson<{ reason?: string }>(req);
    const res = await store.abuse.unsuspendAccount(
      decodeURIComponent(params["key"]!),
      session.user.email,
      optionalString(body?.reason) ?? "",
    );
    return jsonResponse(res);
  });

  router.post("/v1/ops/abuse/apps/:id/quarantine", "session", async ({ req, params, session }) => {
    const denied = requireOperator(session);
    if (denied) return denied;
    const body = await readJson<{ reason?: string }>(req);
    const containers = ctx.containerRuntime;
    const app = await store.abuse.operatorQuarantineApp(
      decodeURIComponent(params["id"]!),
      session.user.email,
      optionalString(body?.reason) ?? "",
      {
        stopContainerInTx: containers ? (tx, a) => containers.stopAppInTx(tx, a.id, session.user) : undefined,
      },
    );
    containers?.kick();
    const { container_token: _, ...view } = app;
    return jsonResponse({ app: { ...view, url: ctx.appUrl(app.hostname) } });
  });

  router.post("/v1/ops/abuse/apps/:id/resume", "session", async ({ req, params, session }) => {
    const denied = requireOperator(session);
    if (denied) return denied;
    const body = await readJson<{ reason?: string }>(req);
    const containers = ctx.containerRuntime;
    const target = await store.abuse.findAppByKey(decodeURIComponent(params["id"]!));
    if (!target || target.state === "deleted") return jsonResponse({ error: "app_not_found" }, 404);
    const restart = target.state === "quarantined" && (await containers?.prepareResume(target, session.user));
    const app = await store.abuse.operatorResumeApp(
      target.id,
      session.user.email,
      optionalString(body?.reason) ?? "",
      {
        resumeContainerInTx: restart ? (tx, a) => containers!.resumeInTx(tx, a, session.user) : undefined,
      },
    );
    containers?.kick();
    const { container_token: _, ...view } = app;
    return jsonResponse({ app: { ...view, url: ctx.appUrl(app.hostname) } });
  });

  router.post("/v1/ops/abuse/apps/:id/clear-flag", "session", async ({ req, params, session }) => {
    const denied = requireOperator(session);
    if (denied) return denied;
    const body = await readJson<{ reason?: string }>(req);
    const app = await store.abuse.clearAppContentFlag(
      decodeURIComponent(params["id"]!),
      session.user.email,
      optionalString(body?.reason) ?? "",
    );
    const { container_token: _, ...view } = app;
    return jsonResponse({ app: { ...view, url: ctx.appUrl(app.hostname) } });
  });
}
