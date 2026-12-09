import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, normalize, relative } from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { AwsReconciler, AwsReconcilerLive } from "@easier/aws-reconciler";
import { CONTROL_PLANE_TABLES } from "@easier/db";
import type { AppRole, Visibility } from "@easier/schema";
import { parseEnvSchema, scanTextForSecrets } from "@easier/varlock-bridge";
import { Effect } from "effect";
import { renderLoginPage, renderMagicConfirmPage, renderRequestAccessPage } from "./auth-pages.ts";
import { sendMagicLinkEmail } from "./mailer.ts";
import type { IapSseHub } from "./sse.ts";
import type { ControlPlaneStore, UserRecord } from "./store.ts";

export interface ControlPlaneConfig {
  readonly iapPort: number;
  readonly webOrigin: string;
}

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.get("cookie") ?? "";
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function withCors(res: Response, origin: string): Response {
  const headers = new Headers(res.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Credentials", "true");
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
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
      ...extraHeaders,
    },
  });
}

const SKIP_DIRS = new Set([".git", "node_modules", "__MACOSX", ".turbo", ".easier-dev", ".venv"]);

function buildStaticProjectIfNeeded(repoDir: string): {
  readonly publishDir: string;
  readonly built: boolean;
  readonly error?: string;
} {
  const pkgPath = join(repoDir, "package.json");
  if (!existsSync(pkgPath)) {
    return { publishDir: repoDir, built: false };
  }
  let pkg: { scripts?: Record<string, string> } = {};
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
  } catch {
    return { publishDir: repoDir, built: false };
  }
  if (!pkg.scripts?.["build"]) {
    return { publishDir: repoDir, built: false };
  }

  // Zero-secret build env (RFC-003 §2: never expose Control Plane secrets to user builds!)
  const safeEnv = {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: repoDir,
    NODE_ENV: "production",
    CI: "true",
  };

  const install = Bun.spawnSync(["bun", "install"], { cwd: repoDir, env: safeEnv });
  if (install.exitCode !== 0) {
    return {
      publishDir: repoDir,
      built: false,
      error: `bun install failed:\n${install.stderr.toString().slice(-1200)}`,
    };
  }

  const build = Bun.spawnSync(["bun", "run", "build"], { cwd: repoDir, env: safeEnv });
  if (build.exitCode !== 0) {
    return {
      publishDir: repoDir,
      built: false,
      error: `bun run build failed:\n${(build.stderr.toString() || build.stdout.toString()).slice(-1200)}`,
    };
  }

  for (const candidate of ["dist", "build", "out", ".output/public", "public"]) {
    const full = join(repoDir, candidate);
    if (existsSync(join(full, "index.html"))) {
      return { publishDir: full, built: true };
    }
  }
  return { publishDir: repoDir, built: true };
}

function collectDirFiles(rootDir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name) || entry.name === ".DS_Store") continue;
      if (entry.name === ".env" || entry.name.startsWith(".env.local") || entry.name.endsWith(".local")) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(rootDir, full).replaceAll("\\", "/");
        files[rel] = readFileSync(full, "utf8");
      }
    }
  };
  walk(rootDir);

  // If a zip wrapped everything inside a single top-level folder (e.g. my-app/index.html), unwrap it!
  const keys = Object.keys(files);
  if (keys.length > 0 && keys.every((k) => k.includes("/"))) {
    const firstSegment = keys[0]!.split("/")[0]!;
    if (keys.every((k) => k.startsWith(`${firstSegment}/`))) {
      const unwrapped: Record<string, string> = {};
      for (const [k, v] of Object.entries(files)) {
        unwrapped[k.slice(firstSegment.length + 1)] = v;
      }
      return unwrapped;
    }
  }
  return files;
}

export function createControlPlaneHandler(
  store: ControlPlaneStore,
  sse: IapSseHub,
  config: ControlPlaneConfig = { iapPort: 8080, webOrigin: "http://localhost:3000" },
): (req: Request) => Promise<Response> {
  const resolveSessionUser = async (req: Request): Promise<{ readonly user: UserRecord; readonly actorType: "human" | "agent" } | null> => {
    const authHeader = req.headers.get("authorization");
    if (authHeader?.startsWith("Bearer ")) {
      return store.resolveToken(authHeader.slice("Bearer ".length).trim());
    }
    const cookies = parseCookies(req);
    const cookieToken = cookies["easier_cp_sess"];
    if (cookieToken) {
      return store.resolveToken(cookieToken);
    }
    return null;
  };

  const appUrlFor = (hostname: string) =>
    hostname.endsWith(".localhost") ? `http://${hostname}:${config.iapPort}` : `https://${hostname}`;
  const approvalUrlFor = (approvalId: string) => `${config.webOrigin}/?approve=${encodeURIComponent(approvalId)}`;

  const s3Bucket = process.env["EASIER_S3_BUCKET"] ?? "";
  const s3Client = s3Bucket ? new S3Client({ region: process.env["AWS_REGION"] ?? "eu-west-1" }) : null;

  const syncReleaseToS3 = async (
    appId: string,
    releaseId: string,
    files: Record<string, string>,
    runtimeTier: "static" | "serverless" | "container" = "static",
  ) => {
    if (!s3Client || !s3Bucket) return;
    const prefixDir = runtimeTier === "static" ? "static" : "releases";
    const mimeFor = (p: string) => {
      switch (extname(p).toLowerCase()) {
        case ".html": case ".htm": return "text/html; charset=utf-8";
        case ".js": case ".mjs": return "application/javascript; charset=utf-8";
        case ".css": return "text/css; charset=utf-8";
        case ".json": return "application/json; charset=utf-8";
        case ".svg": return "image/svg+xml";
        default: return "application/octet-stream";
      }
    };
    for (const [rawRel, content] of Object.entries(files)) {
      const cleaned = normalize(rawRel).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
      if (!cleaned || cleaned.includes("..")) continue;
      await s3Client.send(
        new PutObjectCommand({
          Bucket: s3Bucket,
          Key: `apps/${appId}/${prefixDir}/${releaseId}/${cleaned}`,
          Body: content,
          ContentType: mimeFor(cleaned),
        }),
      );
    }
  };

  const issueCallbackRedirect = (
    appHostname: string,
    code: string,
    returnTo: string,
    cpToken?: string,
  ): Response => {
    const callbackUrl = new URL(`/__easier/callback`, appUrlFor(appHostname));
    callbackUrl.searchParams.set("code", code);
    callbackUrl.searchParams.set("return_to", returnTo || "/");
    const headers: Record<string, string> = { Location: callbackUrl.toString() };
    if (cpToken) {
      headers["Set-Cookie"] = `easier_cp_sess=${encodeURIComponent(cpToken)}; Path=/; HttpOnly; SameSite=Lax`;
    }
    return new Response(null, { status: 302, headers });
  };

  return async (req: Request): Promise<Response> => {
    const reqOrigin = req.headers.get("origin") ?? config.webOrigin;
    if (req.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }), reqOrigin);
    }

    const url = new URL(req.url);
    const path = url.pathname;

    // 1. Health & Meta
    if (req.method === "GET" && path === "/healthz") {
      return withCors(
        jsonResponse({
          ok: true,
          service: "easier-control-plane",
          version: "0.1.0-dev",
          db: store.db.kind,
          iap_subscribers: sse.subscriberCount(),
        }),
        reqOrigin,
      );
    }

    if (req.method === "GET" && path === "/v1/meta") {
      return withCors(
        jsonResponse({
          service: "easier-control-plane",
          tables: CONTROL_PLANE_TABLES.length,
          app_domain: store.appDomain,
          iap_port: config.iapPort,
        }),
        reqOrigin,
      );
    }

    // 2. Data Plane SSE Stream
    const sseMatch = path.match(/^\/v1\/dataplane\/environments\/([^/]+)\/stream$/);
    if (req.method === "GET" && sseMatch) {
      const envId = sseMatch[1]!;
      const snapshotOnly = url.searchParams.get("oneshot") === "1";
      return sse.subscribe(envId, await store.buildIapSnapshot(envId), !snapshotOnly);
    }

    // 3. Data Plane Backchannel Auth Code Exchange
    if (req.method === "POST" && path === "/v1/auth/exchange") {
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
      const form = await req.formData();
      const email = String(form.get("email") ?? "").trim().toLowerCase();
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
          { "Set-Cookie": `easier_cp_sess=${encodeURIComponent(cpToken)}; Path=/; HttpOnly; SameSite=Lax` },
        );
      }
      const code = await store.createAuthCode(app.id, user.id);
      return issueCallbackRedirect(app.hostname, code, returnTo, cpToken);
    }

    if (path === "/auth/request-access" && req.method === "POST") {
      const session = await resolveSessionUser(req);
      const form = await req.formData();
      const appId = String(form.get("app") ?? "");
      const app = await store.getAppById(appId);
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
          "Set-Cookie": "easier_cp_sess=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax",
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
        return withCors(jsonResponse({ error: "valid_email_required" }, 400), reqOrigin);
      }

      const created = await store.createMagicLink(email, { appId: body?.app_id, returnTo: body?.return_to });
      if ("rateLimited" in created) {
        return withCors(
          jsonResponse({ error: "rate_limited", message: "Too many sign-in links requested. Try again in a few minutes." }, 429),
          reqOrigin,
        );
      }

      const origin = `${url.protocol}//${url.host}`;
      const magicUrl = `${origin}/auth/magic?token=${encodeURIComponent(created.rawToken)}`;
      const app = body?.app_id ? await store.getAppById(body.app_id) : null;
      const sent = await sendMagicLinkEmail({ to: email, magicUrl, appSlug: app?.slug });

      return withCors(
        jsonResponse({
          ok: true,
          provider: sent.provider,
          message: `Magic sign-in link sent to ${email} (expires in 10 minutes).`,
          dev_preview_url: sent.devPreviewUrl,
        }),
        reqOrigin,
      );
    }

    // GET /auth/magic?token=... — Safe-Links-proof! Peeks only, NEVER consumes on GET.
    if (req.method === "GET" && path === "/auth/magic") {
      const rawToken = url.searchParams.get("token") ?? "";
      const peeked = rawToken ? await store.peekMagicLink(rawToken) : null;
      if (!peeked) {
        return htmlResponse("<h1>Link expired or already used</h1><p>Please request a new magic sign-in link.</p>", 401);
      }
      const app = peeked.app_id ? await store.getAppById(peeked.app_id) : null;
      return htmlResponse(renderMagicConfirmPage({ email: peeked.email, token: rawToken, appSlug: app?.slug }));
    }

    // POST /auth/magic/verify — Atomically consumes single-use token
    if (req.method === "POST" && path === "/auth/magic/verify") {
      const form = await req.formData();
      const rawToken = String(form.get("token") ?? "");
      const consumed = rawToken ? await store.consumeMagicLink(rawToken) : null;
      if (!consumed) {
        return htmlResponse("<h1>Link expired or already used</h1><p>Please request a new magic sign-in link.</p>", 401);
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
            { "Set-Cookie": `easier_cp_sess=${encodeURIComponent(cpToken)}; Path=/; HttpOnly; SameSite=Lax` },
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
          "Set-Cookie": `easier_cp_sess=${encodeURIComponent(cpToken)}; Path=/; HttpOnly; SameSite=Lax`,
        },
      });
    }

    // 5. Dev / CLI / Agent Login API
    if (req.method === "POST" && path === "/v1/auth/login") {
      const body = (await req.json().catch(() => null)) as {
        email?: string;
        display_name?: string;
        actor_type?: "human" | "agent";
      } | null;
      if (!body?.email || !body.email.includes("@")) {
        return withCors(jsonResponse({ error: "valid email required" }, 400), reqOrigin);
      }
      const user = await store.upsertUser(body.email, body.display_name);
      const token = await store.createToken(user.id, body.actor_type ?? "human");
      return withCors(
        jsonResponse(
          { token, user, actor_type: body.actor_type ?? "human" },
          200,
          { "Set-Cookie": `easier_cp_sess=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax` },
        ),
        reqOrigin,
      );
    }

    // Authenticated routes
    const session = await resolveSessionUser(req);
    if (!session) {
      return withCors(jsonResponse({ error: "unauthorized" }, 401), reqOrigin);
    }

    if (req.method === "GET" && path === "/v1/me") {
      return withCors(jsonResponse({ user: session.user, actor_type: session.actorType }), reqOrigin);
    }

    // Environments & Connectors discovery (for CLI, Web BYOC Wizard & MCP agents)
    const buildCfnQuickLaunchUrl = (env: {
      slug: string;
      aws_region: string;
      external_id: string;
      app_domain: string;
      default_runtime: string;
    }) => {
      const templateUrl = "https://raw.githubusercontent.com/Siemko/easier/main/infra/byoc/cloudformation/easier-dataplane.yaml";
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

      return withCors(
        jsonResponse({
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
        }),
        reqOrigin,
      );
    }

    if (req.method === "POST" && path === "/v1/environments") {
      if (session.actorType === "agent") {
        return withCors(jsonResponse({ error: "agents_cannot_create_environments" }, 403), reqOrigin);
      }
      const body = (await req.json().catch(() => null)) as {
        slug?: string;
        aws_region?: string;
        app_domain?: string;
        default_runtime?: string;
      } | null;
      if (!body?.slug || !body.app_domain) {
        return withCors(jsonResponse({ error: "slug and app_domain required" }, 400), reqOrigin);
      }
      const created = await store.createByocEnvironment(session.user.id, {
        slug: body.slug,
        aws_region: body.aws_region ?? "eu-west-1",
        app_domain: body.app_domain,
        default_runtime: body.default_runtime ?? "auto",
      });
      return withCors(
        jsonResponse(
          {
            environment: {
              ...created,
              cfn_launch_url: buildCfnQuickLaunchUrl(created),
            },
          },
          201,
        ),
        reqOrigin,
      );
    }

    const envVerifyMatch = path.match(/^\/v1\/environments\/([^/]+)\/verify$/);
    if (req.method === "POST" && envVerifyMatch) {
      if (session.actorType === "agent") {
        return withCors(jsonResponse({ error: "agents_cannot_verify_environments" }, 403), reqOrigin);
      }
      const envId = envVerifyMatch[1]!;
      const env = await store.getEnvironmentById(envId);
      if (!env || env.owner_user_id !== session.user.id) {
        return withCors(jsonResponse({ error: "environment_not_found" }, 404), reqOrigin);
      }
      const body = (await req.json().catch(() => null)) as {
        role_arn?: string;
        data_bucket?: string;
        aws_account_id?: string;
      } | null;
      if (!body?.role_arn) {
        return withCors(jsonResponse({ error: "role_arn required" }, 400), reqOrigin);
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
        return withCors(
          jsonResponse({ verified: true, assumed_role_arn: res.assumedRoleArn, environment: updated }),
          reqOrigin,
        );
      } catch (err) {
        return withCors(
          jsonResponse(
            {
              verified: false,
              error: "sts_assume_role_failed",
              message: err instanceof Error ? err.message : String(err),
            },
            400,
          ),
          reqOrigin,
        );
      }
    }

    const envDeleteMatch = path.match(/^\/v1\/environments\/([^/]+)$/);
    if (req.method === "DELETE" && envDeleteMatch) {
      if (session.actorType === "agent") {
        return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      }
      await store.deleteEnvironment(envDeleteMatch[1]!, session.user.id);
      return withCors(jsonResponse({ ok: true }), reqOrigin);
    }

    if (req.method === "GET" && path === "/v1/connectors") {
      const connectors = (await store.listConnectors()).map((c) => ({
        ...c,
        proxy_url: `http://127.0.0.1:${config.iapPort}/__easier/connectors/${c.name}`,
      }));
      return withCors(jsonResponse({ env_id: "local", connectors }), reqOrigin);
    }

    if (req.method === "POST" && path === "/v1/connectors") {
      if (session.actorType === "agent") {
        return withCors(jsonResponse({ error: "agents_cannot_create_connectors" }, 403), reqOrigin);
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
        return withCors(jsonResponse({ error: "name and target_base_url required" }, 400), reqOrigin);
      }
      const connector = await store.upsertConnector({
        name: body.name,
        target_base_url: body.target_base_url,
        allowed_methods: body.allowed_methods,
        allowed_path_prefixes: body.allowed_path_prefixes,
        auth_header_name: body.auth_header_name,
        auth_header_prefix: body.auth_header_prefix,
        docs: body.docs,
        secret_value: body.secret_value,
      });
      sse.broadcast({ type: "connector.upsert", connector });
      return withCors(
        jsonResponse(
          {
            connector: {
              ...connector,
              proxy_url: `http://127.0.0.1:${config.iapPort}/__easier/connectors/${connector.name}`,
            },
          },
          201,
        ),
        reqOrigin,
      );
    }

    const conToggleMatch = path.match(/^\/v1\/connectors\/([^/]+)\/(revoke|enable)$/);
    if (req.method === "POST" && conToggleMatch) {
      if (session.actorType === "agent") {
        return withCors(jsonResponse({ error: "agents_cannot_modify_connectors" }, 403), reqOrigin);
      }
      const conName = decodeURIComponent(conToggleMatch[1]!);
      const revoked = conToggleMatch[2] === "revoke";
      const updated = await store.setConnectorRevoked(conName, revoked);
      if (!updated) return withCors(jsonResponse({ error: "connector_not_found" }, 404), reqOrigin);
      sse.broadcast({ type: "connector.upsert", connector: updated });
      return withCors(jsonResponse({ connector: updated }), reqOrigin);
    }

    if (req.method === "GET" && path === "/v1/integration-requests") {
      return withCors(jsonResponse({ requests: await store.listIntegrationRequests() }), reqOrigin);
    }

    if (req.method === "POST" && path === "/v1/integration-requests") {
      const body = (await req.json().catch(() => null)) as {
        name?: string;
        category?: string;
        notes?: string;
      } | null;
      if (!body?.name?.trim()) {
        return withCors(jsonResponse({ error: "name required" }, 400), reqOrigin);
      }
      const created = await store.createIntegrationRequest(
        session.user.email,
        body.name,
        body.category ?? "connector",
        body.notes ?? "",
      );
      return withCors(jsonResponse({ request: created }, 201), reqOrigin);
    }

    // 6. Apps List & Create
    if (req.method === "GET" && path === "/v1/apps") {
      const apps = (await store.listAppsForUser(session.user)).map((a) => ({
        ...a,
        url: appUrlFor(a.hostname),
      }));
      return withCors(jsonResponse({ apps }), reqOrigin);
    }

    if (req.method === "POST" && path === "/v1/apps") {
      const body = (await req.json().catch(() => null)) as { name?: string; slug?: string } | null;
      const slugInput = body?.slug ?? body?.name;
      if (!slugInput) {
        return withCors(jsonResponse({ error: "name or slug required" }, 400), reqOrigin);
      }
      const { app, created } = await store.createOrGetApp(session.user, slugInput);
      if (!created && !(await store.canEdit(app, session.user))) {
        return withCors(jsonResponse({ error: "app_slug_taken_or_forbidden" }, 403), reqOrigin);
      }
      sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(app) });
      sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(app) });
      return withCors(
        jsonResponse(
          { app: { ...app, url: appUrlFor(app.hostname), grants: await store.getGrants(app.id) }, created },
          created ? 201 : 200,
        ),
        reqOrigin,
      );
    }

    // 7. Static & Dynamic Deploy (auto-detects static vs serverless+sqlite, runs Varlock scan + .env.schema extraction!)
    const deployMatch = path.match(/^\/v1\/apps\/([^/]+)\/deploy(?:-static)?$/);
    if (req.method === "POST" && deployMatch) {
      const appKey = deployMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);

      const body = (await req.json().catch(() => null)) as { files?: Record<string, string> } | null;
      if (!body?.files || Object.keys(body.files).length === 0) {
        return withCors(jsonResponse({ error: "files map required" }, 400), reqOrigin);
      }

      const allFindings: Array<{ file: string; pattern: string; line: number }> = [];
      for (const [filePath, content] of Object.entries(body.files)) {
        for (const f of scanTextForSecrets(content)) {
          allFindings.push({ file: filePath, pattern: f.pattern, line: f.line });
        }
      }
      if (allFindings.length > 0) {
        return withCors(
          jsonResponse(
            {
              error: "secret_leak_detected",
              message: "Hardcoded secret detected by Varlock scan. Move secrets to environment variables instead.",
              findings: allFindings,
            },
            422,
          ),
          reqOrigin,
        );
      }

      const rawEnvSchema = body.files[".env.schema"];
      const parsedEnvSchema = rawEnvSchema ? parseEnvSchema(rawEnvSchema) : undefined;

      const { app: updatedApp, release } = await store.deployStaticRelease(app, session.user, body.files, {
        actorType: session.actorType,
        parsedEnvSchema,
      });
      await syncReleaseToS3(updatedApp.id, release.id, body.files, updatedApp.runtime_tier);
      sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(updatedApp) });
      sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(updatedApp) });

      const envSummary = store.getEnvSchemaSummary(updatedApp);

      return withCors(
        jsonResponse({
          app: { ...updatedApp, url: appUrlFor(updatedApp.hostname), grants: await store.getGrants(updatedApp.id) },
          release,
          missing_required_env: envSummary.missing_required,
        }),
        reqOrigin,
      );
    }

    // 7b. Zip Archive Deploy (POST /v1/apps/:id/deploy-zip)
    const deployZipMatch = path.match(/^\/v1\/apps\/([^/]+)\/deploy-zip$/);
    if (req.method === "POST" && deployZipMatch) {
      const appKey = deployZipMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);

      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.byteLength === 0) return withCors(jsonResponse({ error: "empty_zip" }, 400), reqOrigin);

      const tmpDir = mkdtempSync(join(tmpdir(), "easier-zip-"));
      try {
        const zipPath = join(tmpDir, "upload.zip");
        const outDir = join(tmpDir, "extracted");
        writeFileSync(zipPath, bytes);
        const proc = Bun.spawnSync(["unzip", "-q", "-o", zipPath, "-d", outDir]);
        if (proc.exitCode !== 0) {
          return withCors(jsonResponse({ error: "invalid_zip_archive" }, 400), reqOrigin);
        }
        const files = collectDirFiles(outDir);
        if (Object.keys(files).length === 0) {
          return withCors(jsonResponse({ error: "no_deployable_files_in_zip" }, 400), reqOrigin);
        }

        const allFindings: Array<{ file: string; pattern: string; line: number }> = [];
        for (const [filePath, content] of Object.entries(files)) {
          for (const f of scanTextForSecrets(content)) {
            allFindings.push({ file: filePath, pattern: f.pattern, line: f.line });
          }
        }
        if (allFindings.length > 0) {
          return withCors(jsonResponse({ error: "secret_leak_detected", findings: allFindings }, 422), reqOrigin);
        }

        const parsedEnvSchema = files[".env.schema"] ? parseEnvSchema(files[".env.schema"]!) : undefined;
        const { app: updatedApp, release } = await store.deployStaticRelease(app, session.user, files, {
          actorType: session.actorType,
          parsedEnvSchema,
        });
        await syncReleaseToS3(updatedApp.id, release.id, files, updatedApp.runtime_tier);
        sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(updatedApp) });
        sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(updatedApp) });
        return withCors(
          jsonResponse({ app: { ...updatedApp, url: appUrlFor(updatedApp.hostname) }, release }),
          reqOrigin,
        );
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    // 7c. GitHub Repo Deploy (POST /v1/apps/:id/deploy-github)
    const deployGitMatch = path.match(/^\/v1\/apps\/([^/]+)\/deploy-github$/);
    if (req.method === "POST" && deployGitMatch) {
      const appKey = deployGitMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);

      const body = (await req.json().catch(() => null)) as { repo_url?: string; branch?: string } | null;
      const repoUrl = body?.repo_url?.trim() ?? "";
      if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\.git)?\/?$/.test(repoUrl)) {
        return withCors(jsonResponse({ error: "invalid_github_url", message: "Provide a valid https://github.com/owner/repo URL" }, 400), reqOrigin);
      }

      const tmpDir = mkdtempSync(join(tmpdir(), "easier-git-"));
      try {
        const repoDir = join(tmpDir, "repo");
        const cloneArgs = ["git", "clone", "--depth", "1"];
        if (body?.branch?.trim()) {
          cloneArgs.push("--branch", body.branch.trim());
        }
        cloneArgs.push(repoUrl, repoDir);
        const proc = Bun.spawnSync(cloneArgs);
        if (proc.exitCode !== 0) {
          return withCors(
            jsonResponse({ error: "git_clone_failed", message: proc.stderr.toString().slice(0, 400) }, 400),
            reqOrigin,
          );
        }

        const buildRes = buildStaticProjectIfNeeded(repoDir);
        if (buildRes.error) {
          return withCors(jsonResponse({ error: "build_failed", message: buildRes.error }, 422), reqOrigin);
        }
        const files = collectDirFiles(buildRes.publishDir);
        if (Object.keys(files).length === 0) {
          return withCors(jsonResponse({ error: "no_deployable_files_in_repo" }, 400), reqOrigin);
        }

        const allFindings: Array<{ file: string; pattern: string; line: number }> = [];
        for (const [filePath, content] of Object.entries(files)) {
          for (const f of scanTextForSecrets(content)) {
            allFindings.push({ file: filePath, pattern: f.pattern, line: f.line });
          }
        }
        if (allFindings.length > 0) {
          return withCors(jsonResponse({ error: "secret_leak_detected", findings: allFindings }, 422), reqOrigin);
        }

        const parsedEnvSchema = files[".env.schema"] ? parseEnvSchema(files[".env.schema"]!) : undefined;
        const { app: updatedApp, release } = await store.deployStaticRelease(app, session.user, files, {
          actorType: "git",
          parsedEnvSchema,
        });
        await syncReleaseToS3(updatedApp.id, release.id, files, updatedApp.runtime_tier);
        sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(updatedApp) });
        sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(updatedApp) });
        return withCors(
          jsonResponse({ app: { ...updatedApp, url: appUrlFor(updatedApp.hostname) }, release }),
          reqOrigin,
        );
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    // App status, rollback, env-schema, config, logs
    const statusMatch = path.match(/^\/v1\/apps\/([^/]+)\/status$/);
    if (req.method === "GET" && statusMatch) {
      const appKey = statusMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.evaluateUserRole(app, session.user))) return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      const manifest = JSON.parse(app.manifest_json || "{}") as { webhooks?: unknown[]; crons?: unknown[] };
      return withCors(
        jsonResponse({
          app: { ...app, url: appUrlFor(app.hostname) },
          grants: await store.getGrants(app.id),
          releases: await store.listReleases(app.id),
          env_schema: store.getEnvSchemaSummary(app),
          webhooks: manifest.webhooks ?? [],
          crons: manifest.crons ?? [],
        }),
        reqOrigin,
      );
    }

    // Manual "Run Now" Cron trigger (routes through Go IAP with signed X-Easier-Cron-Signature!)
    const cronRunMatch = path.match(/^\/v1\/apps\/([^/]+)\/crons\/([^/]+)\/run$/);
    if (req.method === "POST" && cronRunMatch) {
      const appKey = cronRunMatch[1]!;
      const cronName = decodeURIComponent(cronRunMatch[2]!);
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);

      const manifest = JSON.parse(app.manifest_json || "{}") as {
        crons?: Array<{ name: string; path: string; schedule: string }>;
      };
      const cron = (manifest.crons ?? []).find((c) => c.name === cronName);
      if (!cron) return withCors(jsonResponse({ error: "cron_not_found" }, 404), reqOrigin);

      const cronSecret = process.env["EASIER_CRON_SECRET"] ?? "dev-local-cron-secret";
      const ts = Math.floor(Date.now() / 1000).toString();
      const sig = createHmac("sha256", cronSecret).update(`${ts}:${app.id}:${cron.path}`).digest("hex");
      const started = Date.now();
      try {
        const res = await fetch(`${appUrlFor(app.hostname)}${cron.path}`, {
          method: "POST",
          headers: { "X-Easier-Cron-Signature": `t=${ts},v1=${sig}` },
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
        return withCors(
          jsonResponse({ ok: res.ok, status: res.status, duration_ms: durationMs, body: body.slice(0, 1000) }),
          reqOrigin,
        );
      } catch (err) {
        return withCors(
          jsonResponse({ error: err instanceof Error ? err.message : "cron_invoke_failed" }, 502),
          reqOrigin,
        );
      }
    }

    const rollbackMatch = path.match(/^\/v1\/apps\/([^/]+)\/rollback$/);
    if (req.method === "POST" && rollbackMatch) {
      const appKey = rollbackMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      const body = (await req.json().catch(() => ({}))) as { release_id?: string };
      try {
        const { app: updatedApp, release } = await store.rollbackRelease(app, session.user, session.actorType, body.release_id);
        sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(updatedApp) });
        return withCors(jsonResponse({ app: { ...updatedApp, url: appUrlFor(updatedApp.hostname) }, release }), reqOrigin);
      } catch (err) {
        return withCors(jsonResponse({ error: err instanceof Error ? err.message : "rollback_failed" }, 400), reqOrigin);
      }
    }

    const envSchemaMatch = path.match(/^\/v1\/apps\/([^/]+)\/env-schema$/);
    if (req.method === "GET" && envSchemaMatch) {
      const appKey = envSchemaMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      return withCors(jsonResponse({ app_id: app.id, slug: app.slug, ...store.getEnvSchemaSummary(app) }), reqOrigin);
    }

    const configMatch = path.match(/^\/v1\/apps\/([^/]+)\/config$/);
    if (req.method === "PUT" && configMatch) {
      const appKey = configMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      const body = (await req.json().catch(() => null)) as { vars?: Record<string, string> } | null;
      if (!body?.vars) return withCors(jsonResponse({ error: "vars map required" }, 400), reqOrigin);
      try {
        const result = await store.setNonSensitiveConfig(app, session.user, session.actorType, body.vars);
        return withCors(jsonResponse({ ok: true, updated_keys: result.updatedKeys }), reqOrigin);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "config_error";
        if (msg.startsWith("SENSITIVE_KEYS_BLOCKED:")) {
          const keys = msg.slice("SENSITIVE_KEYS_BLOCKED:".length).split(",");
          return withCors(
            jsonResponse(
              {
                error: "sensitive_keys_require_human_channel",
                blocked_keys: keys,
                message: `Refused to accept @sensitive variables (${keys.join(", ")}) over config API. Humans must set secrets directly via \`easier env set\` or the Dashboard.`,
                secrets_url: `${config.webOrigin}/?app=${encodeURIComponent(app.id)}`,
              },
              403,
            ),
            reqOrigin,
          );
        }
        return withCors(jsonResponse({ error: msg }, 400), reqOrigin);
      }
    }

    const logsMatch = path.match(/^\/v1\/apps\/([^/]+)\/logs$/);
    if (req.method === "GET" && logsMatch) {
      const appKey = logsMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const logs = await store.listAppLogs(app.id, limit);
      return withCors(jsonResponse({ app_id: app.id, slug: app.slug, logs }), reqOrigin);
    }

    // Read-only SQLite Table Inspector & Backup Download (RFC-004 §6)
    const dbDownloadMatch = path.match(/^\/v1\/apps\/([^/]+)\/db\/download$/);
    if (req.method === "GET" && dbDownloadMatch) {
      const appKey = dbDownloadMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      const dbPath = join(store.storageDir, "apps", app.id, "data", "app.db");
      if (!existsSync(dbPath)) return withCors(jsonResponse({ error: "db_not_initialized" }, 404), reqOrigin);
      return withCors(
        new Response(readFileSync(dbPath), {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Disposition": `attachment; filename="${app.slug}.sqlite"`,
          },
        }),
        reqOrigin,
      );
    }

    const dbInspectMatch = path.match(/^\/v1\/apps\/([^/]+)\/db$/);
    if (req.method === "GET" && dbInspectMatch) {
      const appKey = dbInspectMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      const dbPath = join(store.storageDir, "apps", app.id, "data", "app.db");
      if (!existsSync(dbPath)) {
        return withCors(jsonResponse({ initialized: false, tables: [] }), reqOrigin);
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
        return withCors(jsonResponse({ initialized: true, tables }), reqOrigin);
      } finally {
        ro.close();
      }
    }

    // Human-only Data Plane Secrets endpoint (never accepts actor_type=agent!)
    const secretsMatch = path.match(/^\/v1\/apps\/([^/]+)\/secrets$/);
    if (req.method === "POST" && secretsMatch) {
      if (session.actorType === "agent") {
        return withCors(jsonResponse({ error: "agents_cannot_write_secrets" }, 403), reqOrigin);
      }
      const appKey = secretsMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      const body = (await req.json().catch(() => null)) as { secrets?: Record<string, string> } | null;
      if (!body?.secrets || Object.keys(body.secrets).length === 0) {
        return withCors(jsonResponse({ error: "secrets map required" }, 400), reqOrigin);
      }
      const updatedKeys = await store.setDataPlaneSecrets(app, session.user, body.secrets);
      return withCors(jsonResponse({ ok: true, updated_keys: updatedKeys }), reqOrigin);
    }

    // 8. Sharing (GET & PUT /v1/apps/:id/shares) — with Agent Approval Escalation Gate!
    const shareMatch = path.match(/^\/v1\/apps\/([^/]+)\/shares$/);
    if (shareMatch) {
      const appKey = shareMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);

      if (req.method === "GET") {
        if (!(await store.evaluateUserRole(app, session.user))) {
          return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
        }
        return withCors(
          jsonResponse({
            app_id: app.id,
            visibility: app.visibility,
            org_domain: app.org_domain,
            acl_epoch: app.acl_epoch,
            grants: await store.getGrants(app.id),
          }),
          reqOrigin,
        );
      }

      if (req.method === "PUT") {
        if (!(await store.canEdit(app, session.user))) {
          return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
        }
        const body = (await req.json().catch(() => null)) as {
          visibility?: Visibility;
          grant?: { email: string; role: "user" | "editor" };
          remove_email?: string;
        } | null;

        if (!body) return withCors(jsonResponse({ error: "invalid_json" }, 400), reqOrigin);

        // RFC-004 §5: Agents cannot unilaterally widen visibility to 'org' or 'public'!
        const isWidening =
          body.visibility !== undefined &&
          body.visibility !== app.visibility &&
          (body.visibility === "org" || body.visibility === "public");

        if (session.actorType === "agent" && isWidening) {
          const approval = await store.createShareWidenApproval(app, session.user, body.visibility!, body.grant);
          return withCors(
            jsonResponse(
              {
                status: "approval_required",
                approval_id: approval.id,
                approval_url: approvalUrlFor(approval.id),
                expires_at: approval.expires_at,
                message: `Human confirmation required before widening '${app.slug}' to '${body.visibility}'. Open the approval link to confirm.`,
              },
              202,
            ),
            reqOrigin,
          );
        }

        const updated = await store.updateSharing(
          app.id,
          session.user,
          {
            visibility: body.visibility,
            upsertGrant: body.grant,
            removeEmail: body.remove_email,
          },
          session.actorType,
        );
        sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(updated) });

        return withCors(
          jsonResponse({
            status: "applied",
            app_id: updated.id,
            visibility: updated.visibility,
            acl_epoch: updated.acl_epoch,
            grants: await store.getGrants(updated.id),
          }),
          reqOrigin,
        );
      }
    }

    // 9. Admin / Owner Kill Switch (Quarantine, Resume & Delete)
    const deleteMatch = path.match(/^\/v1\/apps\/([^/]+)$/);
    if (req.method === "DELETE" && deleteMatch) {
      if (session.actorType === "agent") {
        return withCors(jsonResponse({ error: "agents_cannot_delete_apps" }, 403), reqOrigin);
      }
      const appKey = deleteMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (app.owner_user_id !== session.user.id) return withCors(jsonResponse({ error: "only_owner_can_delete" }, 403), reqOrigin);
      await store.deleteApp(app.id, session.user);
      sse.broadcast({ type: "route.delete", app_id: app.id });
      return withCors(jsonResponse({ ok: true, deleted_app_id: app.id }), reqOrigin);
    }

    const stateActionMatch = path.match(/^\/v1\/apps\/([^/]+)\/(quarantine|resume)$/);
    if (req.method === "POST" && stateActionMatch) {
      const appKey = stateActionMatch[1]!;
      const action = stateActionMatch[2]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return withCors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return withCors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);

      const nextState = action === "quarantine" ? "quarantined" : "active";
      const updated = await store.setAppState(app.id, nextState, session.user.email, session.actorType);
      sse.broadcast({ type: "app.state", app_id: updated.id, state: updated.state });
      return withCors(jsonResponse({ app: { ...updated, url: appUrlFor(updated.hostname) } }), reqOrigin);
    }

    // 10. Pending Access Requests & Agent Escalation Approvals
    if (req.method === "GET" && path === "/v1/approvals") {
      const approvals = (await store.listPendingApprovalsForOwner(session.user)).map((a) => ({
        ...a,
        approval_url: approvalUrlFor(a.id),
        payload: JSON.parse(a.payload_json),
      }));
      return withCors(jsonResponse({ approvals }), reqOrigin);
    }

    const decideMatch = path.match(/^\/v1\/approvals\/([^/]+)\/decide$/);
    if (req.method === "POST" && decideMatch) {
      if (session.actorType === "agent") {
        return withCors(jsonResponse({ error: "agents_cannot_decide_approvals" }, 403), reqOrigin);
      }
      const approvalId = decideMatch[1]!;
      const body = (await req.json().catch(() => null)) as {
        decision?: "approved" | "denied";
        role?: Exclude<AppRole, "owner">;
      } | null;
      if (!body?.decision) {
        return withCors(jsonResponse({ error: "decision required" }, 400), reqOrigin);
      }
      try {
        const { approval, updatedApp } = await store.decideApproval(
          approvalId,
          session.user,
          body.decision,
          body.role ?? "user",
        );
        if (updatedApp) {
          sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(updatedApp) });
        }
        return withCors(jsonResponse({ approval }), reqOrigin);
      } catch (err) {
        return withCors(jsonResponse({ error: err instanceof Error ? err.message : "error" }, 400), reqOrigin);
      }
    }

    return withCors(jsonResponse({ error: "not_found" }, 404), reqOrigin);
  };
}
