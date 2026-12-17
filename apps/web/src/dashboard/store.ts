/**
 * The signed-in dashboard's shared state (user, apps, approvals) and the actions every view uses. Feedback goes
 * through toasts (`notify`); every action resolves to a boolean so callers can close dialogs on success.
 */
import type { Visibility } from "@easier/schema";
import { createContext, createMemo, createSignal, onCleanup, useContext } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { ApiError, apiRequest, describeError } from "../api.ts";
import {
  formatAppUrl,
  type ApprovalSummary,
  type AppSummary,
  type BuildState,
  type DeployResponse,
  type PublicSharingStatus,
  type UserSummary,
  waitForBuild,
} from "../apps.ts";
import { type DeployProblem, explainDeployError, explainLinkError } from "./deploy-errors.ts";
import { type UsageReport, withGrantKeys } from "./model.ts";
import type { DeployFiles } from "../files.ts";
import { notify, type ToastAction } from "./ui.tsx";

/**
 * On a plan-limit refusal the account can lift by upgrading (billing on, on Free: `upgrade_plan` "pro"), the toast
 * offers the upgrade (Settings, the plan card).
 */
export function upgradeAction(err: unknown): ToastAction | undefined {
  if (!(err instanceof ApiError) || err.code !== "quota_exceeded") return undefined;
  const body = err.body as { upgrade_plan?: unknown } | null;
  return body?.upgrade_plan === "pro" ? { label: "Upgrade to Pro", href: "/settings#plan" } : undefined;
}

export interface TokenSummary {
  readonly prefix: string;
  readonly kind: "session" | "cli" | "agent";
  readonly created_at: string;
  readonly expires_at: string | null;
  readonly last_used_at: string | null;
}

export interface IssuedToken {
  readonly kind: "cli" | "agent";
  readonly token: string;
  readonly expires_at: string | null;
}

export type DeploySource =
  | { readonly kind: "files"; readonly files: DeployFiles }
  | { readonly kind: "zip"; readonly zip: ArrayBuffer }
  | { readonly kind: "github"; readonly repoUrl: string };

/**
 * Where a deploy is: the app is being created, then its files are sent (and, for a server app, built), or for a
 * connected repository, the app is linked to it.
 */
export type DeployStep = "creating" | "uploading" | "linking";

export type DeployResult =
  | { readonly ok: true; readonly app: AppSummary }
  | { readonly ok: false; readonly problem: DeployProblem };

/**
 * `app` on a failure: the app exists, so the caller can retry onto it. `state` says what became of its link:
 * "unlinked" (nothing linked: created without a repository), "linked" (linked, but not deployed or linked to another
 * repository: the problem says which) or "unknown" (the answer to the link request was lost and the link can't be read).
 */
export type CreateFromGithubResult =
  | { readonly ok: true; readonly app: AppSummary }
  | {
      readonly ok: false;
      readonly problem: DeployProblem;
      readonly app?: AppSummary;
      readonly state?: "unlinked" | "linked" | "unknown";
    };

/** How long a just-linked app is expected to be deploying its branch's head before its page stops saying so. */
const GITHUB_DEPLOY_WINDOW_MS = 5 * 60_000;

/** An app's link as `GET /v1/apps/:id/github` reports it. */
interface CurrentLink {
  readonly repository_id: number;
  readonly full_name: string;
  readonly branch: string;
}

/** Creating an app answered 200: the name was already one of the person's apps. */
class ExistingAppError extends Error {}

const ALWAYS_ON_REFUSALS: Readonly<Record<string, string>> = {
  only_owner_can_set_always_on: "Only the app's owner can keep it awake.",
  agents_cannot_set_always_on: "Agents can't keep apps awake; a person has to.",
  not_a_container_app: "Only container apps (a database, Streamlit or Gradio) sleep, so only they can be kept awake.",
};

export function createDashboardStore(initialUser: UserSummary, hooks: { readonly onSignedOut: () => void }) {
  const [user, setUser] = createSignal<UserSummary>(initialUser);
  const [publicSharing, setPublicSharing] = createSignal<PublicSharingStatus | null>(null);
  /** The Google Workspace domain Google vouched for at the user's last Google sign-in ('' if none). */
  const [googleWorkspaceDomain, setGoogleWorkspaceDomain] = createSignal("");
  // A store, reconciled by id on every refresh: an app or approval keeps its object identity across polls, so `<For>`
  // rows (and their focus, open menus and drafts) survive, and views re-render only what changed.
  const [data, setData] = createStore<{ apps: AppSummary[]; approvals: ApprovalSummary[] }>({ apps: [], approvals: [] });
  const apps = (): readonly AppSummary[] => data.apps;
  const approvals = (): readonly ApprovalSummary[] => data.approvals;
  const [loaded, setLoaded] = createSignal(false);
  const [offline, setOffline] = createSignal<string | null>(null);
  /** Release builds this tab is following, by app id, so lists can say "Building #4". */
  const [builds, setBuilds] = createSignal<Readonly<Record<string, { seq: number; status: BuildState["status"] }>>>({});

  const myApps = createMemo(() => apps().filter((a) => a.owner_email === user().email));
  const sharedApps = createMemo(() => apps().filter((a) => a.owner_email !== user().email));
  const appById = (id: string) => apps().find((a) => a.id === id) ?? null;

  // A refresh's answer is a snapshot from when it was asked: it's dropped when a change was sent or acknowledged since
  // (it may predate the change, and would undo what the change showed) or when a newer refresh already applied.
  let mutations = 0;
  let refreshes = 0;
  let appliedRefresh = 0;
  /** Wraps a change sent to the API: refreshes asked before it, or while it runs, don't apply. */
  const mutate = async <T>(change: () => Promise<T>): Promise<T> => {
    mutations++;
    try {
      return await change();
    } finally {
      mutations++;
    }
  };

  const refresh = async () => {
    const seq = ++refreshes;
    const mutationsAtStart = mutations;
    const stale = () => mutations !== mutationsAtStart || seq < appliedRefresh;
    try {
      const [me, appsData, aprData] = await Promise.all([
        apiRequest<{ user: UserSummary; public_sharing?: PublicSharingStatus; google_workspace_domain?: string }>(
          "/v1/me",
        ),
        apiRequest<{ apps: AppSummary[] }>("/v1/apps"),
        apiRequest<{ approvals: ApprovalSummary[] }>("/v1/approvals"),
      ]);
      if (stale()) return;
      appliedRefresh = seq;
      setUser((prev) => (JSON.stringify(prev) === JSON.stringify(me.user) ? prev : me.user));
      if (me.public_sharing) setPublicSharing(me.public_sharing);
      setGoogleWorkspaceDomain(me.google_workspace_domain ?? "");
      setData("apps", reconcile(withGrantKeys(appsData.apps), { key: "id" }));
      setData("approvals", reconcile(aprData.approvals, { key: "id" }));
      setOffline(null);
      setLoaded(true);
    } catch (err) {
      if (stale()) return;
      setLoaded(true);
      if (err instanceof ApiError && err.status === 401) return;
      setOffline(describeError(err));
    }
  };

  // Poll while the tab is visible, and catch up when it regains focus.
  void refresh();
  const timer = setInterval(() => {
    if (document.visibilityState === "visible") void refresh();
  }, 5000);
  const onFocus = () => void refresh();
  window.addEventListener("focus", onFocus);
  onCleanup(() => {
    clearInterval(timer);
    window.removeEventListener("focus", onFocus);
  });

  /** Runs an API action with toast feedback, then refreshes; returns whether it succeeded. */
  const run = async (failTitle: string, action: () => Promise<string | void>): Promise<boolean> => {
    try {
      const msg = await mutate(action);
      if (msg) notify.ok(msg);
      await refresh();
      return true;
    } catch (err) {
      notify.err(failTitle, describeError(err), upgradeAction(err));
      return false;
    }
  };

  /**
   * Server apps answer 202 while their release builds; the previous release stays live meanwhile, so "Live" is only
   * announced once the build succeeded.
   */
  const followBuild = async (app: AppSummary, res: DeployResponse) => {
    const url = formatAppUrl(app);
    if (!res.build || res.build.status === "succeeded") {
      notify.ok(`${app.slug} is live`, url);
      return;
    }
    const seq = res.release.seq_num;
    const setBuild = (status: BuildState["status"] | null) =>
      setBuilds((b) => {
        const next = { ...b };
        if (status) next[app.id] = { seq, status };
        else delete next[app.id];
        return next;
      });
    setBuild(res.build.status);
    const toast = notify.info(`Building release #${seq} of ${app.slug}`, "The previous release stays live until it is deployed.");
    const outcome = await waitForBuild(
      res.release.id,
      async () => (await apiRequest<{ build?: BuildState | null }>(`/v1/apps/${app.id}/status`)).build,
      (status) => setBuild(status),
    );
    setBuild(null);
    if (outcome.ok) notify.update(toast, "ok", `${app.slug} release #${seq} is live`, url);
    else notify.update(toast, "err", `Release #${seq} of ${app.slug} is not live`, outcome.message);
    await refresh();
  };

  /**
   * Creates the app (or reuses one you own with that slug) and deploys a release to it. A failure comes back as a
   * plain-language problem (what went wrong, what to fix) for the dialog to show next to the form, not as a toast.
   */
  const deploy = (slug: string, source: DeploySource, onStep?: (step: DeployStep) => void): Promise<DeployResult> =>
    deployRelease(source, onStep, async () => {
      onStep?.("creating");
      const { app } = await apiRequest<{ app: AppSummary }>("/v1/apps", {
        method: "POST",
        body: JSON.stringify({ name: slug }),
      });
      return app;
    });

  /**
   * Deploys a new release to an app that exists (its page's "Deploy new version"): straight to it, by id, so an editor
   * who isn't its owner can too, and nothing is created under its name.
   */
  const deployTo = (app: AppSummary, source: DeploySource, onStep?: (step: DeployStep) => void): Promise<DeployResult> =>
    deployRelease(source, onStep, async () => app);

  const deployRelease = async (
    source: DeploySource,
    onStep: ((step: DeployStep) => void) | undefined,
    target: () => Promise<AppSummary>,
  ): Promise<DeployResult> => {
    try {
      const { app, res } = await mutate(async () => {
        const app = await target();
        onStep?.("uploading");
        const res =
          source.kind === "zip"
            ? await apiRequest<DeployResponse>(`/v1/apps/${app.id}/deploy-zip`, {
                method: "POST",
                headers: { "Content-Type": "application/zip" },
                body: source.zip,
              })
            : source.kind === "github"
              ? await apiRequest<DeployResponse>(`/v1/apps/${app.id}/deploy-github`, {
                  method: "POST",
                  body: JSON.stringify({ repo_url: source.repoUrl }),
                })
              : await apiRequest<DeployResponse>(`/v1/apps/${app.id}/deploy`, {
                  method: "POST",
                  body: JSON.stringify({ files: source.files }),
                });
        return { app, res };
      });
      await refresh();
      void followBuild(app, res);
      return { ok: true, app };
    } catch (err) {
      // An app created before its release failed stays (empty) under that name: deploying again reuses it.
      void refresh();
      return { ok: false, problem: explainDeployError(err, source.kind) };
    }
  };

  /**
   * Creates a private app and links it to a repository of the person's connected GitHub account
   * (`PUT /v1/apps/:id/github`), which deploys the branch's head in the background; pushes deploy from then on. The one
   * flow behind both "Create app" entry points (the New app dialog and Settings → GitHub).
   *
   * When linking fails the app stays, empty: it is never deleted here, since the name may have been an app the person
   * already had. The result then carries it (`app`), so a retry under the same name links it instead of making another.
   * Pass it back as `existing`. A name that is already one of the person's apps is refused up front, not linked over.
   */
  const createFromGithub = async (
    slug: string,
    repo: { readonly id: number; readonly full_name: string },
    branch: string,
    existing: AppSummary | null,
    onStep?: (step: DeployStep) => void,
  ): Promise<CreateFromGithubResult> => {
    let app = existing;
    try {
      app = await mutate(async () => {
        if (existing) return existing;
        onStep?.("creating");
        const res = await apiRequest<{ app: AppSummary; created?: boolean }>("/v1/apps", {
          method: "POST",
          body: JSON.stringify({ name: slug }),
        });
        if (res.created === false) throw new ExistingAppError();
        return res.app;
      });
    } catch (err) {
      void refresh();
      if (err instanceof ExistingAppError) {
        return {
          ok: false,
          problem: {
            title: "That name is already taken by one of your apps",
            fix: "One of your apps, or one shared with you, already has that name — maybe the empty app a previous try created. Link it from its Settings tab, or pick another name.",
            field: "name",
          },
        };
      }
      return { ok: false, problem: explainDeployError(err) };
    }
    const target = app;
    const settings = { label: "Open the app's Settings tab", href: `/apps/${target.id}?tab=settings` };

    // A retry onto an app that may already be linked (the first answer was lost, or the branch was wrong): a link to
    // another repository is never replaced from here, and one that can't be read is not guessed at.
    if (existing) {
      const current = await readLink(target.id);
      if (!current.ok) {
        return { ok: false, app: target, state: "unknown", problem: unknownOutcome(target.slug, settings) };
      }
      if (current.link && current.link.repository_id !== repo.id) {
        return {
          ok: false,
          app: target,
          state: "linked",
          problem: {
            title: `${target.slug} is already linked to ${current.link.full_name}`,
            fix: "Choose that repository again to fix its branch, pick another app name, or change the link from the app's Settings tab. It isn't replaced from here.",
            action: settings,
          },
        };
      }
    }

    let queued: unknown;
    try {
      queued = await mutate(async () => {
        onStep?.("linking");
        const res = await apiRequest<{ queued?: number }>(`/v1/apps/${target.id}/github`, {
          method: "PUT",
          body: JSON.stringify({ repository_id: repo.id, branch }),
        });
        return res?.queued;
      });
    } catch (err) {
      void refresh();
      // Whatever the outcome (refused, gateway error, lost answer), the link is read again: nothing is assumed.
      const problem = explainLinkError(err);
      const current = await readLink(target.id);
      if (!current.ok) return { ok: false, app: target, state: "unknown", problem: unknownOutcome(target.slug, settings) };
      if (current.link?.repository_id === repo.id && current.link.branch === branch) {
        // Linked as asked, but a queued deploy is not confirmed (the server may have queued nothing): success without
        // the "Deploying…" expectation.
        await refresh();
        return { ok: true, app: target };
      }
      if (!current.link) return { ok: false, problem, app: target, state: "unlinked" };
      // Still linked to what it was linked to: say so next to the error.
      return {
        ok: false,
        app: target,
        state: "linked",
        problem: {
          ...problem,
          fix: `${problem.fix} The app ${target.slug} is still linked to ${current.link.full_name}@${current.link.branch}.`,
          action: settings,
        },
      };
    }
    await refresh();
    if (queued === 0) {
      clearGithubDeploy(target.id);
      // Linked, but the branch has no head to deploy: saying "created" would leave an empty app behind a success.
      return {
        ok: false,
        app: target,
        state: "linked",
        problem: {
          title: "Nothing was deployed",
          fix: `Branch “${branch}” doesn't exist on GitHub or has no commits. The app is linked to the repository but nothing was deployed. Correct the branch and try again.`,
          field: "branch",
        },
      };
    }
    expectGithubDeploy(target.id);
    return { ok: true, app: target };
  };

  /** The app's current link: `ok: false` when it can't be read. */
  const readLink = async (appId: string): Promise<{ ok: true; link: CurrentLink | null } | { ok: false }> => {
    try {
      const res = await apiRequest<{ link?: CurrentLink | null }>(`/v1/apps/${appId}/github`);
      return { ok: true, link: res?.link ?? null };
    } catch {
      return { ok: false };
    }
  };

  const unknownOutcome = (slug: string, settings: { label: string; href: string }): DeployProblem => ({
    title: "We can't tell whether the repository was linked",
    fix: `The answer to the link request didn't reach us. The app ${slug} exists; open its Settings tab to see whether it is linked before trying again.`,
    action: settings,
  });

  /** App ids whose branch head was queued for deploy by a link made in this tab, with when that window ends. */
  const [githubDeploys, setGithubDeploys] = createSignal<Readonly<Record<string, number>>>({});
  /** Remembers that linking `appId` queued a deploy, so its page says "Deploying…" only while one is expected. */
  const expectGithubDeploy = (appId: string) =>
    setGithubDeploys((d) => ({ ...d, [appId]: Date.now() + GITHUB_DEPLOY_WINDOW_MS }));
  /** Forgets the expectation: the link queued nothing, or was removed. */
  const clearGithubDeploy = (appId: string) =>
    setGithubDeploys((d) => {
      const { [appId]: _gone, ...rest } = d;
      return rest;
    });
  /** When the deploy a link queued for `appId` stops being expected (ms since the epoch), or undefined if none was. */
  const githubDeployUntil = (appId: string): number | undefined => githubDeploys()[appId];

  const updateShares = (app: AppSummary, body: Record<string, unknown>) =>
    apiRequest<{ status?: string }>(`/v1/apps/${app.id}/shares`, { method: "PUT", body: JSON.stringify(body) });

  const setVisibility = (app: AppSummary, visibility: Visibility) =>
    run(`Could not change who can open ${app.slug}`, async () => {
      const res = await updateShares(app, { visibility });
      return res.status === "approval_required"
        ? `Approval requested to change ${app.slug} access`
        : `Updated who can open ${app.slug}`;
    });

  /** Adds a person: "applied" once they can open the app, "approval_required" when it waits for a person, else false. */
  const grant = async (
    app: AppSummary,
    email: string,
    role: "user" | "editor",
  ): Promise<"applied" | "approval_required" | false> => {
    let outcome: "applied" | "approval_required" = "applied";
    const ok = await run(`Could not share ${app.slug}`, async () => {
      const res = await updateShares(app, { grant: { email, role } });
      outcome = res.status === "approval_required" ? "approval_required" : "applied";
      return outcome === "approval_required"
        ? `Approval requested to share ${app.slug} with ${email}`
        : `Shared ${app.slug} with ${email}`;
    });
    return ok ? outcome : false;
  };

  const revokeGrant = (app: AppSummary, email: string) =>
    run(`Could not remove ${email}`, async () => {
      await updateShares(app, { remove_email: email });
      return `Removed ${email} from ${app.slug}`;
    });

  const togglePause = (app: AppSummary) => {
    const action = app.state === "quarantined" ? "resume" : "quarantine";
    return run(`Could not ${action === "resume" ? "resume" : "pause"} ${app.slug}`, async () => {
      await apiRequest(`/v1/apps/${app.id}/${action}`, { method: "POST" });
      return action === "resume" ? `${app.slug} is running again` : `${app.slug} is paused`;
    });
  };

  /** Always on (owner only): the app never sleeps, and holds one of the owner's awake apps. */
  const setAlwaysOn = (app: Pick<AppSummary, "id" | "slug">, on: boolean) =>
    run(on ? `Could not keep ${app.slug} awake` : `Could not let ${app.slug} sleep`, async () => {
      try {
        const res = await apiRequest<{ app?: { always_on?: number | boolean } }>(`/v1/apps/${app.id}/always-on`, {
          method: "PUT",
          body: JSON.stringify({ always_on: on }),
        });
        // Shown at once, whatever a refresh still in flight says.
        setData("apps", (a) => a.id === app.id, { always_on: res.app?.always_on ?? (on ? 1 : 0) });
      } catch (err) {
        // The refusals without a message of their own (quota_exceeded and the rest already explain themselves).
        const plain = err instanceof ApiError && err.message === err.code ? ALWAYS_ON_REFUSALS[err.code] : undefined;
        throw plain ? new Error(plain) : err;
      }
      return on ? `${app.slug} stays awake` : `${app.slug} sleeps when idle again`;
    });

  const deleteApp = (app: Pick<AppSummary, "id" | "slug">) =>
    run(`Could not delete ${app.slug}`, async () => {
      await apiRequest(`/v1/apps/${app.id}`, { method: "DELETE" });
      return `Deleted ${app.slug}`;
    });

  const renameApp = (app: AppSummary, slug: string) =>
    run("Rename failed", async () => {
      await apiRequest(`/v1/apps/${app.id}`, { method: "PATCH", body: JSON.stringify({ slug }) });
      return `Renamed ${app.slug} to ${slug}`;
    });

  const decide = async (apr: ApprovalSummary, decision: "approved" | "denied", role: "user" | "editor" = "user") => {
    const ok = await run("Could not record your decision", async () => {
      await apiRequest(`/v1/approvals/${apr.id}/decide`, { method: "POST", body: JSON.stringify({ decision, role }) });
      return `${decision === "approved" ? "Approved" : "Denied"}: ${describeApproval(apr)}`;
    });
    // A refusal may have expired the request (its app deleted, or a preview's change filed before #24): drop it.
    if (!ok) await refresh().catch(() => undefined);
    return ok;
  };

  /**
   * Deploys a starter template into a new private app (one request: `POST /v1/templates/:id/deploy`; the control plane
   * names it). Returns the app, or null after telling the user why not.
   */
  const deployTemplate = async (templateId: string, name: string): Promise<AppSummary | null> => {
    try {
      const res = await mutate(() =>
        apiRequest<DeployResponse & { app: AppSummary }>(`/v1/templates/${encodeURIComponent(templateId)}/deploy`, {
          method: "POST",
          body: JSON.stringify({}),
        }),
      );
      await refresh();
      void followBuild(res.app, res);
      return res.app;
    } catch (err) {
      notify.err(`Could not deploy ${name}`, describeError(err));
      return null;
    }
  };

  const createToken = async (kind: "cli" | "agent", days: number): Promise<IssuedToken | null> => {
    try {
      const data = await apiRequest<{ token: string; expires_at: string | null }>(
        kind === "cli" ? "/v1/auth/cli-tokens" : "/v1/auth/agent-tokens",
        { method: "POST", body: kind === "agent" ? JSON.stringify({ expires_in_days: days }) : undefined },
      );
      return { kind, token: data.token, expires_at: data.expires_at };
    } catch (err) {
      notify.err("Could not create the token", describeError(err));
      return null;
    }
  };

  const listTokens = async (): Promise<readonly TokenSummary[] | null> => {
    try {
      return (await apiRequest<{ tokens: TokenSummary[] }>("/v1/auth/tokens")).tokens;
    } catch (err) {
      notify.err("Could not list your tokens", describeError(err));
      return null;
    }
  };

  /** The account's plan and each limit's usage; null (with a toast) when it couldn't be loaded. */
  const getUsage = async (): Promise<UsageReport | null> => {
    try {
      return await apiRequest<UsageReport>("/v1/me/usage");
    } catch (err) {
      notify.err("Could not load your plan's usage", describeError(err));
      return null;
    }
  };

  /** Sends the person to Polar's checkout for Pro (the plan changes once Polar confirms the payment). */
  const startCheckout = async (interval: "month" | "year"): Promise<boolean> => {
    try {
      const { url } = await apiRequest<{ url: string }>("/v1/billing/checkout", {
        method: "POST",
        body: JSON.stringify({ interval }),
      });
      window.location.assign(url);
      return true;
    } catch (err) {
      notify.err("Could not start the upgrade", describeError(err));
      return false;
    }
  };

  /** Sends the person to Polar's billing portal (cancel, invoices, payment method). */
  const openBillingPortal = async (): Promise<boolean> => {
    try {
      const { url } = await apiRequest<{ url: string }>("/v1/billing/portal", { method: "POST" });
      window.location.assign(url);
      return true;
    } catch (err) {
      notify.err("Could not open billing", describeError(err));
      return false;
    }
  };

  const revokeToken = (prefix: string) =>
    run("Could not revoke the token", async () => {
      await apiRequest(`/v1/auth/tokens/${encodeURIComponent(prefix)}`, { method: "DELETE" });
      return `Revoked ${prefix}…`;
    });

  const revokeAgentTokens = () =>
    run("Could not revoke agent tokens", async () => {
      const data = await apiRequest<{ revoked: number }>("/v1/auth/agent-tokens/revoke-all", { method: "POST" });
      return `Revoked ${data.revoked} agent token${data.revoked === 1 ? "" : "s"}`;
    });

  const requestPublicSharingReview = (note = "") =>
    run("Could not request public sharing review", async () => {
      const res = await apiRequest<{ message?: string }>("/v1/me/public-sharing-review", {
        method: "POST",
        body: JSON.stringify({ note }),
      });
      return res.message ?? "Review request sent to the Easier team.";
    });

  const signOut = async () => {
    await apiRequest("/v1/auth/logout", { method: "POST" }).catch(() => {});
    hooks.onSignedOut();
  };

  const signOutEverywhere = async (agentTokens: boolean) => {
    try {
      await apiRequest("/v1/auth/logout-all", { method: "POST", body: JSON.stringify({ agent_tokens: agentTokens }) });
      hooks.onSignedOut();
    } catch (err) {
      notify.err("Could not sign out everywhere", describeError(err));
    }
  };

  return {
    user,
    publicSharing,
    googleWorkspaceDomain,
    apps,
    myApps,
    sharedApps,
    approvals,
    loaded,
    offline,
    builds,
    appById,
    refresh,
    run,
    deploy,
    deployTo,
    createFromGithub,
    expectGithubDeploy,
    clearGithubDeploy,
    githubDeployUntil,
    deployTemplate,
    setVisibility,
    grant,
    revokeGrant,
    togglePause,
    setAlwaysOn,
    deleteApp,
    renameApp,
    decide,
    createToken,
    listTokens,
    getUsage,
    startCheckout,
    openBillingPortal,
    revokeToken,
    revokeAgentTokens,
    requestPublicSharingReview,
    signOut,
    signOutEverywhere,
  };
}

export type DashboardStore = ReturnType<typeof createDashboardStore>;

export function describeApproval(apr: ApprovalSummary): string {
  if (apr.action_kind === "share_widen") {
    const target = apr.payload?.target_visibility ?? "org";
    return `widen ${apr.app_slug} to ${target === "public" ? "anyone with the link" : "your organization"}`;
  }
  const preview = apr.payload?.via_preview;
  return preview
    ? `${apr.requested_by_email} access to ${apr.app_slug} (asked from its preview ${preview.slug})`
    : `${apr.requested_by_email} access to ${apr.app_slug}`;
}

export const StoreContext = createContext<DashboardStore>();

export function useStore(): DashboardStore {
  const store = useContext(StoreContext);
  if (!store) throw new Error("useStore outside the dashboard");
  return store;
}
