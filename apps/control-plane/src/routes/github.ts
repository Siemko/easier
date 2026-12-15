import { randomBytes } from "node:crypto";
import { readJson } from "../http/body.ts";
import type { AppContext, AppRouter, Session } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import type { GithubAppLink } from "../store/github.ts";
import { deployBranchCommit, githubAccessProblem, runGithubJobs } from "./github-webhook.ts";

/**
 * Whether `name` is a branch name a link may use: the basics of `git check-ref-format --branch` on a conservative
 * character set (letters, digits, `.`, `_`, `-`, `/`): no leading `-`, no leading or trailing `/`, no `//`, no `..`,
 * no component starting with `.` or ending with `.lock`, and no trailing `.`.
 */
export function isValidBranchName(name: string): boolean {
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(name)) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  if (name.includes("//") || name.includes("..")) return false;
  return name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

/** A person (a browser session or their CLI), not an agent or a service token. */
const isHuman = (session: Session) => session.actorType === "human" && session.tokenKind !== "service";

const humanRequired = (what: string) =>
  jsonResponse({ error: "human_required", message: `Only a person can ${what}, not an agent.` }, 403);

const notConfigured = () =>
  jsonResponse(
    { error: "github_app_not_configured", message: "GitHub deploys aren't enabled on this Easier." },
    503,
  );

/**
 * Connecting GitHub and linking apps to repositories (docs/operations/github-app.md).
 *
 * **Which repositories a person may link** is only ever what GitHub answers to that person's own authorization of the
 * App (user-to-server OAuth, web flow): the installations they can access and, in each, the repositories they can
 * access (`GET /user/installations/…`, with their token, used once and never stored). The `installation_id` GitHub
 * appends to the App's setup URL after an installation is never used: anyone can send a signed-in user to
 * `/github/setup?installation_id=<someone else's>`, so trusting it would let them link (and deploy) another
 * organization's private repositories. The setup URL only starts the authorization again.
 *
 * **Whose account it is.** A connect flow belongs to the Easier user whose browser session started it: its `state` is
 * kept server-side with their user id, and the browser gets only a short-lived cookie with the flow's handle (as for
 * Google sign-in). The callback takes the flow only with that cookie and that state, and only from the same user's
 * session. So a callback URL someone else crafted (their own GitHub authorization's code, with their state) can't
 * attach their GitHub account to a victim's Easier account (the victim's apps would then deploy their code), and a
 * victim who authorizes on a link someone sent them can't attach the victim's GitHub account to the sender's Easier
 * account: the flow cookie stays in the sender's browser.
 *
 * **People only.** Connecting GitHub, listing the repositories it reaches, disconnecting it and linking an app to a
 * repository are a person's acts: agents can see an app's link and unlink it, nothing more.
 *
 * **Access lost later** (someone leaves an organization, an editor is removed): before each deploy, the person who
 * linked it must still be able to edit the app and still have write access on GitHub (routes/github-webhook.ts).
 */
export function registerGithubRoutes(router: AppRouter, ctx: AppContext): void {
  const { store, config } = ctx;
  const callbackUrl = () => `${ctx.publicCpOrigin()}/github/callback`;
  const toDashboard = (outcome: string, cookies: readonly string[] = []) => {
    const headers = new Headers({
      Location: `${config.webOrigin}/settings?github=${encodeURIComponent(outcome)}`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    });
    for (const cookie of cookies) headers.append("Set-Cookie", cookie);
    return new Response(null, { status: 303, headers });
  };

  /** The signed-in person's browser session (cookie): connecting GitHub is a person's act, never a token's. */
  const browserSession = async (req: Request): Promise<Session | null> => {
    if (!ctx.readSessionCookie(req)) return null;
    const session = await ctx.resolveSession(req);
    return session && session.tokenKind === "session" && session.actorType === "human" ? session : null;
  };

  /** Sends the browser to GitHub's authorization page with a new connect flow bound to `session`'s user. */
  const startAuthorization = async (session: Session) => {
    const state = randomBytes(32).toString("base64url");
    const handle = await store.identities.createFlow({
      provider: "github",
      state,
      nonce: "",
      codeVerifier: "",
      appId: "",
      returnTo: "/settings",
      iapState: "",
      userId: session.user.id,
    });
    return new Response(null, {
      status: 303,
      headers: {
        Location: ctx.github!.authorizeUrl(state, callbackUrl()),
        "Set-Cookie": ctx.oauthFlowCookie(state, handle),
        "Cache-Control": "no-store",
        "Referrer-Policy": "same-origin",
      },
    });
  };

  // "Connect GitHub" (a form on the dashboard, posted with its session cookie): an allowed Origin, like every form.
  router.post("/github/connect", "public", async ({ req }) => {
    if (!ctx.isTrustedFormOrigin(req)) return jsonResponse({ error: "forbidden_origin" }, 403);
    if (!ctx.github) return toDashboard("off");
    const session = await browserSession(req);
    if (!session) return toDashboard("signin");
    return startAuthorization(session);
  });

  // The App's setup URL, where GitHub sends people after installing it or changing its repositories. Its
  // `installation_id` is ignored (see above): it only refreshes what the person's own authorization reaches.
  router.get("/github/setup", "public", async ({ req }) => {
    if (!ctx.github) return toDashboard("off");
    const session = await browserSession(req);
    if (!session) return toDashboard("signin");
    return startAuthorization(session);
  });

  // GitHub's redirect back from the authorization page.
  router.get("/github/callback", "public", async ({ req, url }) => {
    const github = ctx.github;
    if (!github) return toDashboard("off");
    const state = url.searchParams.get("state") ?? "";
    const flow = await store.identities.consumeFlow(ctx.readOAuthFlowCookie(req, state), state, "github");
    // Nothing was taken: leave every flow cookie alone (one with this name may belong to a flow in progress).
    if (!flow) return toDashboard("expired");
    const clear = [ctx.clearOAuthFlowCookie(state)];
    const session = await browserSession(req);
    if (!session || session.user.id !== flow.userId) return toDashboard("signin", clear);
    if (url.searchParams.has("error")) return toDashboard("cancelled", clear);
    const code = url.searchParams.get("code") ?? "";
    if (!code) return toDashboard("failed", clear);
    let access;
    try {
      access = await github.userAccess(code, callbackUrl());
    } catch (err) {
      console.warn("[github] connecting GitHub failed:", (err as Error)?.message);
      return toDashboard("failed", clear);
    }
    await store.github.saveConnection(session.user.id, access);
    await store.audit.record(
      "",
      session.user.email,
      "human",
      "github.connected",
      `Connected GitHub as @${access.user.login} (${access.repositories.length} repositories)`,
      { user_id: session.user.id, github_user_id: access.user.id, truncated: access.truncated },
    );
    return toDashboard("connected", clear);
  });

  // What the dashboard shows: whether GitHub deploys are on, the person's connection and the repositories they may link.
  router.get("/v1/github", "session", async ({ session }) => {
    if (!ctx.github) return jsonResponse({ enabled: false, connection: null, repositories: [] });
    if (!isHuman(session)) return humanRequired("list the repositories of a GitHub connection");
    const connection = await store.github.connection(session.user.id);
    return jsonResponse({
      enabled: true,
      install_url: ctx.github.installUrl(),
      connect_url: `${ctx.publicCpOrigin()}/github/connect`,
      // Whether a repository with a `build` script is built here (in CodeBuild, for owners it is rolled out to) rather
      // than refused: what the New app dialog says about it.
      static_builds: ctx.deploys.buildsStatically({ env_id: store.defaultEnvId, owner_email: session.user.email }),
      connection: connection
        ? { login: connection.login, connected_at: new Date(connection.refreshedAt).toISOString() }
        : null,
      repositories: connection
        ? (await store.github.repositories(session.user.id)).map((r) => ({
            id: r.id,
            full_name: r.fullName,
            private: r.private,
            default_branch: r.defaultBranch,
          }))
        : [],
    });
  });

  router.delete("/v1/github", "session", async ({ session }) => {
    if (!isHuman(session)) return humanRequired("disconnect GitHub");
    await store.github.disconnect(session.user.id);
    await store.audit.record("", session.user.email, session.actorType, "github.disconnected", "Disconnected GitHub", {
      user_id: session.user.id,
    });
    return jsonResponse({ ok: true });
  });

  const linkView = (link: GithubAppLink | null) =>
    link
      ? {
          repository_id: link.repoId,
          full_name: link.fullName,
          branch: link.branch,
          linked_at: new Date(link.linkedAt).toISOString(),
        }
      : null;

  router.get("/v1/apps/:id/github", "session", async ({ params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "view");
    if (app instanceof Response) return app;
    return jsonResponse({ enabled: Boolean(ctx.github), link: linkView(await store.github.link(app.id)) });
  });

  // Links the app to a repository the person may link (and deploys the branch's head now); pushes to the branch deploy
  // it from then on, and the repository's pull requests get previews.
  router.put("/v1/apps/:id/github", "session", async ({ req, params, session }) => {
    const github = ctx.github;
    if (!github) return notConfigured();
    if (!isHuman(session)) return humanRequired("link an app to a GitHub repository");
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    if ((await store.apps.previewInfoFor(app.id, session.user)).is_preview) {
      return jsonResponse({ error: "preview_follows_parent", message: "Link the preview's parent app instead." }, 409);
    }
    const body = await readJson<{ repository_id: unknown; branch: unknown }>(req);
    const repoId = typeof body?.repository_id === "number" ? body.repository_id : 0;
    const access = repoId > 0 ? await store.github.repository(session.user.id, repoId) : null;
    // What GitHub says about the repository now, with the installation's token (it may have been renamed, made
    // private or public, or left the installation since the person connected).
    const repo = access ? await github.repository({ installationId: access.installationId, repoId: access.id }) : null;
    if (!access || !repo || repo.id !== access.id) {
      return jsonResponse(
        {
          error: "github_repository_not_connected",
          message: "Connect GitHub (or connect again after giving the Easier app access) to link this repository.",
        },
        404,
      );
    }
    const branch = typeof body?.branch === "string" && body.branch.trim() ? body.branch.trim() : repo.defaultBranch;
    if (!isValidBranchName(branch)) return jsonResponse({ error: "invalid_branch" }, 400);
    const target = { installationId: access.installationId, repoId: repo.id, fullName: repo.fullName };
    // Private or public: the person must have write access to it on GitHub now.
    const problem = await githubAccessProblem(ctx, github, session.user.id, target);
    if (problem) return jsonResponse({ error: "github_access_lost", message: `Can't link: ${problem}.` }, 403);
    const head = await github.branchHead(target, branch);
    const link = await store.github.setLink(
      { appId: app.id, ...target, branch, linkedBy: session.user.id },
      session.user.email,
      session.actorType,
    );

    // The branch's current head, deployed in the background exactly like a push (as the owner, fenced, re-checked).
    if (head) {
      void runGithubJobs(
        ctx,
        [{ app, run: () => deployBranchCommit(ctx, github, app, link, target, head, `Linking ${repo.fullName}`) }],
        `Linking ${repo.fullName}`,
        repo.fullName,
      );
    }
    return jsonResponse({ link: linkView(link), queued: head ? 1 : 0 }, 202);
  });

  router.delete("/v1/apps/:id/github", "session", async ({ params, session }) => {
    const app = await ctx.loadApp(params["id"]!, session, "edit");
    if (app instanceof Response) return app;
    const unlinked = await store.github.unlink(app.id, session.user.email, session.actorType, "Stopped deploying from GitHub");
    return jsonResponse({ ok: true, unlinked });
  });
}
