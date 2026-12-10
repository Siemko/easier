import { Database } from "bun:sqlite";
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AwsReconciler, AwsReconcilerLive } from "@easier/aws-reconciler";
import type { AppRole, Visibility } from "@easier/schema";
import { Effect } from "effect";
import pkg from "../package.json" with { type: "json" };
import {
  renderCheckInboxPage,
  renderLoginPage,
  renderMagicConfirmPage,
  renderRequestAccessPage,
} from "./auth-pages.ts";
import { buildProjectIfNeeded, cloneRepo, createDeployPipeline } from "./deploy.ts";
import { collectDirFiles, decodeDeployFiles } from "./files.ts";
import { sendMagicLinkEmail } from "./mailer.ts";
import { runCommand } from "./process.ts";
import type { IapSseHub } from "./sse.ts";
import { DomainError, type AppRecord, type ControlPlaneStore, type UserRecord } from "./store.ts";

export interface ControlPlaneConfig {
  readonly iapPort: number;
  readonly webOrigin: string;
}

const MAX_DEPLOY_BODY_BYTES = 25 * 1024 * 1024;

type Session = { readonly user: UserRecord; readonly actorType: "human" | "agent" };

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.get("cookie") ?? "";
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      // Ignore malformed cookie values instead of failing the whole request.
    }
  }
  return out;
}

function withCors(res: Response, origin: string | null, allowedOrigins: ReadonlySet<string>): Response {
  if (!origin || !allowedOrigins.has(origin)) return res;
  const headers = new Headers(res.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Credentials", "true");
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  headers.set("Vary", "Origin");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

function htmlResponse(html: string, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
      ...extraHeaders,
    },
  });
}

/** Parses a JSON body, returning null for missing/invalid JSON or non-object bodies. */
async function readJson<T extends object>(req: Request): Promise<Partial<T> | null> {
  const body = (await req.json().catch(() => null)) as unknown;
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Partial<T>) : null;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

async function readForm(req: Request) {
  return req.formData().catch(() => null);
}

export function createControlPlaneHandler(
  store: ControlPlaneStore,
  sse: IapSseHub,
  config: ControlPlaneConfig = { iapPort: 8080, webOrigin: "http://localhost:3000" },
): (req: Request) => Promise<Response> {
  const resolveSessionUser = async (req: Request): Promise<Session | null> => {
    const authHeader = req.headers.get("authorization");
    if (authHeader?.startsWith("Bearer ")) {
      return store.resolveToken(authHeader.slice("Bearer ".length).trim());
    }
    const cookieToken = parseCookies(req)["easier_cp_sess"];
    return cookieToken ? store.resolveToken(cookieToken) : null;
  };

  const appUrlFor = (hostname: string) =>
    hostname.endsWith(".localhost") ? `http://${hostname}:${config.iapPort}` : `https://${hostname}`;
  const approvalUrlFor = (approvalId: string) => `${config.webOrigin}/?approve=${encodeURIComponent(approvalId)}`;
  const deploys = createDeployPipeline(store, sse);
  const isProduction = process.env["NODE_ENV"] === "production";

  const cpCookieHeader = (cpToken: string) =>
    `easier_cp_sess=${encodeURIComponent(cpToken)}; Path=/; HttpOnly; SameSite=${isProduction ? "Strict; Secure" : "Lax"}`;
  const cpClearCookieHeader = () =>
    `easier_cp_sess=; Path=/; Max-Age=0; HttpOnly; SameSite=${isProduction ? "Strict; Secure" : "Lax"}`;

  const issueCallbackRedirect = (appHostname: string, code: string, returnTo: string, cpToken?: string): Response => {
    const callbackUrl = new URL(`/__easier/callback`, appUrlFor(appHostname));
    callbackUrl.searchParams.set("code", code);
    callbackUrl.searchParams.set("return_to", returnTo || "/");
    const headers: Record<string, string> = { Location: callbackUrl.toString() };
    if (cpToken) {
      headers["Set-Cookie"] = cpCookieHeader(cpToken);
    }
    return new Response(null, { status: 302, headers });
  };

  const allowedOrigins = new Set<string>([config.webOrigin, "https://easier.sh", "https://www.easier.sh"]);

  const isDevAuthEnabled = () => process.env["EASIER_DEV_AUTH"] === "true" && process.env["NODE_ENV"] !== "production";

  const verifyDataPlaneBearer = (req: Request): boolean => {
    const expected = process.env["EASIER_DATAPLANE_TOKEN"] ?? "";
    if (!expected) {
      return process.env["NODE_ENV"] !== "production";
    }
    const auth = req.headers.get("authorization") ?? "";
    if (!auth.startsWith("Bearer ")) return false;
    const got = auth.slice("Bearer ".length).trim();
    if (got.length !== expected.length) return false;
    return timingSafeEqual(Buffer.from(got), Buffer.from(expected));
  };

  /** Resolves an app by id or slug and checks the session's access; returns an error Response otherwise. */
  const loadApp = async (appKey: string, session: Session, need: "view" | "edit"): Promise<AppRecord | Response> => {
    const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
    if (!app || app.state === "deleted") return jsonResponse({ error: "app_not_found" }, 404);
    const allowed =
      need === "edit" ? await store.canEdit(app, session.user) : await store.evaluateUserRole(app, session.user);
    return allowed ? app : jsonResponse({ error: "forbidden" }, 403);
  };

  const appPayload = async (app: AppRecord) => ({
    ...app,
    url: appUrlFor(app.hostname),
    grants: await store.getGrants(app.id),
  });

  const errorResponse = (err: unknown): Response => {
    if (err instanceof DomainError) {
      return jsonResponse({ error: err.code, message: err.message, ...err.details }, err.status);
    }
    console.error("[control-plane] unhandled error:", err);
    return jsonResponse({ error: "internal_error" }, 500);
  };

  const route = async (req: Request, reqOrigin: string | null): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;

    // 1. Health & Meta
    if (req.method === "GET" && path === "/healthz") {
      return jsonResponse({
        ok: true,
        service: "easier-control-plane",
        version: pkg.version,
        db: store.db.kind,
        iap_subscribers: sse.subscriberCount(),
      });
    }

    if (req.method === "GET" && path === "/v1/meta") {
      return jsonResponse({
        service: "easier-control-plane",
        version: pkg.version,
        app_domain: store.appDomain,
        iap_port: config.iapPort,
      });
    }

    // 1b. GitHub push auto-deploy & ACL-inherited PR previews (requires verified X-Hub-Signature-256)
    if (req.method === "POST" && path === "/v1/git/github-webhook") {
      const ghSecret = process.env["EASIER_GITHUB_WEBHOOK_SECRET"] ?? "";
      if (!ghSecret) {
        return jsonResponse({ error: "github_webhook_not_configured" }, 503);
      }
      const rawBody = await req.text();
      const sigHeader = req.headers.get("x-hub-signature-256") ?? "";
      if (!sigHeader.startsWith("sha256=")) {
        return jsonResponse({ error: "missing_webhook_signature" }, 401);
      }
      const expectedHex = createHmac("sha256", ghSecret).update(rawBody).digest("hex");
      const gotHex = sigHeader.slice("sha256=".length);
      if (gotHex.length !== expectedHex.length || !timingSafeEqual(Buffer.from(gotHex), Buffer.from(expectedHex))) {
        return jsonResponse({ error: "invalid_webhook_signature" }, 401);
      }

      const event = req.headers.get("x-github-event") ?? "";
      let payload: {
        ref?: string;
        action?: string;
        number?: number;
        repository?: { html_url?: string };
        pull_request?: { head?: { ref?: string } };
      } | null;
      try {
        payload = JSON.parse(rawBody || "null");
      } catch {
        return jsonResponse({ error: "invalid_json" }, 400);
      }

      const repoUrl = payload?.repository?.html_url;
      if (!repoUrl) return jsonResponse({ ok: true, ignored: "no_repository" });

      const isMainPush =
        event === "push" && (payload?.ref === "refs/heads/main" || payload?.ref === "refs/heads/master");
      const prNumber = payload?.number;
      const isPrUpdate =
        event === "pull_request" &&
        (payload?.action === "opened" || payload?.action === "synchronize") &&
        typeof prNumber === "number" &&
        Number.isInteger(prNumber) &&
        prNumber > 0;
      if (!isMainPush && !isPrUpdate) return jsonResponse({ ok: true, event, ignored: "event" });

      const matchedApps = await store.findAppsByGitRepo(repoUrl);
      if (matchedApps.length === 0) return jsonResponse({ ok: true, matched: 0 });

      const cloneAndDeploy = async (targetApp: AppRecord, branch?: string) => {
        const owner = await store.getUserById(targetApp.owner_user_id);
        if (!owner) return;
        const tmpDir = mkdtempSync(join(tmpdir(), "easier-gh-hook-"));
        try {
          const repoDir = join(tmpDir, "repo");
          await cloneRepo(repoUrl, repoDir, branch);
          const files = collectDirFiles(await buildProjectIfNeeded(repoDir));
          if (Object.keys(files).length === 0) return;
          await deploys.publish(targetApp, owner, "git", files);
        } finally {
          rmSync(tmpDir, { recursive: true, force: true });
        }
      };

      // GitHub times out webhooks after ~10s: acknowledge now, clone/build/deploy in the background.
      const deployOne = async (parent: AppRecord) => {
        if (isMainPush) return cloneAndDeploy(parent);
        const owner = await store.getUserById(parent.owner_user_id);
        if (!owner) return;
        const { app: preview, created } = await store.createOrGetApp(owner, `pr-${prNumber}-${parent.slug}`);
        // Never hijack another user's existing app slug.
        if (!created && preview.owner_user_id !== owner.id) return;
        await store.copyAclToPreviewApp(parent.id, preview.id);
        await cloneAndDeploy((await store.getAppById(preview.id))!, payload?.pull_request?.head?.ref);
      };
      void (async () => {
        // One failing app must not stop the rest of the batch.
        for (const app of matchedApps) {
          await deployOne(app).catch((err) =>
            console.error(`[github-webhook] deploy of ${app.slug} from ${repoUrl} failed:`, err),
          );
        }
      })();
      return jsonResponse({ ok: true, event, queued: matchedApps.length }, 202);
    }

    // 2. Data Plane SSE Stream (authenticated via EASIER_DATAPLANE_TOKEN)
    const sseMatch = path.match(/^\/v1\/dataplane\/environments\/([^/]+)\/stream$/);
    if (req.method === "GET" && sseMatch) {
      if (!verifyDataPlaneBearer(req)) {
        return jsonResponse({ error: "unauthorized_dataplane" }, 401);
      }
      const envId = sseMatch[1]!;
      const snapshotOnly = url.searchParams.get("oneshot") === "1";
      return sse.subscribe(envId, () => store.buildIapSnapshot(envId), !snapshotOnly);
    }

    // 3. Data Plane Backchannel Auth Code Exchange (authenticated via EASIER_DATAPLANE_TOKEN)
    if (req.method === "POST" && path === "/v1/auth/exchange") {
      if (!verifyDataPlaneBearer(req)) {
        return jsonResponse({ error: "unauthorized_dataplane" }, 401);
      }
      const body = (await req.json().catch(() => null)) as { code?: string; app_id?: string } | null;
      if (!body?.code || !body.app_id) {
        return jsonResponse({ error: "invalid_request" }, 400);
      }
      const user = await store.consumeAuthCode(body.code, body.app_id);
      if (!user) {
        return jsonResponse({ error: "invalid_or_expired_code" }, 401);
      }
      const app = await store.getAppById(body.app_id);
      if (!app) {
        return jsonResponse({ error: "app_not_found" }, 404);
      }
      const role = await store.evaluateUserRole(app, user);
      if (!role) {
        return jsonResponse({ error: "access_denied" }, 403);
      }
      return jsonResponse({
        user_id: user.id,
        email: user.email,
        display_name: user.display_name,
        org_domain: user.org_domain,
        role,
        session_ver: user.session_ver,
      });
    }

    // 4. Auth Broker Browser Flows
    if (path === "/auth/authorize" && req.method === "GET") {
      const appId = url.searchParams.get("app") ?? "";
      const returnTo = url.searchParams.get("return_to") ?? "/";
      const app = await store.getAppById(appId);
      if (!app) {
        return htmlResponse("<h1>App not found</h1>", 404);
      }
      const session = await resolveSessionUser(req);
      if (!session) {
        return htmlResponse(renderLoginPage({ appSlug: app.slug, appId: app.id, returnTo }));
      }
      const role = await store.evaluateUserRole(app, session.user);
      if (!role) {
        return htmlResponse(
          renderRequestAccessPage({
            appSlug: app.slug,
            appId: app.id,
            ownerEmail: app.owner_email,
            userEmail: session.user.email,
          }),
          403,
        );
      }
      const code = await store.createAuthCode(app.id, session.user.id);
      return issueCallbackRedirect(app.hostname, code, returnTo);
    }

    if (path === "/auth/authorize" && req.method === "POST") {
      const form = await readForm(req);
      if (!form) return htmlResponse("<h1>Invalid form submission</h1>", 400);
      const email = String(form.get("email") ?? "")
        .trim()
        .toLowerCase();
      const appId = String(form.get("app") ?? "");
      const returnTo = String(form.get("return_to") ?? "/");
      const app = await store.getAppById(appId);
      if (!app) return htmlResponse("<h1>App not found</h1>", 404);
      if (!email || !email.includes("@")) {
        return htmlResponse(
          renderLoginPage({ appSlug: app.slug, appId: app.id, returnTo, error: "Enter a valid email address." }),
          400,
        );
      }

      // Security (C1): In production, POST /auth/authorize ALWAYS sends a verified Magic Link!
      if (!isDevAuthEnabled()) {
        const created = await store.createMagicLink(email, { appId: app.id, returnTo });
        if ("rateLimited" in created) {
          return htmlResponse("<h1>Too many requests</h1><p>Try again in a few minutes.</p>", 429);
        }
        const publicOrigin = (process.env["PUBLIC_CP_ORIGIN"] ?? "https://api.easier.sh").replace(/\/$/, "");
        const magicUrl = `${publicOrigin}/auth/magic?token=${encodeURIComponent(created.rawToken)}`;
        await sendMagicLinkEmail({ to: email, magicUrl, appSlug: app.slug });
        return htmlResponse(renderCheckInboxPage({ email, appSlug: app.slug }));
      }

      const user = await store.upsertUser(email);
      const cpToken = await store.createToken(user.id, "human");
      const role = await store.evaluateUserRole(app, user);
      if (!role) {
        return htmlResponse(
          renderRequestAccessPage({
            appSlug: app.slug,
            appId: app.id,
            ownerEmail: app.owner_email,
            userEmail: user.email,
          }),
          403,
          { "Set-Cookie": cpCookieHeader(cpToken) },
        );
      }
      const code = await store.createAuthCode(app.id, user.id);
      return issueCallbackRedirect(app.hostname, code, returnTo, cpToken);
    }

    if (path === "/auth/request-access" && req.method === "POST") {
      const session = await resolveSessionUser(req);
      const form = await readForm(req);
      const app = form ? await store.getAppById(String(form.get("app") ?? "")) : null;
      if (!session || !app) {
        return htmlResponse("<h1>Invalid access request</h1>", 400);
      }
      await store.createAccessRequest(app, session.user);
      return htmlResponse(
        renderRequestAccessPage({
          appSlug: app.slug,
          appId: app.id,
          ownerEmail: app.owner_email,
          userEmail: session.user.email,
          requested: true,
        }),
      );
    }

    if (path === "/auth/logout" && req.method === "GET") {
      const appId = url.searchParams.get("app") ?? "";
      const redirect = appId ? `/auth/authorize?app=${encodeURIComponent(appId)}` : "/";
      return new Response(null, {
        status: 302,
        headers: {
          Location: redirect,
          "Set-Cookie": cpClearCookieHeader(),
        },
      });
    }

    // 4b. Hardened Email Magic Link Auth (SHA-256 hashed, 10m TTL, rate-limited, Safe-Links-proof!)
    if (req.method === "POST" && path === "/v1/auth/magic-link/request") {
      const body = (await req.json().catch(() => null)) as {
        email?: string;
        app_id?: string;
        return_to?: string;
      } | null;
      const email = body?.email?.trim().toLowerCase() ?? "";
      if (!email || !email.includes("@")) {
        return jsonResponse({ error: "valid_email_required" }, 400);
      }

      const created = await store.createMagicLink(email, { appId: body?.app_id, returnTo: body?.return_to });
      if ("rateLimited" in created) {
        return jsonResponse(
          { error: "rate_limited", message: "Too many sign-in links requested. Try again in a few minutes." },
          429,
        );
      }

      // Security (H2): Never trust req.headers.host for magic link origin!
      const publicOrigin = (
        process.env["PUBLIC_CP_ORIGIN"] ??
        (process.env["NODE_ENV"] === "production" ? "https://api.easier.sh" : "http://localhost:4000")
      ).replace(/\/$/, "");
      const magicUrl = `${publicOrigin}/auth/magic?token=${encodeURIComponent(created.rawToken)}`;
      const app = body?.app_id ? await store.getAppById(body.app_id) : null;
      const sent = await sendMagicLinkEmail({ to: email, magicUrl, appSlug: app?.slug });

      return jsonResponse({
        ok: true,
        provider: sent.provider,
        message: `Magic sign-in link sent to ${email} (expires in 10 minutes).`,
        dev_preview_url: sent.devPreviewUrl,
      });
    }

    // GET /auth/magic?token=... — Safe-Links-proof! Peeks only, NEVER consumes on GET.
    if (req.method === "GET" && path === "/auth/magic") {
      const rawToken = url.searchParams.get("token") ?? "";
      const peeked = rawToken ? await store.peekMagicLink(rawToken) : null;
      if (!peeked) {
        return htmlResponse(
          "<h1>Link expired or already used</h1><p>Please request a new magic sign-in link.</p>",
          401,
        );
      }
      const app = peeked.app_id ? await store.getAppById(peeked.app_id) : null;
      return htmlResponse(renderMagicConfirmPage({ email: peeked.email, token: rawToken, appSlug: app?.slug }));
    }

    // POST /auth/magic/verify — Atomically consumes single-use token
    if (req.method === "POST" && path === "/auth/magic/verify") {
      const form = await readForm(req);
      const rawToken = String(form?.get("token") ?? "");
      const consumed = rawToken ? await store.consumeMagicLink(rawToken) : null;
      if (!consumed) {
        return htmlResponse(
          "<h1>Link expired or already used</h1><p>Please request a new magic sign-in link.</p>",
          401,
        );
      }
      const user = await store.upsertUser(consumed.email);
      const cpToken = await store.createToken(user.id, "human");

      if (consumed.app_id) {
        const app = await store.getAppById(consumed.app_id);
        if (!app) return htmlResponse("<h1>App not found</h1>", 404);
        const role = await store.evaluateUserRole(app, user);
        if (!role) {
          return htmlResponse(
            renderRequestAccessPage({
              appSlug: app.slug,
              appId: app.id,
              ownerEmail: app.owner_email,
              userEmail: user.email,
            }),
            403,
            { "Set-Cookie": cpCookieHeader(cpToken) },
          );
        }
        const code = await store.createAuthCode(app.id, user.id);
        return issueCallbackRedirect(app.hostname, code, consumed.return_to, cpToken);
      }

      const dashRedirect = `${config.webOrigin}/?token=${encodeURIComponent(cpToken)}`;
      return new Response(null, {
        status: 302,
        headers: {
          Location: dashRedirect,
          "Set-Cookie": cpCookieHeader(cpToken),
        },
      });
    }

    // 5. Dev-only Login API (strictly disabled in production — C1!)
    if (req.method === "POST" && path === "/v1/auth/login") {
      if (!isDevAuthEnabled()) {
        return jsonResponse(
          { error: "dev_auth_disabled", message: "Use /v1/auth/magic-link/request in production." },
          403,
        );
      }
      const body = (await req.json().catch(() => null)) as {
        email?: string;
        display_name?: string;
        actor_type?: "human" | "agent";
      } | null;
      if (!body?.email || !body.email.includes("@")) {
        return jsonResponse({ error: "valid email required" }, 400);
      }
      const actorType = body.actor_type === "agent" ? "agent" : "human";
      const user = await store.upsertUser(body.email, body.display_name);
      const token = await store.createToken(user.id, actorType);
      return jsonResponse({ token, user, actor_type: actorType }, 200, { "Set-Cookie": cpCookieHeader(token) });
    }

    // Authenticated routes
    const session = await resolveSessionUser(req);
    if (!session) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }

    // Security (HIGH-1): Cookie-authenticated mutations MUST pass strict Origin check (blocks CSRF from *.apps.easier.sh!)
    const isMutation = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    const usedBearer = (req.headers.get("authorization") ?? "").startsWith("Bearer ");
    if (isMutation && !usedBearer) {
      if (!reqOrigin || !allowedOrigins.has(reqOrigin)) {
        return jsonResponse({ error: "csrf_origin_mismatch" }, 403);
      }
    }

    if (req.method === "GET" && path === "/v1/me") {
      return jsonResponse({ user: session.user, actor_type: session.actorType });
    }

    // Human-only: mint a human-typed token for the CLI (human-only actions such as `easier env set` need it)
    if (req.method === "POST" && path === "/v1/auth/cli-tokens") {
      if (session.actorType === "agent") {
        return jsonResponse({ error: "agents_cannot_mint_tokens" }, 403);
      }
      const cliToken = await store.createToken(session.user.id, "human");
      return jsonResponse({ token: cliToken, actor_type: "human" }, 201);
    }

    // Human-only endpoint to mint scoped agent tokens (C1)
    if (req.method === "POST" && path === "/v1/auth/agent-tokens") {
      if (session.actorType === "agent") {
        return jsonResponse({ error: "agents_cannot_mint_tokens" }, 403);
      }
      const agentToken = await store.createToken(session.user.id, "agent");
      return jsonResponse({ token: agentToken, actor_type: "agent" }, 201);
    }

    // Environments & Connectors discovery (for CLI, Web BYOC Wizard & MCP agents)
    const buildCfnQuickLaunchUrl = (env: {
      slug: string;
      aws_region: string;
      external_id: string;
      app_domain: string;
      default_runtime: string;
    }) => {
      const templateUrl =
        process.env["EASIER_BYOC_TEMPLATE_URL"] ??
        "https://raw.githubusercontent.com/Siemko/easier/main/infra/byoc/cloudformation/easier-dataplane.yaml";
      const cpAccountId = process.env["EASIER_CP_ACCOUNT_ID"] ?? "378529104742";
      const q = new URLSearchParams({
        templateURL: templateUrl,
        stackName: `easier-${env.slug}`,
        param_EnvId: env.slug,
        param_ControlPlaneAccountId: cpAccountId,
        param_ExternalId: env.external_id,
        param_AppDomain: env.app_domain,
        param_DefaultRuntime: env.default_runtime,
      });
      return `https://${env.aws_region}.console.aws.amazon.com/cloudformation/home?region=${encodeURIComponent(env.aws_region)}#/stacks/quickcreate?${q.toString()}`;
    };

    if (req.method === "GET" && path === "/v1/environments") {
      const byocEnvs = (await store.listEnvironments(session.user.id)).map((e) => ({
        id: e.id,
        slug: e.slug,
        ownership: e.ownership,
        aws_account_id: e.aws_account_id,
        aws_region: e.aws_region,
        role_arn: e.role_arn,
        data_bucket: e.data_bucket,
        app_domain: e.app_domain,
        default_runtime: e.default_runtime,
        status: e.status,
        last_verified_at: e.last_verified_at,
        // Never expose external_id to agents
        ...(session.actorType === "human"
          ? { external_id: e.external_id, cfn_launch_url: buildCfnQuickLaunchUrl(e) }
          : {}),
      }));

      return jsonResponse({
        environments: [
          {
            id: "hosted-eu",
            slug: "easier-cloud-eu",
            ownership: "hosted",
            aws_region: process.env["AWS_REGION"] ?? "eu-west-1",
            app_domain: store.appDomain,
            default_runtime: "auto",
            egress_preset: "lite-proxy",
            status: "healthy",
            policy: {
              default_visibility: "restricted",
              allow_public_links: true,
              require_human_approval_for_agent_share: true,
              per_app_hard_limit_usd: 25,
            },
            connectors: [],
          },
          ...byocEnvs,
        ],
      });
    }

    if (req.method === "POST" && path === "/v1/environments") {
      if (session.actorType === "agent") {
        return jsonResponse({ error: "agents_cannot_create_environments" }, 403);
      }
      const body = (await req.json().catch(() => null)) as {
        slug?: string;
        aws_region?: string;
        app_domain?: string;
        default_runtime?: string;
      } | null;
      if (!body?.slug || !body.app_domain) {
        return jsonResponse({ error: "slug and app_domain required" }, 400);
      }
      const created = await store.createByocEnvironment(session.user.id, {
        slug: body.slug,
        aws_region: body.aws_region ?? "eu-west-1",
        app_domain: body.app_domain,
        default_runtime: body.default_runtime ?? "auto",
      });
      return jsonResponse(
        {
          environment: {
            ...created,
            cfn_launch_url: buildCfnQuickLaunchUrl(created),
          },
        },
        201,
      );
    }

    const envVerifyMatch = path.match(/^\/v1\/environments\/([^/]+)\/verify$/);
    if (req.method === "POST" && envVerifyMatch) {
      if (session.actorType === "agent") {
        return jsonResponse({ error: "agents_cannot_verify_environments" }, 403);
      }
      const envId = envVerifyMatch[1]!;
      const env = await store.getEnvironmentById(envId);
      if (!env || env.owner_user_id !== session.user.id) {
        return jsonResponse({ error: "environment_not_found" }, 404);
      }
      const body = (await req.json().catch(() => null)) as {
        role_arn?: string;
        data_bucket?: string;
        aws_account_id?: string;
      } | null;
      if (!body?.role_arn) {
        return jsonResponse({ error: "role_arn required" }, 400);
      }
      const accountMatch = body.role_arn.match(/^arn:aws:iam::(\d{12}):role\//);
      const accountId = body.aws_account_id?.trim() || accountMatch?.[1] || "";

      const verifyProgram = Effect.gen(function* () {
        const rec = yield* AwsReconciler;
        return yield* rec.verifyEnvironmentRole({
          accountId,
          region: env.aws_region,
          roleArn: body.role_arn!.trim(),
          externalId: env.external_id,
        });
      }).pipe(Effect.provide(AwsReconcilerLive));

      try {
        const res = await Effect.runPromise(verifyProgram);
        const updated = await store.markEnvironmentVerified(env.id, {
          role_arn: body.role_arn.trim(),
          data_bucket: body.data_bucket?.trim() ?? "",
          aws_account_id: accountId,
        });
        return jsonResponse({ verified: true, assumed_role_arn: res.assumedRoleArn, environment: updated });
      } catch (err) {
        return jsonResponse(
          {
            verified: false,
            error: "sts_assume_role_failed",
            message: err instanceof Error ? err.message : String(err),
          },
          400,
        );
      }
    }

    const envDeleteMatch = path.match(/^\/v1\/environments\/([^/]+)$/);
    if (req.method === "DELETE" && envDeleteMatch) {
      if (session.actorType === "agent") {
        return jsonResponse({ error: "forbidden" }, 403);
      }
      await store.deleteEnvironment(envDeleteMatch[1]!, session.user.id);
      return jsonResponse({ ok: true });
    }

    if (req.method === "GET" && path === "/v1/connectors") {
      const connectors = (await store.listConnectors(session.user.id)).map((c) => ({
        ...c,
        proxy_url: `http://127.0.0.1:${config.iapPort}/__easier/connectors/${c.name}`,
      }));
      return jsonResponse({ env_id: store.defaultEnvId, connectors });
    }

    if (req.method === "POST" && path === "/v1/connectors") {
      if (session.actorType === "agent") {
        return jsonResponse({ error: "agents_cannot_create_connectors" }, 403);
      }
      const body = (await req.json().catch(() => null)) as {
        name?: string;
        target_base_url?: string;
        allowed_methods?: string[];
        allowed_path_prefixes?: string[];
        auth_header_name?: string;
        auth_header_prefix?: string;
        docs?: string;
        secret_value?: string;
      } | null;
      if (!body?.name || !body.target_base_url) {
        return jsonResponse({ error: "name and target_base_url required" }, 400);
      }
      // Security (C4): Require https:// and block SSRF targets (localhost, metadata, private IPs)
      try {
        const parsed = new URL(body.target_base_url);
        const h = parsed.hostname.toLowerCase();
        const isBlockedHost =
          parsed.protocol !== "https:" ||
          h === "localhost" ||
          h.endsWith(".internal") ||
          h.startsWith("127.") ||
          h.startsWith("169.254.") ||
          h.startsWith("10.") ||
          h.startsWith("192.168.") ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
          h.includes(":");
        if (isBlockedHost) {
          return jsonResponse({ error: "connector_target_must_be_public_https" }, 400);
        }
      } catch {
        return jsonResponse({ error: "invalid_target_base_url" }, 400);
      }
      {
        const connector = await store.upsertConnector({
          name: body.name,
          owner_user_id: session.user.id,
          target_base_url: body.target_base_url,
          allowed_methods: body.allowed_methods,
          allowed_path_prefixes: body.allowed_path_prefixes,
          auth_header_name: body.auth_header_name,
          auth_header_prefix: body.auth_header_prefix,
          docs: body.docs,
          secret_value: body.secret_value,
        });
        sse.broadcast({ type: "connector.upsert", connector }, connector.env_id);
        return jsonResponse(
          {
            connector: {
              ...connector,
              proxy_url: `http://127.0.0.1:${config.iapPort}/__easier/connectors/${connector.name}`,
            },
          },
          201,
        );
      }
    }

    const conToggleMatch = path.match(/^\/v1\/connectors\/([^/]+)\/(revoke|enable)$/);
    if (req.method === "POST" && conToggleMatch) {
      if (session.actorType === "agent") {
        return jsonResponse({ error: "agents_cannot_modify_connectors" }, 403);
      }
      const conName = safeDecode(conToggleMatch[1]!);
      const revoked = conToggleMatch[2] === "revoke";
      const updated = await store.setConnectorRevoked(conName, revoked, session.user.id);
      if (!updated) return jsonResponse({ error: "connector_not_found" }, 404);
      sse.broadcast({ type: "connector.upsert", connector: updated }, updated.env_id);
      return jsonResponse({ connector: updated });
    }

    if (req.method === "GET" && path === "/v1/integration-requests") {
      return jsonResponse({ requests: await store.listIntegrationRequests() });
    }

    if (req.method === "POST" && path === "/v1/integration-requests") {
      const body = (await req.json().catch(() => null)) as {
        name?: string;
        category?: string;
        notes?: string;
      } | null;
      if (!body?.name?.trim()) {
        return jsonResponse({ error: "name required" }, 400);
      }
      const created = await store.createIntegrationRequest(
        session.user.email,
        body.name,
        body.category ?? "connector",
        body.notes ?? "",
      );
      return jsonResponse({ request: created }, 201);
    }

    // 6. Apps List & Create
    if (req.method === "GET" && path === "/v1/apps") {
      const apps = (await store.listAppsForUser(session.user)).map((a) => ({
        ...a,
        url: appUrlFor(a.hostname),
      }));
      return jsonResponse({ apps });
    }

    if (req.method === "POST" && path === "/v1/apps") {
      const body = (await req.json().catch(() => null)) as { name?: string; slug?: string } | null;
      const slugInput = body?.slug ?? body?.name;
      if (!slugInput) {
        return jsonResponse({ error: "name or slug required" }, 400);
      }
      const { app, created } = await store.createOrGetApp(session.user, slugInput);
      if (!created && !(await store.canEdit(app, session.user))) {
        return jsonResponse({ error: "app_slug_taken_or_forbidden" }, 403);
      }
      sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(app) }, app.env_id);
      sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(app) }, app.env_id);
      return jsonResponse(
        { app: { ...app, url: appUrlFor(app.hostname), grants: await store.getGrants(app.id) }, created },
        created ? 201 : 200,
      );
    }

    // 7. Deploy from a files map (auto-detects static vs. dynamic; Varlock scan, manifest + .env.schema extraction)
    const deployMatch = path.match(/^\/v1\/apps\/([^/]+)\/deploy(?:-static)?$/);
    if (req.method === "POST" && deployMatch) {
      const app = await loadApp(deployMatch[1]!, session, "edit");
      if (app instanceof Response) return app;
      if (Number(req.headers.get("content-length") ?? 0) > MAX_DEPLOY_BODY_BYTES) {
        return jsonResponse({ error: "deploy_too_large_max_25mb" }, 413);
      }
      const body = await readJson<{ files: unknown }>(req);
      const files = decodeDeployFiles(body?.files);
      if ("error" in files) return jsonResponse({ error: files.error }, 400);

      const { app: updated, release } = await deploys.publish(app, session.user, session.actorType, files);
      return jsonResponse({
        app: await appPayload(updated),
        release,
        missing_required_env: store.getEnvSchemaSummary(updated).missing_required,
      });
    }

    // 7b. Zip archive deploy
    const deployZipMatch = path.match(/^\/v1\/apps\/([^/]+)\/deploy-zip$/);
    if (req.method === "POST" && deployZipMatch) {
      const app = await loadApp(deployZipMatch[1]!, session, "edit");
      if (app instanceof Response) return app;

      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.byteLength === 0) return jsonResponse({ error: "empty_zip" }, 400);
      if (bytes.byteLength > 10 * 1024 * 1024) {
        return jsonResponse({ error: "zip_too_large_max_10mb" }, 413);
      }

      const tmpDir = mkdtempSync(join(tmpdir(), "easier-zip-"));
      try {
        const zipPath = join(tmpDir, "upload.zip");
        const outDir = join(tmpDir, "extracted");
        writeFileSync(zipPath, bytes);
        const unzip = await runCommand(["unzip", "-q", "-o", zipPath, "-d", outDir], { timeoutMs: 30_000 });
        if (unzip.exitCode !== 0) return jsonResponse({ error: "invalid_zip_archive" }, 400);
        const files = collectDirFiles(outDir);
        if (Object.keys(files).length === 0) return jsonResponse({ error: "no_deployable_files_in_zip" }, 400);

        const { app: updated, release } = await deploys.publish(app, session.user, session.actorType, files);
        return jsonResponse({ app: await appPayload(updated), release });
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    // 7c. GitHub repo deploy
    const deployGitMatch = path.match(/^\/v1\/apps\/([^/]+)\/deploy-github$/);
    if (req.method === "POST" && deployGitMatch) {
      const app = await loadApp(deployGitMatch[1]!, session, "edit");
      if (app instanceof Response) return app;

      const body = await readJson<{ repo_url: string; branch: string }>(req);
      const repoUrl = typeof body?.repo_url === "string" ? body.repo_url.trim() : "";
      if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\.git)?\/?$/.test(repoUrl)) {
        return jsonResponse(
          { error: "invalid_github_url", message: "Provide a valid https://github.com/owner/repo URL" },
          400,
        );
      }
      const branch = typeof body?.branch === "string" && body.branch.trim() ? body.branch.trim() : undefined;

      const tmpDir = mkdtempSync(join(tmpdir(), "easier-git-"));
      try {
        const repoDir = join(tmpDir, "repo");
        await cloneRepo(repoUrl, repoDir, branch);
        const files = collectDirFiles(await buildProjectIfNeeded(repoDir));
        if (Object.keys(files).length === 0) return jsonResponse({ error: "no_deployable_files_in_repo" }, 400);

        const { app: updated, release } = await deploys.publish(app, session.user, "git", files);
        await store.setAppGitRepo(app.id, repoUrl);
        return jsonResponse({ app: await appPayload(updated), release });
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    // App status, rollback, env-schema, config, logs
    const statusMatch = path.match(/^\/v1\/apps\/([^/]+)\/status$/);
    if (req.method === "GET" && statusMatch) {
      const app = await loadApp(statusMatch[1]!, session, "view");
      if (app instanceof Response) return app;
      const manifest = store.appManifest(app);
      return jsonResponse({
        app: { ...app, url: appUrlFor(app.hostname) },
        grants: await store.getGrants(app.id),
        releases: await store.listReleases(app.id),
        env_schema: store.getEnvSchemaSummary(app),
        webhooks: manifest.webhooks ?? [],
        crons: manifest.crons ?? [],
      });
    }

    // Manual "Run Now" cron trigger (routes through the IAP with a signed X-Easier-Cron-Signature)
    const cronRunMatch = path.match(/^\/v1\/apps\/([^/]+)\/crons\/([^/]+)\/run$/);
    if (req.method === "POST" && cronRunMatch) {
      const app = await loadApp(cronRunMatch[1]!, session, "edit");
      if (app instanceof Response) return app;
      const cronName = safeDecode(cronRunMatch[2]!);
      const cron = (store.appManifest(app).crons ?? []).find((c) => c.name === cronName);
      if (!cron) return jsonResponse({ error: "cron_not_found" }, 404);
      if (!/^\/[^/\\@]*$/.test(cron.path) || cron.path.includes("..")) {
        return jsonResponse({ error: "invalid_cron_path" }, 400);
      }
      const baseOrigin = appUrlFor(app.hostname);
      const targetUrl = new URL(cron.path, baseOrigin);
      if (targetUrl.origin !== new URL(baseOrigin).origin) {
        return jsonResponse({ error: "invalid_cron_origin" }, 400);
      }

      const cronSecret = process.env["EASIER_CRON_SECRET"] ?? (isProduction ? "" : "dev-local-cron-secret");
      if (!cronSecret) return jsonResponse({ error: "cron_secret_not_configured" }, 503);
      const ts = Math.floor(Date.now() / 1000).toString();
      const sig = createHmac("sha256", cronSecret).update(`${ts}:${app.id}:${cron.path}`).digest("hex");
      const started = Date.now();
      try {
        const res = await fetch(targetUrl.toString(), {
          method: "POST",
          headers: { "X-Easier-Cron-Signature": `t=${ts},v1=${sig}` },
          signal: AbortSignal.timeout(30_000),
        });
        const body = await res.text();
        const durationMs = Date.now() - started;
        await store.recordAudit(
          app.id,
          session.user.email,
          session.actorType,
          "cron.ran",
          `Cron '${cron.name}' executed -> HTTP ${res.status} (${durationMs}ms)`,
          { cron: cron.name, status: res.status, duration_ms: durationMs },
        );
        return jsonResponse({ ok: res.ok, status: res.status, duration_ms: durationMs, body: body.slice(0, 1000) });
      } catch (err) {
        return jsonResponse(
          { error: "cron_invoke_failed", message: err instanceof Error ? err.message : String(err) },
          502,
        );
      }
    }

    const rollbackMatch = path.match(/^\/v1\/apps\/([^/]+)\/rollback$/);
    if (req.method === "POST" && rollbackMatch) {
      const app = await loadApp(rollbackMatch[1]!, session, "edit");
      if (app instanceof Response) return app;
      const body = await readJson<{ release_id: string }>(req);
      const releaseId = typeof body?.release_id === "string" ? body.release_id : undefined;
      const { app: updated, release } = await store.rollbackRelease(app, session.user, session.actorType, releaseId);
      sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(updated) }, updated.env_id);
      return jsonResponse({ app: { ...updated, url: appUrlFor(updated.hostname) }, release });
    }

    const envSchemaMatch = path.match(/^\/v1\/apps\/([^/]+)\/env-schema$/);
    if (req.method === "GET" && envSchemaMatch) {
      const app = await loadApp(envSchemaMatch[1]!, session, "edit");
      if (app instanceof Response) return app;
      return jsonResponse({ app_id: app.id, slug: app.slug, ...store.getEnvSchemaSummary(app) });
    }

    const configMatch = path.match(/^\/v1\/apps\/([^/]+)\/config$/);
    if (req.method === "PUT" && configMatch) {
      const app = await loadApp(configMatch[1]!, session, "edit");
      if (app instanceof Response) return app;
      const body = await readJson<{ vars: Record<string, string> }>(req);
      const vars = body?.vars;
      if (!vars || typeof vars !== "object" || Object.values(vars).some((v) => typeof v !== "string")) {
        return jsonResponse({ error: "vars map of strings required" }, 400);
      }
      try {
        const result = await store.setNonSensitiveConfig(app, session.user, session.actorType, vars);
        return jsonResponse({ ok: true, updated_keys: result.updatedKeys });
      } catch (err) {
        if (err instanceof DomainError && err.code === "sensitive_keys_require_human_channel") {
          return jsonResponse(
            {
              error: err.code,
              message: err.message,
              ...err.details,
              secrets_url: `${config.webOrigin}/?app=${encodeURIComponent(app.id)}`,
            },
            err.status,
          );
        }
        throw err;
      }
    }

    const logsMatch = path.match(/^\/v1\/apps\/([^/]+)\/logs$/);
    if (req.method === "GET" && logsMatch) {
      const app = await loadApp(logsMatch[1]!, session, "edit");
      if (app instanceof Response) return app;
      const limit = Number(url.searchParams.get("limit") ?? 50) || 50;
      const logs = await store.listAppLogs(app.id, limit);
      return jsonResponse({ app_id: app.id, slug: app.slug, logs });
    }

    // Read-only SQLite table inspector & backup download
    const dbDownloadMatch = path.match(/^\/v1\/apps\/([^/]+)\/db\/download$/);
    if (req.method === "GET" && dbDownloadMatch) {
      const app = await loadApp(dbDownloadMatch[1]!, session, "edit");
      if (app instanceof Response) return app;
      const dbFile = Bun.file(join(store.storageDir, "apps", app.id, "data", "app.db"));
      if (!(await dbFile.exists())) return jsonResponse({ error: "db_not_initialized" }, 404);
      return new Response(dbFile, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${app.slug}.sqlite"`,
        },
      });
    }

    const dbInspectMatch = path.match(/^\/v1\/apps\/([^/]+)\/db$/);
    if (req.method === "GET" && dbInspectMatch) {
      const app = await loadApp(dbInspectMatch[1]!, session, "edit");
      if (app instanceof Response) return app;
      const dbPath = join(store.storageDir, "apps", app.id, "data", "app.db");
      if (!existsSync(dbPath)) {
        return jsonResponse({ initialized: false, tables: [] });
      }
      const ro = new Database(dbPath, { readonly: true });
      try {
        const tableRows = ro
          .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
          .all() as Array<{ name: string }>;
        const tables = tableRows.map(({ name }) => {
          const safe = `"${name.replaceAll('"', '""')}"`;
          const countRow = ro.query(`SELECT COUNT(*) AS cnt FROM ${safe}`).get() as { cnt: number };
          const rows = ro.query(`SELECT * FROM ${safe} ORDER BY rowid DESC LIMIT 25`).all();
          return { name, row_count: countRow?.cnt ?? 0, rows };
        });
        return jsonResponse({ initialized: true, tables });
      } finally {
        ro.close();
      }
    }

    // Human-only data plane secrets endpoint (never accepts actor_type=agent)
    const secretsMatch = path.match(/^\/v1\/apps\/([^/]+)\/secrets$/);
    if (req.method === "POST" && secretsMatch) {
      if (session.actorType === "agent") {
        return jsonResponse({ error: "agents_cannot_write_secrets" }, 403);
      }
      const app = await loadApp(secretsMatch[1]!, session, "edit");
      if (app instanceof Response) return app;
      const body = await readJson<{ secrets: Record<string, string> }>(req);
      const secrets = body?.secrets;
      if (
        !secrets ||
        typeof secrets !== "object" ||
        Object.keys(secrets).length === 0 ||
        Object.values(secrets).some((v) => typeof v !== "string")
      ) {
        return jsonResponse({ error: "secrets map of strings required" }, 400);
      }
      const updatedKeys = await store.setDataPlaneSecrets(app, session.user, secrets);
      return jsonResponse({ ok: true, updated_keys: updatedKeys });
    }

    // 8. Sharing (GET & PUT /v1/apps/:id/shares) with the agent approval escalation gate
    const shareMatch = path.match(/^\/v1\/apps\/([^/]+)\/shares$/);
    if (shareMatch && req.method === "GET") {
      const app = await loadApp(shareMatch[1]!, session, "view");
      if (app instanceof Response) return app;
      return jsonResponse({
        app_id: app.id,
        visibility: app.visibility,
        org_domain: app.org_domain,
        acl_epoch: app.acl_epoch,
        grants: await store.getGrants(app.id),
      });
    }

    if (shareMatch && req.method === "PUT") {
      const app = await loadApp(shareMatch[1]!, session, "edit");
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

      // Agents require human approval for ANY visibility widening OR new principal grant.
      const isWidening =
        body.visibility !== undefined &&
        body.visibility !== app.visibility &&
        (body.visibility === "org" || body.visibility === "public");
      const isNewGrant = body.grant !== undefined;

      if (session.actorType === "agent" && (isWidening || isNewGrant)) {
        const approval = await store.createShareWidenApproval(
          app,
          session.user,
          body.visibility ?? app.visibility,
          body.grant,
        );
        return jsonResponse(
          {
            status: "approval_required",
            approval_id: approval.id,
            approval_url: approvalUrlFor(approval.id),
            expires_at: approval.expires_at,
            message: `Human confirmation required before agent can modify sharing on '${app.slug}'. Open the approval link to confirm.`,
          },
          202,
        );
      }

      const updated = await store.updateSharing(
        app.id,
        session.user,
        {
          visibility: body.visibility,
          upsertGrant: body.grant,
          removeEmail: typeof body.remove_email === "string" ? body.remove_email : undefined,
        },
        session.actorType,
      );
      sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(updated) }, updated.env_id);
      return jsonResponse({
        status: "applied",
        app_id: updated.id,
        visibility: updated.visibility,
        acl_epoch: updated.acl_epoch,
        grants: await store.getGrants(updated.id),
      });
    }

    // 9. Owner kill switch (rename, quarantine, resume & delete)
    const appMatch = path.match(/^\/v1\/apps\/([^/]+)$/);
    if (req.method === "PATCH" && appMatch) {
      const app = await loadApp(appMatch[1]!, session, "edit");
      if (app instanceof Response) return app;
      const body = await readJson<{ slug: string }>(req);
      if (typeof body?.slug !== "string" || !body.slug.trim()) return jsonResponse({ error: "slug required" }, 400);
      const renamed = await store.renameApp(app.id, body.slug, session.user);
      sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(renamed) }, renamed.env_id);
      return jsonResponse({ app: { ...renamed, url: appUrlFor(renamed.hostname) } });
    }

    if (req.method === "DELETE" && appMatch) {
      if (session.actorType === "agent") {
        return jsonResponse({ error: "agents_cannot_delete_apps" }, 403);
      }
      const app = await loadApp(appMatch[1]!, session, "view");
      if (app instanceof Response) return app;
      if (app.owner_user_id !== session.user.id) return jsonResponse({ error: "only_owner_can_delete" }, 403);
      await store.deleteApp(app.id, session.user);
      sse.broadcast({ type: "route.delete", app_id: app.id }, app.env_id);
      return jsonResponse({ ok: true, deleted_app_id: app.id });
    }

    const stateActionMatch = path.match(/^\/v1\/apps\/([^/]+)\/(quarantine|resume)$/);
    if (req.method === "POST" && stateActionMatch) {
      const action = stateActionMatch[2]!;
      if (action === "resume" && session.actorType === "agent") {
        return jsonResponse({ error: "agents_cannot_resume_quarantined_apps" }, 403);
      }
      const app = await loadApp(stateActionMatch[1]!, session, "edit");
      if (app instanceof Response) return app;
      const nextState = action === "quarantine" ? "quarantined" : "active";
      const updated = await store.setAppState(app.id, nextState, session.user.email, session.actorType);
      sse.broadcast({ type: "app.state", app_id: updated.id, state: updated.state }, updated.env_id);
      return jsonResponse({ app: { ...updated, url: appUrlFor(updated.hostname) } });
    }

    // 10. Pending access requests & agent escalation approvals
    if (req.method === "GET" && path === "/v1/approvals") {
      const approvals = (await store.listPendingApprovalsForOwner(session.user)).map((a) => {
        let payload: unknown = null;
        try {
          payload = JSON.parse(a.payload_json);
        } catch {
          // leave payload null for malformed legacy rows
        }
        return { ...a, approval_url: approvalUrlFor(a.id), payload };
      });
      return jsonResponse({ approvals });
    }

    const decideMatch = path.match(/^\/v1\/approvals\/([^/]+)\/decide$/);
    if (req.method === "POST" && decideMatch) {
      if (session.actorType === "agent") {
        return jsonResponse({ error: "agents_cannot_decide_approvals" }, 403);
      }
      const body = await readJson<{ decision: string; role: Exclude<AppRole, "owner"> }>(req);
      if (body?.decision !== "approved" && body?.decision !== "denied") {
        return jsonResponse({ error: "decision must be 'approved' or 'denied'" }, 400);
      }
      if (body.role !== undefined && body.role !== "user" && body.role !== "editor") {
        return jsonResponse({ error: "invalid_role" }, 400);
      }
      const { approval, updatedApp } = await store.decideApproval(
        decideMatch[1]!,
        session.user,
        body.decision,
        body.role ?? "user",
      );
      if (updatedApp) {
        sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(updatedApp) }, updatedApp.env_id);
      }
      return jsonResponse({ approval });
    }

    return jsonResponse({ error: "not_found" }, 404);
  };

  return async (req: Request): Promise<Response> => {
    const reqOrigin = req.headers.get("origin");
    if (req.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }), reqOrigin, allowedOrigins);
    }
    let res: Response;
    try {
      res = await route(req, reqOrigin);
    } catch (err) {
      res = errorResponse(err);
    }
    return withCors(res, reqOrigin, allowedOrigins);
  };
}
