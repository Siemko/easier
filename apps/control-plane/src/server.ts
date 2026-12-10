import { Database } from "bun:sqlite";
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, normalize, relative } from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { AwsReconciler, AwsReconcilerLive } from "@easier/aws-reconciler";
import { CONTROL_PLANE_TABLES } from "@easier/db";
import type { AppRole, Visibility } from "@easier/schema";
import { parseEnvSchema, scanTextForSecrets } from "@easier/varlock-bridge";
import { Effect } from "effect";
import { renderCheckInboxPage, renderLoginPage, renderMagicConfirmPage, renderRequestAccessPage } from "./auth-pages.ts";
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

function withCors(res: Response, origin: string | null, allowedOrigins: ReadonlySet<string>): Response {
  const headers = new Headers(res.headers);
  if (origin && allowedOrigins.has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    headers.set("Vary", "Origin");
  }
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

  // Security (C3): Never run untrusted `bun install` / `bun run build` inside the production Control Plane!
  if (process.env["EASIER_ALLOW_INPROCESS_BUILD"] !== "true") {
    return {
      publishDir: repoDir,
      built: false,
      error: "In-process builds are disabled in production for security. Use isolated CodeBuild or upload prebuilt dist/.",
    };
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

  const cpCookieHeader = (cpToken: string) => {
    const secure = process.env["NODE_ENV"] === "production";
    return `easier_cp_sess=${encodeURIComponent(cpToken)}; Path=/; HttpOnly; SameSite=${secure ? "Strict; Secure" : "Lax"}`;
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
      headers["Set-Cookie"] = cpCookieHeader(cpToken);
    }
    return new Response(null, { status: 302, headers });
  };

  const allowedOrigins = new Set<string>([
    config.webOrigin,
    "https://easier.sh",
    "https://www.easier.sh",
  ]);
  const cors = (res: Response, origin: string | null) => withCors(res, origin, allowedOrigins);

  const isDevAuthEnabled = () =>
    process.env["EASIER_DEV_AUTH"] === "true" && process.env["NODE_ENV"] !== "production";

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

  return async (req: Request): Promise<Response> => {
    const reqOrigin = req.headers.get("origin");
    if (req.method === "OPTIONS") {
      return cors(new Response(null, { status: 204 }), reqOrigin);
    }

    const url = new URL(req.url);
    const path = url.pathname;

    // 1. Health & Meta
    if (req.method === "GET" && path === "/healthz") {
      return cors(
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
      return cors(
        jsonResponse({
          service: "easier-control-plane",
          tables: CONTROL_PLANE_TABLES.length,
          app_domain: store.appDomain,
          iap_port: config.iapPort,
        }),
        reqOrigin,
      );
    }

    // 1b. GitHub Push Auto-Deploy & ACL-Inherited PR Previews (requires verified X-Hub-Signature-256!)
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
      const payload = JSON.parse(rawBody || "null") as {
        ref?: string;
        action?: string;
        number?: number;
        repository?: { html_url?: string };
        pull_request?: { head?: { ref?: string } };
      } | null;

      const repoUrl = payload?.repository?.html_url;
      if (!repoUrl) return jsonResponse({ ok: true, ignored: "no_repository" });

      const matchedApps = await store.findAppsByGitRepo(repoUrl);
      if (matchedApps.length === 0) return jsonResponse({ ok: true, matched: 0 });

      const cloneAndDeploy = async (targetApp: (typeof matchedApps)[number], branch?: string) => {
        if (branch && !/^[A-Za-z0-9._/-]+$/.test(branch)) return null;
        const tmpDir = mkdtempSync(join(tmpdir(), "easier-gh-hook-"));
        try {
          const repoDir = join(tmpDir, "repo");
          const cloneArgs = ["git", "clone", "--depth", "1"];
          if (branch) cloneArgs.push("--branch", branch);
          cloneArgs.push("--", repoUrl, repoDir);
          const proc = Bun.spawnSync(cloneArgs);
          if (proc.exitCode !== 0) return null;
          const buildRes = buildStaticProjectIfNeeded(repoDir);
          if (buildRes.error) return null;
          const files = collectDirFiles(buildRes.publishDir);
          const owner = await store.getUserById(targetApp.owner_user_id);
          if (!owner || Object.keys(files).length === 0) return null;
          const { app: updated, release } = await store.deployStaticRelease(targetApp, owner, files, {
            actorType: "git",
          });
          await syncReleaseToS3(updated.id, release.id, files, updated.runtime_tier);
          sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(updated) }, updated.env_id);
          sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(updated) }, updated.env_id);
          return updated.hostname;
        } finally {
          rmSync(tmpDir, { recursive: true, force: true });
        }
      };

      const deployed: string[] = [];
      if (event === "push" && (payload?.ref === "refs/heads/main" || payload?.ref === "refs/heads/master")) {
        for (const app of matchedApps) {
          const host = await cloneAndDeploy(app);
          if (host) deployed.push(host);
        }
      } else if (
        event === "pull_request" &&
        (payload?.action === "opened" || payload?.action === "synchronize") &&
        typeof payload?.number === "number" &&
        Number.isInteger(payload.number) &&
        payload.number > 0
      ) {
        const prBranch = payload.pull_request?.head?.ref;
        for (const parent of matchedApps) {
          const owner = await store.getUserById(parent.owner_user_id);
          if (!owner) continue;
          const { app: preview, created } = await store.createOrGetApp(owner, `pr-${payload.number}-${parent.slug}`);
          // Security (H4): Never hijack another user's existing app slug!
          if (!created && preview.owner_user_id !== owner.id) continue;
          await store.copyAclToPreviewApp(parent.id, preview.id);
          const host = await cloneAndDeploy(preview, prBranch);
          if (host) deployed.push(host);
        }
      }

      return jsonResponse({ ok: true, event, deployed });
    }

    // 2. Data Plane SSE Stream (authenticated via EASIER_DATAPLANE_TOKEN)
    const sseMatch = path.match(/^\/v1\/dataplane\/environments\/([^/]+)\/stream$/);
    if (req.method === "GET" && sseMatch) {
      if (!verifyDataPlaneBearer(req)) {
        return jsonResponse({ error: "unauthorized_dataplane" }, 401);
      }
      const envId = sseMatch[1]!;
      const snapshotOnly = url.searchParams.get("oneshot") === "1";
      return sse.subscribe(envId, await store.buildIapSnapshot(envId), !snapshotOnly);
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
          "Set-Cookie": process.env["NODE_ENV"] === "production" ? "easier_cp_sess=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure" : "easier_cp_sess=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax",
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
        return cors(jsonResponse({ error: "valid_email_required" }, 400), reqOrigin);
      }

      const created = await store.createMagicLink(email, { appId: body?.app_id, returnTo: body?.return_to });
      if ("rateLimited" in created) {
        return cors(
          jsonResponse({ error: "rate_limited", message: "Too many sign-in links requested. Try again in a few minutes." }, 429),
          reqOrigin,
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

      return cors(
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
        return cors(
          jsonResponse({ error: "dev_auth_disabled", message: "Use /v1/auth/magic-link/request in production." }, 403),
          reqOrigin,
        );
      }
      const body = (await req.json().catch(() => null)) as {
        email?: string;
        display_name?: string;
        actor_type?: "human" | "agent";
      } | null;
      if (!body?.email || !body.email.includes("@")) {
        return cors(jsonResponse({ error: "valid email required" }, 400), reqOrigin);
      }
      const user = await store.upsertUser(body.email, body.display_name);
      const token = await store.createToken(user.id, body.actor_type ?? "human");
      return cors(
        jsonResponse(
          { token, user, actor_type: body.actor_type ?? "human" },
          200,
          { "Set-Cookie": cpCookieHeader(token) },
        ),
        reqOrigin,
      );
    }

    // Authenticated routes
    const session = await resolveSessionUser(req);
    if (!session) {
      return cors(jsonResponse({ error: "unauthorized" }, 401), reqOrigin);
    }

    // Security (HIGH-1): Cookie-authenticated mutations MUST pass strict Origin check (blocks CSRF from *.apps.easier.sh!)
    const isMutation = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    const usedBearer = (req.headers.get("authorization") ?? "").startsWith("Bearer ");
    if (isMutation && !usedBearer) {
      if (!reqOrigin || !allowedOrigins.has(reqOrigin)) {
        return cors(jsonResponse({ error: "csrf_origin_mismatch" }, 403), reqOrigin);
      }
    }

    if (req.method === "GET" && path === "/v1/me") {
      return cors(jsonResponse({ user: session.user, actor_type: session.actorType }), reqOrigin);
    }

    // Human-only endpoint to mint scoped agent tokens (C1)
    if (req.method === "POST" && path === "/v1/auth/agent-tokens") {
      if (session.actorType === "agent") {
        return cors(jsonResponse({ error: "agents_cannot_mint_tokens" }, 403), reqOrigin);
      }
      const agentToken = await store.createToken(session.user.id, "agent");
      return cors(jsonResponse({ token: agentToken, actor_type: "agent" }, 201), reqOrigin);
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

      return cors(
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
        return cors(jsonResponse({ error: "agents_cannot_create_environments" }, 403), reqOrigin);
      }
      const body = (await req.json().catch(() => null)) as {
        slug?: string;
        aws_region?: string;
        app_domain?: string;
        default_runtime?: string;
      } | null;
      if (!body?.slug || !body.app_domain) {
        return cors(jsonResponse({ error: "slug and app_domain required" }, 400), reqOrigin);
      }
      const created = await store.createByocEnvironment(session.user.id, {
        slug: body.slug,
        aws_region: body.aws_region ?? "eu-west-1",
        app_domain: body.app_domain,
        default_runtime: body.default_runtime ?? "auto",
      });
      return cors(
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
        return cors(jsonResponse({ error: "agents_cannot_verify_environments" }, 403), reqOrigin);
      }
      const envId = envVerifyMatch[1]!;
      const env = await store.getEnvironmentById(envId);
      if (!env || env.owner_user_id !== session.user.id) {
        return cors(jsonResponse({ error: "environment_not_found" }, 404), reqOrigin);
      }
      const body = (await req.json().catch(() => null)) as {
        role_arn?: string;
        data_bucket?: string;
        aws_account_id?: string;
      } | null;
      if (!body?.role_arn) {
        return cors(jsonResponse({ error: "role_arn required" }, 400), reqOrigin);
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
        return cors(
          jsonResponse({ verified: true, assumed_role_arn: res.assumedRoleArn, environment: updated }),
          reqOrigin,
        );
      } catch (err) {
        return cors(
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
        return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      }
      await store.deleteEnvironment(envDeleteMatch[1]!, session.user.id);
      return cors(jsonResponse({ ok: true }), reqOrigin);
    }

    if (req.method === "GET" && path === "/v1/connectors") {
      const connectors = (await store.listConnectors(session.user.id)).map((c) => ({
        ...c,
        proxy_url: `http://127.0.0.1:${config.iapPort}/__easier/connectors/${c.name}`,
      }));
      return cors(jsonResponse({ env_id: "local", connectors }), reqOrigin);
    }

    if (req.method === "POST" && path === "/v1/connectors") {
      if (session.actorType === "agent") {
        return cors(jsonResponse({ error: "agents_cannot_create_connectors" }, 403), reqOrigin);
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
        return cors(jsonResponse({ error: "name and target_base_url required" }, 400), reqOrigin);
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
          return cors(jsonResponse({ error: "connector_target_must_be_public_https" }, 400), reqOrigin);
        }
      } catch {
        return cors(jsonResponse({ error: "invalid_target_base_url" }, 400), reqOrigin);
      }
      try {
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
        return cors(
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
      } catch (err) {
        const msg = err instanceof Error ? err.message : "connector_error";
        return cors(jsonResponse({ error: msg }, msg === "FORBIDDEN_CONNECTOR_OWNER" ? 403 : 409), reqOrigin);
      }
    }

    const conToggleMatch = path.match(/^\/v1\/connectors\/([^/]+)\/(revoke|enable)$/);
    if (req.method === "POST" && conToggleMatch) {
      if (session.actorType === "agent") {
        return cors(jsonResponse({ error: "agents_cannot_modify_connectors" }, 403), reqOrigin);
      }
      const conName = decodeURIComponent(conToggleMatch[1]!);
      const revoked = conToggleMatch[2] === "revoke";
      try {
        const updated = await store.setConnectorRevoked(conName, revoked, session.user.id);
        if (!updated) return cors(jsonResponse({ error: "connector_not_found" }, 404), reqOrigin);
        sse.broadcast({ type: "connector.upsert", connector: updated }, updated.env_id);
        return cors(jsonResponse({ connector: updated }), reqOrigin);
      } catch {
        return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      }
    }

    if (req.method === "GET" && path === "/v1/integration-requests") {
      return cors(jsonResponse({ requests: await store.listIntegrationRequests() }), reqOrigin);
    }

    if (req.method === "POST" && path === "/v1/integration-requests") {
      const body = (await req.json().catch(() => null)) as {
        name?: string;
        category?: string;
        notes?: string;
      } | null;
      if (!body?.name?.trim()) {
        return cors(jsonResponse({ error: "name required" }, 400), reqOrigin);
      }
      const created = await store.createIntegrationRequest(
        session.user.email,
        body.name,
        body.category ?? "connector",
        body.notes ?? "",
      );
      return cors(jsonResponse({ request: created }, 201), reqOrigin);
    }

    // 6. Apps List & Create
    if (req.method === "GET" && path === "/v1/apps") {
      const apps = (await store.listAppsForUser(session.user)).map((a) => ({
        ...a,
        url: appUrlFor(a.hostname),
      }));
      return cors(jsonResponse({ apps }), reqOrigin);
    }

    if (req.method === "POST" && path === "/v1/apps") {
      const body = (await req.json().catch(() => null)) as { name?: string; slug?: string } | null;
      const slugInput = body?.slug ?? body?.name;
      if (!slugInput) {
        return cors(jsonResponse({ error: "name or slug required" }, 400), reqOrigin);
      }
      const { app, created } = await store.createOrGetApp(session.user, slugInput);
      if (!created && !(await store.canEdit(app, session.user))) {
        return cors(jsonResponse({ error: "app_slug_taken_or_forbidden" }, 403), reqOrigin);
      }
      sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(app) }, app.env_id);
      sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(app) }, app.env_id);
      return cors(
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
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);

      const body = (await req.json().catch(() => null)) as { files?: Record<string, string> } | null;
      if (!body?.files || Object.keys(body.files).length === 0) {
        return cors(jsonResponse({ error: "files map required" }, 400), reqOrigin);
      }

      const allFindings: Array<{ file: string; pattern: string; line: number }> = [];
      for (const [filePath, content] of Object.entries(body.files)) {
        for (const f of scanTextForSecrets(content)) {
          allFindings.push({ file: filePath, pattern: f.pattern, line: f.line });
        }
      }
      if (allFindings.length > 0) {
        return cors(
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
      sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(updatedApp) }, updatedApp.env_id);
      sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(updatedApp) }, updatedApp.env_id);

      const envSummary = store.getEnvSchemaSummary(updatedApp);

      return cors(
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
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);

      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.byteLength === 0) return cors(jsonResponse({ error: "empty_zip" }, 400), reqOrigin);
      if (bytes.byteLength > 10 * 1024 * 1024) {
        return cors(jsonResponse({ error: "zip_too_large_max_10mb" }, 413), reqOrigin);
      }

      const tmpDir = mkdtempSync(join(tmpdir(), "easier-zip-"));
      try {
        const zipPath = join(tmpDir, "upload.zip");
        const outDir = join(tmpDir, "extracted");
        writeFileSync(zipPath, bytes);
        const proc = Bun.spawnSync(["unzip", "-q", "-o", zipPath, "-d", outDir]);
        if (proc.exitCode !== 0) {
          return cors(jsonResponse({ error: "invalid_zip_archive" }, 400), reqOrigin);
        }
        const files = collectDirFiles(outDir);
        if (Object.keys(files).length === 0) {
          return cors(jsonResponse({ error: "no_deployable_files_in_zip" }, 400), reqOrigin);
        }

        const allFindings: Array<{ file: string; pattern: string; line: number }> = [];
        for (const [filePath, content] of Object.entries(files)) {
          for (const f of scanTextForSecrets(content)) {
            allFindings.push({ file: filePath, pattern: f.pattern, line: f.line });
          }
        }
        if (allFindings.length > 0) {
          return cors(jsonResponse({ error: "secret_leak_detected", findings: allFindings }, 422), reqOrigin);
        }

        const parsedEnvSchema = files[".env.schema"] ? parseEnvSchema(files[".env.schema"]!) : undefined;
        const { app: updatedApp, release } = await store.deployStaticRelease(app, session.user, files, {
          actorType: session.actorType,
          parsedEnvSchema,
        });
        await syncReleaseToS3(updatedApp.id, release.id, files, updatedApp.runtime_tier);
        sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(updatedApp) }, updatedApp.env_id);
        sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(updatedApp) }, updatedApp.env_id);
        return cors(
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
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);

      const body = (await req.json().catch(() => null)) as { repo_url?: string; branch?: string } | null;
      const repoUrl = body?.repo_url?.trim() ?? "";
      if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\.git)?\/?$/.test(repoUrl)) {
        return cors(jsonResponse({ error: "invalid_github_url", message: "Provide a valid https://github.com/owner/repo URL" }, 400), reqOrigin);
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
          return cors(
            jsonResponse({ error: "git_clone_failed", message: proc.stderr.toString().slice(0, 400) }, 400),
            reqOrigin,
          );
        }

        const buildRes = buildStaticProjectIfNeeded(repoDir);
        if (buildRes.error) {
          return cors(jsonResponse({ error: "build_failed", message: buildRes.error }, 422), reqOrigin);
        }
        const files = collectDirFiles(buildRes.publishDir);
        if (Object.keys(files).length === 0) {
          return cors(jsonResponse({ error: "no_deployable_files_in_repo" }, 400), reqOrigin);
        }

        const allFindings: Array<{ file: string; pattern: string; line: number }> = [];
        for (const [filePath, content] of Object.entries(files)) {
          for (const f of scanTextForSecrets(content)) {
            allFindings.push({ file: filePath, pattern: f.pattern, line: f.line });
          }
        }
        if (allFindings.length > 0) {
          return cors(jsonResponse({ error: "secret_leak_detected", findings: allFindings }, 422), reqOrigin);
        }

        const parsedEnvSchema = files[".env.schema"] ? parseEnvSchema(files[".env.schema"]!) : undefined;
        await store.setAppGitRepo(app.id, repoUrl);
        const { app: updatedApp, release } = await store.deployStaticRelease(app, session.user, files, {
          actorType: "git",
          parsedEnvSchema,
        });
        await syncReleaseToS3(updatedApp.id, release.id, files, updatedApp.runtime_tier);
        sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(updatedApp) }, updatedApp.env_id);
        sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(updatedApp) }, updatedApp.env_id);
        return cors(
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
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.evaluateUserRole(app, session.user))) return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      const manifest = JSON.parse(app.manifest_json || "{}") as { webhooks?: unknown[]; crons?: unknown[] };
      return cors(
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
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);

      const manifest = JSON.parse(app.manifest_json || "{}") as {
        crons?: Array<{ name: string; path: string; schedule: string }>;
      };
      const cron = (manifest.crons ?? []).find((c) => c.name === cronName);
      if (!cron) return cors(jsonResponse({ error: "cron_not_found" }, 404), reqOrigin);
      if (!/^\/[^/\\@]*$/.test(cron.path) || cron.path.includes("..")) {
        return cors(jsonResponse({ error: "invalid_cron_path" }, 400), reqOrigin);
      }
      const baseOrigin = appUrlFor(app.hostname);
      const targetUrl = new URL(cron.path, baseOrigin);
      if (targetUrl.origin !== new URL(baseOrigin).origin) {
        return cors(jsonResponse({ error: "invalid_cron_origin" }, 400), reqOrigin);
      }

      const cronSecret = process.env["EASIER_CRON_SECRET"] ?? "dev-local-cron-secret";
      const ts = Math.floor(Date.now() / 1000).toString();
      const sig = createHmac("sha256", cronSecret).update(`${ts}:${app.id}:${cron.path}`).digest("hex");
      const started = Date.now();
      try {
        const res = await fetch(targetUrl.toString(), {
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
        return cors(
          jsonResponse({ ok: res.ok, status: res.status, duration_ms: durationMs, body: body.slice(0, 1000) }),
          reqOrigin,
        );
      } catch (err) {
        return cors(
          jsonResponse({ error: err instanceof Error ? err.message : "cron_invoke_failed" }, 502),
          reqOrigin,
        );
      }
    }

    const rollbackMatch = path.match(/^\/v1\/apps\/([^/]+)\/rollback$/);
    if (req.method === "POST" && rollbackMatch) {
      const appKey = rollbackMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      const body = (await req.json().catch(() => ({}))) as { release_id?: string };
      try {
        const { app: updatedApp, release } = await store.rollbackRelease(app, session.user, session.actorType, body.release_id);
        sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(updatedApp) }, updatedApp.env_id);
        return cors(jsonResponse({ app: { ...updatedApp, url: appUrlFor(updatedApp.hostname) }, release }), reqOrigin);
      } catch (err) {
        return cors(jsonResponse({ error: err instanceof Error ? err.message : "rollback_failed" }, 400), reqOrigin);
      }
    }

    const envSchemaMatch = path.match(/^\/v1\/apps\/([^/]+)\/env-schema$/);
    if (req.method === "GET" && envSchemaMatch) {
      const appKey = envSchemaMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      return cors(jsonResponse({ app_id: app.id, slug: app.slug, ...store.getEnvSchemaSummary(app) }), reqOrigin);
    }

    const configMatch = path.match(/^\/v1\/apps\/([^/]+)\/config$/);
    if (req.method === "PUT" && configMatch) {
      const appKey = configMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      const body = (await req.json().catch(() => null)) as { vars?: Record<string, string> } | null;
      if (!body?.vars) return cors(jsonResponse({ error: "vars map required" }, 400), reqOrigin);
      try {
        const result = await store.setNonSensitiveConfig(app, session.user, session.actorType, body.vars);
        return cors(jsonResponse({ ok: true, updated_keys: result.updatedKeys }), reqOrigin);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "config_error";
        if (msg.startsWith("SENSITIVE_KEYS_BLOCKED:")) {
          const keys = msg.slice("SENSITIVE_KEYS_BLOCKED:".length).split(",");
          return cors(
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
        return cors(jsonResponse({ error: msg }, 400), reqOrigin);
      }
    }

    const logsMatch = path.match(/^\/v1\/apps\/([^/]+)\/logs$/);
    if (req.method === "GET" && logsMatch) {
      const appKey = logsMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const logs = await store.listAppLogs(app.id, limit);
      return cors(jsonResponse({ app_id: app.id, slug: app.slug, logs }), reqOrigin);
    }

    // Read-only SQLite Table Inspector & Backup Download (RFC-004 §6)
    const dbDownloadMatch = path.match(/^\/v1\/apps\/([^/]+)\/db\/download$/);
    if (req.method === "GET" && dbDownloadMatch) {
      const appKey = dbDownloadMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      const dbPath = join(store.storageDir, "apps", app.id, "data", "app.db");
      if (!existsSync(dbPath)) return cors(jsonResponse({ error: "db_not_initialized" }, 404), reqOrigin);
      return cors(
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
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      const dbPath = join(store.storageDir, "apps", app.id, "data", "app.db");
      if (!existsSync(dbPath)) {
        return cors(jsonResponse({ initialized: false, tables: [] }), reqOrigin);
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
        return cors(jsonResponse({ initialized: true, tables }), reqOrigin);
      } finally {
        ro.close();
      }
    }

    // Human-only Data Plane Secrets endpoint (never accepts actor_type=agent!)
    const secretsMatch = path.match(/^\/v1\/apps\/([^/]+)\/secrets$/);
    if (req.method === "POST" && secretsMatch) {
      if (session.actorType === "agent") {
        return cors(jsonResponse({ error: "agents_cannot_write_secrets" }, 403), reqOrigin);
      }
      const appKey = secretsMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      const body = (await req.json().catch(() => null)) as { secrets?: Record<string, string> } | null;
      if (!body?.secrets || Object.keys(body.secrets).length === 0) {
        return cors(jsonResponse({ error: "secrets map required" }, 400), reqOrigin);
      }
      const updatedKeys = await store.setDataPlaneSecrets(app, session.user, body.secrets);
      return cors(jsonResponse({ ok: true, updated_keys: updatedKeys }), reqOrigin);
    }

    // 8. Sharing (GET & PUT /v1/apps/:id/shares) — with Agent Approval Escalation Gate!
    const shareMatch = path.match(/^\/v1\/apps\/([^/]+)\/shares$/);
    if (shareMatch) {
      const appKey = shareMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);

      if (req.method === "GET") {
        if (!(await store.evaluateUserRole(app, session.user))) {
          return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
        }
        return cors(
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
          return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
        }
        const body = (await req.json().catch(() => null)) as {
          visibility?: Visibility;
          grant?: { email: string; role: "user" | "editor" };
          remove_email?: string;
        } | null;

        if (!body) return cors(jsonResponse({ error: "invalid_json" }, 400), reqOrigin);

        if (body.grant && body.grant.role !== "user" && body.grant.role !== "editor") {
          return cors(jsonResponse({ error: "invalid_role_must_be_user_or_editor" }, 400), reqOrigin);
        }

        // Security (H5): Agents require human approval for ANY visibility widening OR new principal grant!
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
          return cors(
            jsonResponse(
              {
                status: "approval_required",
                approval_id: approval.id,
                approval_url: approvalUrlFor(approval.id),
                expires_at: approval.expires_at,
                message: `Human confirmation required before agent can modify sharing on '${app.slug}'. Open the approval link to confirm.`,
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
        sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(updated) }, updated.env_id);

        return cors(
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

    // 9. Admin / Owner Kill Switch (Rename, Quarantine, Resume & Delete)
    const renameMatch = path.match(/^\/v1\/apps\/([^/]+)$/);
    if (req.method === "PATCH" && renameMatch) {
      const appKey = renameMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);
      const body = (await req.json().catch(() => null)) as { slug?: string } | null;
      if (!body?.slug?.trim()) return cors(jsonResponse({ error: "slug required" }, 400), reqOrigin);
      try {
        const renamed = await store.renameApp(app.id, body.slug, session.user);
        sse.broadcast({ type: "route.upsert", route: store.buildRouteRecord(renamed) }, renamed.env_id);
        return cors(jsonResponse({ app: { ...renamed, url: appUrlFor(renamed.hostname) } }), reqOrigin);
      } catch (err) {
        return cors(jsonResponse({ error: err instanceof Error ? err.message : "rename_failed" }, 409), reqOrigin);
      }
    }

    const deleteMatch = path.match(/^\/v1\/apps\/([^/]+)$/);
    if (req.method === "DELETE" && deleteMatch) {
      if (session.actorType === "agent") {
        return cors(jsonResponse({ error: "agents_cannot_delete_apps" }, 403), reqOrigin);
      }
      const appKey = deleteMatch[1]!;
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (app.owner_user_id !== session.user.id) return cors(jsonResponse({ error: "only_owner_can_delete" }, 403), reqOrigin);
      await store.deleteApp(app.id, session.user);
      sse.broadcast({ type: "route.delete", app_id: app.id }, app.env_id);
      return cors(jsonResponse({ ok: true, deleted_app_id: app.id }), reqOrigin);
    }

    const stateActionMatch = path.match(/^\/v1\/apps\/([^/]+)\/(quarantine|resume)$/);
    if (req.method === "POST" && stateActionMatch) {
      const appKey = stateActionMatch[1]!;
      const action = stateActionMatch[2]!;
      if (action === "resume" && session.actorType === "agent") {
        return cors(jsonResponse({ error: "agents_cannot_resume_quarantined_apps" }, 403), reqOrigin);
      }
      const app = (await store.getAppById(appKey)) ?? (await store.getAppBySlug(appKey));
      if (!app) return cors(jsonResponse({ error: "app_not_found" }, 404), reqOrigin);
      if (!(await store.canEdit(app, session.user))) return cors(jsonResponse({ error: "forbidden" }, 403), reqOrigin);

      const nextState = action === "quarantine" ? "quarantined" : "active";
      const updated = await store.setAppState(app.id, nextState, session.user.email, session.actorType);
      sse.broadcast({ type: "app.state", app_id: updated.id, state: updated.state }, updated.env_id);
      return cors(jsonResponse({ app: { ...updated, url: appUrlFor(updated.hostname) } }), reqOrigin);
    }

    // 10. Pending Access Requests & Agent Escalation Approvals
    if (req.method === "GET" && path === "/v1/approvals") {
      const approvals = (await store.listPendingApprovalsForOwner(session.user)).map((a) => ({
        ...a,
        approval_url: approvalUrlFor(a.id),
        payload: JSON.parse(a.payload_json),
      }));
      return cors(jsonResponse({ approvals }), reqOrigin);
    }

    const decideMatch = path.match(/^\/v1\/approvals\/([^/]+)\/decide$/);
    if (req.method === "POST" && decideMatch) {
      if (session.actorType === "agent") {
        return cors(jsonResponse({ error: "agents_cannot_decide_approvals" }, 403), reqOrigin);
      }
      const approvalId = decideMatch[1]!;
      const body = (await req.json().catch(() => null)) as {
        decision?: "approved" | "denied";
        role?: Exclude<AppRole, "owner">;
      } | null;
      if (!body?.decision) {
        return cors(jsonResponse({ error: "decision required" }, 400), reqOrigin);
      }
      if (body.role && body.role !== "user" && body.role !== "editor") {
        return cors(jsonResponse({ error: "invalid_role" }, 400), reqOrigin);
      }
      try {
        const { approval, updatedApp } = await store.decideApproval(
          approvalId,
          session.user,
          body.decision,
          body.role ?? "user",
        );
        if (updatedApp) {
          sse.broadcast({ type: "acl.upsert", acl: await store.buildAclRecord(updatedApp) }, updatedApp.env_id);
        }
        return cors(jsonResponse({ approval }), reqOrigin);
      } catch (err) {
        return cors(jsonResponse({ error: err instanceof Error ? err.message : "error" }, 400), reqOrigin);
      }
    }

    return cors(jsonResponse({ error: "not_found" }, 404), reqOrigin);
  };
}
