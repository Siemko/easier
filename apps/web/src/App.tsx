import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { Visibility } from "@easier/schema";
import { ApiError, apiRequest, configureApi, describeError } from "./api.ts";
import { AppDetail } from "./AppDetail.tsx";
import {
  forgetLegacyToken,
  sessionEndedNotice,
  shouldForgetLegacyToken,
  takeLegacyTokens,
} from "./auth.ts";
import { ConnectorsView } from "./ConnectorsView.tsx";
import { EnvironmentsView } from "./EnvironmentsView.tsx";
import { encodeFile, type DeployFiles } from "./files.ts";
import { LandingPage } from "./LandingPage.tsx";
import { closeOnEscape } from "./modal.ts";
import {
  SAMPLE_FULLSTACK_SQLITE_SERVER,
  SAMPLE_PROTOTYPE_HTML,
  formatAppUrl,
  type ApprovalSummary,
  type AppSummary,
  type BuildState,
  type DeployResponse,
  type UserSummary,
  waitForBuild,
} from "./apps.ts";

interface TokenSummary {
  readonly prefix: string;
  readonly kind: "session" | "cli" | "agent";
  readonly created_at: string;
  readonly expires_at: string | null;
  readonly last_used_at: string | null;
}

function describeTokenDates(t: TokenSummary): string {
  const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : "never");
  return `expires ${day(t.expires_at)} · last used ${t.last_used_at ? day(t.last_used_at) : "—"}`;
}

function initials(email: string): string {
  return email.slice(0, 2).toUpperCase();
}

export function App() {
  // Never keep a token in the URL or in storage: the session is the API's HttpOnly cookie.
  const legacyTokens = takeLegacyTokens(window.location.href, window.localStorage, (url) =>
    window.history.replaceState(window.history.state, "", url),
  );

  const [user, setUser] = createSignal<UserSummary | null>(null);
  const signedIn = createMemo(() => user() !== null);
  const [loginEmail, setLoginEmail] = createSignal("alice@acme.com");
  const [magicLinkPreview, setMagicLinkPreview] = createSignal<string>("");
  const [apps, setApps] = createSignal<readonly AppSummary[]>([]);
  const [approvals, setApprovals] = createSignal<readonly ApprovalSummary[]>([]);
  const [statusMsg, setStatusMsg] = createSignal<string>("");
  const [errorMsg, setErrorMsg] = createSignal<string>("");

  const [section, setSection] = createSignal<"my-apps" | "shared" | "connectors" | "environments" | "approvals">("my-apps");
  const [search, setSearch] = createSignal("");
  const highlightedApprovalId = new URLSearchParams(window.location.search).get("approve");

  const [newSlug, setNewSlug] = createSignal("team-kpi-pulse");
  const [githubUrl, setGithubUrl] = createSignal("");
  const [isDragging, setIsDragging] = createSignal(false);

  const [selectedApp, setSelectedApp] = createSignal<AppSummary | null>(null);
  const [sharingApp, setSharingApp] = createSignal<AppSummary | null>(null);
  const [inviteEmail, setInviteEmail] = createSignal("");
  const [inviteRole, setInviteRole] = createSignal<"user" | "editor">("user");

  const [agentToken, setAgentToken] = createSignal<{
    kind: "cli" | "agent";
    token: string;
    expires_at: string | null;
  } | null>(null);
  const [agentDays, setAgentDays] = createSignal(90);
  const [tokenList, setTokenList] = createSignal<readonly TokenSummary[] | null>(null);
  closeOnEscape(sharingApp, () => setSharingApp(null));
  closeOnEscape(agentToken, () => setAgentToken(null));
  closeOnEscape(tokenList, () => setTokenList(null));

  const signedOut = () => {
    setUser(null);
    setApps([]);
    setApprovals([]);
    setSelectedApp(null);
    setTokenList(null);
  };
  configureApi({
    onUnauthorized: (err) => {
      // The session ended under a signed-in user (expired, or revoked elsewhere): say so on the sign-in page.
      if (!user()) return;
      signedOut();
      setStatusMsg("");
      setErrorMsg(sessionEndedNotice(err.code));
    },
  });

  const fail = (err: unknown, prefix?: string) => {
    setStatusMsg("");
    setErrorMsg(prefix ? `${prefix}: ${describeError(err)}` : describeError(err));
  };

  const succeed = (msg: string) => {
    setErrorMsg("");
    setStatusMsg(msg);
  };

  let refreshFailed = false;
  const refreshAll = async () => {
    if (!signedIn()) return;
    try {
      const [meData, appsData, aprData] = await Promise.all([
        apiRequest<{ user: UserSummary }>("/v1/me"),
        apiRequest<{ apps: AppSummary[] }>("/v1/apps"),
        apiRequest<{ approvals: ApprovalSummary[] }>("/v1/approvals"),
      ]);
      setUser(meData.user);
      setApps(appsData.apps);
      setApprovals(aprData.approvals);

      const activeModal = sharingApp();
      if (activeModal) {
        setSharingApp(appsData.apps.find((a) => a.id === activeModal.id) ?? null);
      }
      const activeDetail = selectedApp();
      if (activeDetail) {
        setSelectedApp(appsData.apps.find((a) => a.id === activeDetail.id) ?? null);
      }
      if (refreshFailed) {
        refreshFailed = false;
        setErrorMsg("");
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      refreshFailed = true;
      setErrorMsg(describeError(err));
    }
  };

  // Restores the session from the cookie, after trading any legacy token for a cookie session (which revokes it).
  void (async () => {
    for (const legacy of legacyTokens) {
      const status = await apiRequest("/v1/auth/session", {
        method: "POST",
        headers: { Authorization: `Bearer ${legacy.token}` },
      })
        .then(() => 200)
        .catch((err: unknown) => (err instanceof ApiError ? err.status : null));
      // The stored copy goes once the exchange settled; kept (and retried next time) on network errors and 5xx.
      if (legacy.source === "storage" && shouldForgetLegacyToken(status)) forgetLegacyToken(window.localStorage);
    }
    try {
      setUser((await apiRequest<{ user: UserSummary }>("/v1/me")).user);
    } catch {
      // Not signed in (401) or the Control Plane is unreachable: show the landing page.
    }
  })();

  createEffect(() => {
    if (!signedIn()) return;
    void refreshAll();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") {
        void refreshAll();
      }
    }, 5000);
    const onFocus = () => void refreshAll();
    window.addEventListener("focus", onFocus);
    onCleanup(() => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    });
  });

  const myApps = createMemo(() => apps().filter((a) => a.owner_email === user()?.email));
  const sharedApps = createMemo(() => apps().filter((a) => a.owner_email !== user()?.email));

  const visibleApps = createMemo(() => {
    const base = section() === "shared" ? sharedApps() : myApps();
    const q = search().trim().toLowerCase();
    if (!q) return base;
    return base.filter((a) => a.slug.toLowerCase().includes(q) || a.hostname.toLowerCase().includes(q));
  });

  const requestMagicLink = async (email: string) => {
    setErrorMsg("");
    setMagicLinkPreview("");
    try {
      const data = await apiRequest<{ message?: string; dev_preview_url?: string }>("/v1/auth/magic-link/request", {
        method: "POST",
        body: JSON.stringify({ email }),
      });
      setStatusMsg(data.message ?? `Magic link sent to ${email}`);
      if (data.dev_preview_url) {
        setMagicLinkPreview(data.dev_preview_url);
      }
    } catch (err) {
      fail(err);
    }
  };

  const signIn = async (email: string) => {
    try {
      // Dev-only: the response sets the session cookie (its token field is for the CLI and agents).
      const data = await apiRequest<{ user: UserSummary }>("/v1/auth/login", {
        method: "POST",
        body: JSON.stringify({ email }),
      });
      setUser(data.user);
      setSelectedApp(null);
      succeed(`Signed in as ${data.user.email}`);
    } catch (err) {
      fail(err, "Sign-in failed");
    }
  };

  const createApp = (slug: string) =>
    apiRequest<{ app: AppSummary }>("/v1/apps", { method: "POST", body: JSON.stringify({ name: slug }) });

  /**
   * Server apps answer 202 while their release is built; the previous release stays live until then, so "Live" is
   * only reported once the status shows the build succeeded.
   */
  const reportDeploy = async (app: AppSummary, res: DeployResponse, liveMsg: string) => {
    if (!res.build || res.build.status === "succeeded") {
      succeed(liveMsg);
      return;
    }
    const seq = res.release.seq_num;
    succeed(`Building release #${seq}… the previous release stays live until it is deployed.`);
    const outcome = await waitForBuild(
      res.release.id,
      async () => (await apiRequest<{ build?: BuildState | null }>(`/v1/apps/${app.id}/status`)).build,
      (status) => succeed(status === "deploying" ? `Deploying release #${seq}…` : `Building release #${seq}…`),
    );
    if (outcome.ok) {
      succeed(liveMsg);
      await refreshAll();
    } else {
      fail(new Error(outcome.message), `Release #${seq} is not live`);
    }
  };

  const deployFiles = async (slug: string, files: DeployFiles) => {
    succeed(`Deploying ${slug}...`);
    try {
      const { app } = await createApp(slug);
      const res = await apiRequest<DeployResponse>(`/v1/apps/${app.id}/deploy`, {
        method: "POST",
        body: JSON.stringify({ files }),
      });
      setSection("my-apps");
      await refreshAll();
      await reportDeploy(app, res, `Live (Private): ${formatAppUrl(app)}`);
    } catch (err) {
      fail(err, "Deploy failed");
    }
  };

  const handleFileList = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;

    // 1. Single .zip archive -> POST directly to /deploy-zip
    if (fileList.length === 1 && fileList[0]!.name.toLowerCase().endsWith(".zip")) {
      const zipFile = fileList[0]!;
      const slug = newSlug() || zipFile.name.replace(/\.zip$/i, "");
      succeed(`Uploading ${zipFile.name}...`);
      try {
        const { app } = await createApp(slug);
        const res = await apiRequest<DeployResponse>(`/v1/apps/${app.id}/deploy-zip`, {
          method: "POST",
          headers: { "Content-Type": "application/zip" },
          body: await zipFile.arrayBuffer(),
        });
        setSection("my-apps");
        await refreshAll();
        await reportDeploy(app, res, `Live (Private): ${formatAppUrl(app)}`);
      } catch (err) {
        fail(err, "Zip deploy failed");
      }
      return;
    }

    // 2. Folder upload (webkitdirectory) or multi-file drop
    const files: DeployFiles = {};
    const skipSegs = new Set([".git", "node_modules", ".turbo", ".easier-dev", ".venv"]);
    for (const file of Array.from(fileList)) {
      const relRaw = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      const parts = relRaw.split("/").filter(Boolean);
      if (parts.some((p) => skipSegs.has(p))) continue;
      if (file.name === ".env" || file.name.startsWith(".env.local") || file.name.endsWith(".local")) continue;
      const relPath = parts.length > 1 ? parts.slice(1).join("/") : file.name;
      const key = fileList.length === 1 && file.name.endsWith(".html") ? "index.html" : relPath;
      files[key] = await encodeFile(file);
    }
    await deployFiles(newSlug() || "my-prototype", files);
  };

  const deployGithubRepo = async () => {
    const repoUrl = githubUrl().trim();
    if (!repoUrl) return;
    const inferredSlug = repoUrl.replace(/\/$/, "").split("/").pop()?.replace(/\.git$/, "") || "github-app";
    const slug = newSlug() === "team-kpi-pulse" ? inferredSlug : newSlug();
    succeed(`Cloning & deploying ${repoUrl}...`);
    try {
      const { app } = await createApp(slug);
      const res = await apiRequest<DeployResponse>(`/v1/apps/${app.id}/deploy-github`, {
        method: "POST",
        body: JSON.stringify({ repo_url: repoUrl }),
      });
      setGithubUrl("");
      await refreshAll();
      await reportDeploy(app, res, `Live from GitHub (Private): ${formatAppUrl(app)}`);
    } catch (err) {
      fail(err, "GitHub deploy failed");
    }
  };

  const updateShares = (app: AppSummary, body: Record<string, unknown>) =>
    apiRequest<{ status?: string }>(`/v1/apps/${app.id}/shares`, { method: "PUT", body: JSON.stringify(body) });

  const updateVisibility = async (app: AppSummary, visibility: Visibility) => {
    try {
      const res = await updateShares(app, { visibility });
      succeed(
        res.status === "approval_required"
          ? `Approval requested to change ${app.slug} access to ${visibility}`
          : `Updated ${app.slug} access to ${visibility}`,
      );
    } catch (err) {
      fail(err, `Could not change ${app.slug} access`);
    }
    await refreshAll();
  };

  const addGrant = async (app: AppSummary) => {
    const email = inviteEmail().trim();
    if (!email) return;
    try {
      const res = await updateShares(app, { grant: { email, role: inviteRole() } });
      setInviteEmail("");
      succeed(
        res.status === "approval_required"
          ? `Approval requested to share ${app.slug} with ${email}`
          : `Shared ${app.slug} with ${email} (${inviteRole()})`,
      );
      await refreshAll();
    } catch (err) {
      fail(err, `Could not share ${app.slug}`);
    }
  };

  const removeGrant = async (app: AppSummary, email: string) => {
    try {
      await updateShares(app, { remove_email: email });
      succeed(`Revoked ${email} from ${app.slug} (IAP synced)`);
      await refreshAll();
    } catch (err) {
      fail(err, `Could not revoke ${email}`);
    }
  };

  const toggleQuarantine = async (app: AppSummary) => {
    const action = app.state === "quarantined" ? "resume" : "quarantine";
    try {
      await apiRequest(`/v1/apps/${app.id}/${action}`, { method: "POST" });
      succeed(`${app.slug} is now ${action === "quarantine" ? "quarantined" : "active"}`);
      await refreshAll();
    } catch (err) {
      fail(err, `Could not ${action} ${app.slug}`);
    }
  };

  const deleteApp = async (app: AppSummary) => {
    try {
      await apiRequest(`/v1/apps/${app.id}`, { method: "DELETE" });
      if (selectedApp()?.id === app.id) setSelectedApp(null);
      succeed(`Deleted ${app.slug} (removed from Go IAP)`);
      await refreshAll();
    } catch (err) {
      fail(err, `Could not delete ${app.slug}`);
    }
  };

  const decideApproval = async (apr: ApprovalSummary, decision: "approved" | "denied", role: "user" | "editor" = "user") => {
    try {
      await apiRequest(`/v1/approvals/${apr.id}/decide`, {
        method: "POST",
        body: JSON.stringify({ decision, role }),
      });
      succeed(`${decision === "approved" ? "Approved" : "Denied"} ${apr.action_kind} for ${apr.app_slug}`);
      await refreshAll();
    } catch (err) {
      fail(err, "Approval failed");
    }
  };

  const createToken = async (kind: "cli" | "agent") => {
    try {
      const data = await apiRequest<{ token: string; expires_at: string | null }>(
        kind === "cli" ? "/v1/auth/cli-tokens" : "/v1/auth/agent-tokens",
        { method: "POST", body: kind === "agent" ? JSON.stringify({ expires_in_days: agentDays() }) : undefined },
      );
      setAgentToken({ kind, token: data.token, expires_at: data.expires_at });
    } catch (err) {
      fail(err, "Could not create token");
    }
  };

  const signOut = async () => {
    await apiRequest("/v1/auth/logout", { method: "POST" }).catch(() => {});
    signedOut();
  };

  const signOutEverywhere = async (agentTokens: boolean) => {
    const question = agentTokens
      ? "Revoke everything: sign out of every browser and app, and revoke every CLI token AND every agent token " +
        "(MCP, CI agents stop working until they get a new one)?"
      : "Sign out of every browser and app, and revoke every CLI token? Agent tokens keep working.";
    if (!window.confirm(question)) return;
    try {
      await apiRequest("/v1/auth/logout-all", { method: "POST", body: JSON.stringify({ agent_tokens: agentTokens }) });
      signedOut();
      succeed(agentTokens ? "Everything revoked, agent tokens included." : "Signed out everywhere (agent tokens kept).");
    } catch (err) {
      fail(err, "Could not sign out everywhere");
    }
  };

  const showTokens = async () => {
    try {
      setTokenList((await apiRequest<{ tokens: TokenSummary[] }>("/v1/auth/tokens")).tokens);
    } catch (err) {
      fail(err, "Could not list tokens");
    }
  };

  const revokeToken = async (prefix: string) => {
    try {
      await apiRequest(`/v1/auth/tokens/${encodeURIComponent(prefix)}`, { method: "DELETE" });
      succeed(`Revoked ${prefix}…`);
      if (user()) await showTokens();
    } catch (err) {
      fail(err, "Could not revoke the token");
    }
  };

  const revokeAgentTokens = async () => {
    if (!window.confirm("Revoke every agent token? Agents using them (MCP, CI) will need a new one.")) return;
    try {
      const data = await apiRequest<{ revoked: number }>("/v1/auth/agent-tokens/revoke-all", { method: "POST" });
      succeed(`Revoked ${data.revoked} agent token${data.revoked === 1 ? "" : "s"}.`);
    } catch (err) {
      fail(err, "Could not revoke agent tokens");
    }
  };

  const copyText = (text: string, label: string) => {
    void navigator.clipboard?.writeText(text);
    succeed(`Copied ${label}`);
  };

  return (
    <Show
      when={user()}
      fallback={
        <LandingPage
          loginEmail={loginEmail()}
          onEmailInput={setLoginEmail}
          onRequestMagicLink={requestMagicLink}
          statusMsg={statusMsg()}
          errorMsg={errorMsg()}
          magicLinkPreview={magicLinkPreview()}
        />
      }
    >
      {(u) => (
        <div class="layout">
          <aside class="sidebar">
            <div>
              <div class="brand">
                <div class="brand-mark">E</div>
                <div>
                  <div class="brand-title">Easier</div>
                  <div class="brand-sub">Small Software Cloud</div>
                </div>
              </div>

              <nav class="nav">
                <button class={`nav-item ${section() === "my-apps" ? "active" : ""}`} onClick={() => setSection("my-apps")}>
                  <span>My Apps</span>
                  <span class="nav-badge">{myApps().length}</span>
                </button>
                <button class={`nav-item ${section() === "shared" ? "active" : ""}`} onClick={() => setSection("shared")}>
                  <span>Shared with Me</span>
                  <span class="nav-badge">{sharedApps().length}</span>
                </button>
                <button class={`nav-item ${section() === "connectors" ? "active" : ""}`} onClick={() => setSection("connectors")}>
                  <span>Connectors</span>
                </button>
                <button class={`nav-item ${section() === "environments" ? "active" : ""}`} onClick={() => setSection("environments")}>
                  <span>AWS / BYOC</span>
                </button>
                <button class={`nav-item ${section() === "approvals" ? "active" : ""}`} onClick={() => setSection("approvals")}>
                  <span>Approvals</span>
                  <Show when={approvals().length > 0}>
                    <span class="nav-badge alert">{approvals().length}</span>
                  </Show>
                </button>
              </nav>
            </div>

            <div class="user-box">
              <div class="user-row">
                <div class="avatar">{initials(u().email)}</div>
                <div style={{ overflow: "hidden" }}>
                  <div style={{ "font-size": "0.86rem", "font-weight": 600, "white-space": "nowrap", overflow: "hidden", "text-overflow": "ellipsis" }}>
                    {u().email}
                  </div>
                  <div style={{ "font-size": "0.74rem", color: "var(--text-dim)" }}>@{u().org_domain}</div>
                </div>
              </div>
              <Show when={import.meta.env.DEV}>
                <button
                  class="btn btn-ghost"
                  style={{ width: "100%", "font-size": "0.78rem" }}
                  onClick={() => void signIn(u().email === "alice@acme.com" ? "bob@acme.com" : "alice@acme.com")}
                >
                  Switch to {u().email === "alice@acme.com" ? "bob@acme.com" : "alice@acme.com"}
                </button>
              </Show>
              <div style={{ display: "flex", gap: "0.4rem" }}>
                <button class="btn btn-ghost" style={{ flex: 1, "font-size": "0.78rem" }} onClick={() => void createToken("cli")}>
                  CLI token
                </button>
                <button class="btn btn-ghost" style={{ flex: 1, "font-size": "0.78rem" }} onClick={() => void createToken("agent")}>
                  Agent token
                </button>
                <select
                  class="select"
                  style={{ "font-size": "0.74rem" }}
                  title="Agent token lifetime"
                  value={agentDays()}
                  onChange={(e) => setAgentDays(Number(e.currentTarget.value))}
                >
                  <option value="7">7d</option>
                  <option value="30">30d</option>
                  <option value="90">90d</option>
                  <option value="365">1y</option>
                </select>
              </div>
              <div style={{ display: "flex", gap: "0.4rem" }}>
                <button class="btn btn-ghost" style={{ flex: 1, "font-size": "0.78rem" }} onClick={() => void showTokens()}>
                  Tokens
                </button>
                <button class="btn btn-ghost" style={{ flex: 1, "font-size": "0.78rem" }} onClick={() => void signOut()}>
                  Sign out
                </button>
              </div>
              <button
                class="btn btn-ghost"
                style={{ width: "100%", "font-size": "0.78rem" }}
                title="Every browser and app session and every CLI token; agent tokens keep working"
                onClick={() => void signOutEverywhere(false)}
              >
                Sign out everywhere (keeps agent tokens)
              </button>
              <button
                class="btn btn-danger"
                style={{ width: "100%", "font-size": "0.78rem" }}
                title="Every browser and app session, CLI token and agent token"
                onClick={() => void signOutEverywhere(true)}
              >
                Revoke everything (incl. agent tokens)
              </button>
              <button class="btn btn-ghost" style={{ width: "100%", "font-size": "0.78rem" }} onClick={() => void revokeAgentTokens()}>
                Revoke agent tokens only
              </button>
            </div>
          </aside>

          <main class="main">
            <div class="topbar">
              <h1 class="page-title">
                {section() === "my-apps"
                  ? "My Apps"
                  : section() === "shared"
                    ? "Shared with Me"
                    : section() === "connectors"
                      ? "Managed Connectors"
                      : section() === "environments"
                        ? "AWS Environments (BYOC)"
                        : "Pending Approvals"}
              </h1>
              <div style={{ display: "flex", gap: "0.5rem", "align-items": "center" }}>
                <Show when={section() === "my-apps" || section() === "shared"}>
                  <input
                    class="input"
                    value={search()}
                    onInput={(e) => setSearch(e.currentTarget.value)}
                    placeholder="Filter apps..."
                    style={{ width: "210px" }}
                  />
                </Show>
                <button class="btn btn-ghost" onClick={() => void refreshAll()}>
                  Refresh
                </button>
              </div>
            </div>

            <Show when={errorMsg()}>
              <div class="banner banner-err">{errorMsg()}</div>
            </Show>
            <Show when={statusMsg()}>
              <div class="banner banner-ok">{statusMsg()}</div>
            </Show>

            {/* Pending Approvals Banner (visible on My Apps & Approvals tab) */}
            <Show when={approvals().length > 0 && (section() === "my-apps" || section() === "approvals")}>
              <section class="banner-approval">
                <h3 style={{ margin: "0 0 0.75rem", "font-size": "0.96rem" }}>Pending Approvals ({approvals().length})</h3>
                <For each={approvals()}>
                  {(apr) => (
                    <div
                      style={{
                        display: "flex",
                        "justify-content": "space-between",
                        "align-items": "center",
                        gap: "1rem",
                        "margin-bottom": "0.5rem",
                        padding: highlightedApprovalId === apr.id ? "0.6rem 0.75rem" : "0.25rem 0",
                        background: highlightedApprovalId === apr.id ? "rgba(99, 102, 241, 0.2)" : "transparent",
                        "border-radius": "8px",
                      }}
                    >
                      <span style={{ "font-size": "0.88rem" }}>
                        <Show
                          when={apr.action_kind === "share_widen"}
                          fallback={
                            <>
                              <strong>{apr.requested_by_email}</strong> requested access to <code>{apr.app_slug}</code>
                            </>
                          }
                        >
                          <>
                            <strong>Agent</strong> (for {apr.requested_by_email}) wants to widen{" "}
                            <code>{apr.app_slug}</code> visibility to <strong>{apr.payload?.target_visibility ?? "org"}</strong>
                          </>
                        </Show>
                      </span>
                      <div style={{ display: "flex", gap: "0.5rem" }}>
                        <button class="btn btn-green" onClick={() => void decideApproval(apr, "approved", "user")}>
                          {apr.action_kind === "share_widen" ? "Approve Share" : "Approve"}
                        </button>
                        <button class="btn btn-ghost" onClick={() => void decideApproval(apr, "denied")}>
                          Deny
                        </button>
                      </div>
                    </div>
                  )}
                </For>
              </section>
            </Show>

            <Show when={section() === "approvals" && approvals().length === 0}>
              <div class="card" style={{ color: "var(--text-muted)", "font-size": "0.9rem" }}>
                No pending approvals. Agent share escalations and teammate access requests will appear here.
              </div>
            </Show>

            <Show when={section() === "connectors"}>
              <ConnectorsView onNotify={succeed} />
            </Show>

            <Show when={section() === "environments"}>
              <EnvironmentsView onNotify={succeed} />
            </Show>

            <Show when={section() === "my-apps" || section() === "shared"}>
              <Show when={section() === "my-apps"}>
                <section
                  class={`dropzone ${isDragging() ? "dragging" : ""}`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDragging(true);
                  }}
                  onDragLeave={() => setIsDragging(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setIsDragging(false);
                    void handleFileList(e.dataTransfer?.files ?? null);
                  }}
                >
                  <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", gap: "1rem", "flex-wrap": "wrap" }}>
                    <div>
                      <h2 style={{ margin: "0 0 0.25rem", "font-size": "1.05rem" }}>+ New Small Software</h2>
                      <p style={{ margin: 0, color: "var(--text-muted)", "font-size": "0.85rem" }}>
                        Drop a <code>.zip</code> or <code>.html</code>, upload a full folder, or deploy a GitHub repo (Private by default).
                      </p>
                    </div>
                    <div style={{ display: "flex", gap: "0.5rem", "align-items": "center", "flex-wrap": "wrap" }}>
                      <input
                        class="input"
                        value={newSlug()}
                        onInput={(e) => setNewSlug(e.currentTarget.value)}
                        placeholder="app-slug"
                        style={{ width: "155px" }}
                      />
                      <label class="btn btn-ghost">
                        Upload Zip / Files
                        <input type="file" accept=".zip,.html,.htm,.css,.js,.ts,.toml" multiple style={{ display: "none" }} onChange={(e) => void handleFileList(e.currentTarget.files)} />
                      </label>
                      <label class="btn btn-ghost">
                        Upload Folder
                        <input type="file" {...({ webkitdirectory: "", directory: "" } as Record<string, string>)} style={{ display: "none" }} onChange={(e) => void handleFileList(e.currentTarget.files)} />
                      </label>
                      <button
                        class="btn btn-primary"
                        onClick={() => void deployFiles(newSlug() || "team-kpi-pulse", { "index.html": SAMPLE_PROTOTYPE_HTML })}
                      >
                        Static Starter
                      </button>
                      <button
                        class="btn btn-green"
                        onClick={() =>
                          void deployFiles(newSlug() === "team-kpi-pulse" ? "standup-notes" : newSlug(), {
                            "server.ts": SAMPLE_FULLSTACK_SQLITE_SERVER,
                          })
                        }
                      >
                        SQLite Starter
                      </button>
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: "0.5rem", "margin-top": "0.85rem", "padding-top": "0.85rem", "border-top": "1px solid var(--border)" }}>
                    <input
                      class="input"
                      style={{ flex: 1 }}
                      value={githubUrl()}
                      onInput={(e) => setGithubUrl(e.currentTarget.value)}
                      placeholder="https://github.com/owner/repo (public repo quick deploy)"
                    />
                    <button class="btn btn-ghost" onClick={() => void deployGithubRepo()}>
                      Deploy GitHub Repo
                    </button>
                  </div>
                </section>
              </Show>

              <Show when={selectedApp()}>
                {(app) => (
                  <AppDetail
                    app={app()}
                    onClose={() => setSelectedApp(null)}
                    onShare={() => setSharingApp(app())}
                    onMutated={async (msg) => {
                      succeed(msg);
                      await refreshAll();
                    }}
                  />
                )}
              </Show>

              <div class="app-grid">
                <For
                  each={visibleApps()}
                  fallback={
                    <div class="card" style={{ color: "var(--text-muted)", "font-size": "0.9rem" }}>
                      {section() === "shared"
                        ? "No apps shared with you yet."
                        : "No apps yet. Deploy a 1-click sample above or run `easier deploy`."}
                    </div>
                  }
                >
                  {(app) => (
                    <div class="app-card">
                      <div>
                        <div style={{ display: "flex", "align-items": "center", gap: "0.5rem", "flex-wrap": "wrap" }}>
                          <strong style={{ "font-size": "1.02rem" }}>{app.slug}</strong>
                          <span class={`pill ${app.state === "quarantined" ? "pill-red" : "pill-green"}`}>
                            ● {app.state}
                          </span>
                          <span class="pill pill-blue">{app.runtime_tier ?? "static"}</span>
                          <Show when={app.db_engine === "sqlite"}>
                            <span class="pill pill-green">sqlite</span>
                          </Show>
                          <span class="pill">{app.visibility}</span>
                        </div>
                        <div style={{ "margin-top": "0.35rem", "font-size": "0.86rem" }}>
                          <a href={formatAppUrl(app)} target="_blank" rel="noreferrer">
                            {formatAppUrl(app)} ↗
                          </a>
                          <span style={{ color: "var(--text-dim)", "margin-left": "0.75rem" }}>
                            {app.owner_email} · {app.role}
                          </span>
                        </div>
                      </div>

                      <div style={{ display: "flex", gap: "0.45rem", "flex-wrap": "wrap" }}>
                        <Show when={app.role === "owner" || app.role === "editor"}>
                          <button class="btn btn-ghost" onClick={() => setSelectedApp(app)}>
                            Manage
                          </button>
                          <button class="btn btn-primary" onClick={() => setSharingApp(app)}>
                            Share
                          </button>
                          <button class="btn btn-ghost" onClick={() => void toggleQuarantine(app)}>
                            {app.state === "quarantined" ? "Resume" : "Pause"}
                          </button>
                        </Show>
                        <Show when={app.role === "owner"}>
                          <button class="btn btn-danger" onClick={() => void deleteApp(app)}>
                            Delete
                          </button>
                        </Show>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </main>

          {/* Google-Doc Share Modal */}
          <Show when={sharingApp()}>
            {(app) => (
              <div class="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setSharingApp(null); }}>
                <div class="modal">
                  <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", "margin-bottom": "1rem" }}>
                    <h2 style={{ margin: 0, "font-size": "1.18rem" }}>Share "{app().slug}"</h2>
                    <button class="btn btn-ghost" style={{ padding: "0.25rem 0.55rem" }} onClick={() => setSharingApp(null)}>
                      ✕
                    </button>
                  </div>

                  <div style={{ display: "flex", gap: "0.5rem", "margin-bottom": "1rem" }}>
                    <input
                      class="input"
                      style={{ flex: 1 }}
                      value={inviteEmail()}
                      onInput={(e) => setInviteEmail(e.currentTarget.value)}
                      placeholder="Add people by email (e.g. bob@acme.com)"
                    />
                    <select
                      class="select"
                      value={inviteRole()}
                      onChange={(e) => setInviteRole(e.currentTarget.value as "user" | "editor")}
                    >
                      <option value="user">User</option>
                      <option value="editor">Editor</option>
                    </select>
                    <button class="btn btn-primary" onClick={() => void addGrant(app())}>
                      Add
                    </button>
                  </div>

                  <h3 style={{ "font-size": "0.82rem", color: "var(--text-muted)", margin: "0 0 0.5rem", "text-transform": "uppercase", "letter-spacing": "0.04em" }}>
                    People with access
                  </h3>
                  <div style={{ display: "grid", gap: "0.45rem", "margin-bottom": "1.25rem" }}>
                    <For each={app().grants}>
                      {(g) => (
                        <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", padding: "0.45rem 0.65rem", background: "var(--surface-2)", "border-radius": "8px", "font-size": "0.88rem" }}>
                          <div style={{ display: "flex", "align-items": "center", gap: "0.55rem" }}>
                            <div class="avatar" style={{ width: "26px", height: "26px", "font-size": "0.7rem" }}>
                              {initials(g.principal_id)}
                            </div>
                            <span>{g.principal_id}</span>
                          </div>
                          <div style={{ display: "flex", gap: "0.5rem", "align-items": "center" }}>
                            <span class="pill">{g.role}</span>
                            <Show when={g.role !== "owner"}>
                              <button class="btn btn-danger" style={{ padding: "0.2rem 0.5rem", "font-size": "0.76rem" }} onClick={() => void removeGrant(app(), g.principal_id)}>
                                Remove
                              </button>
                            </Show>
                          </div>
                        </div>
                      )}
                    </For>
                  </div>

                  <h3 style={{ "font-size": "0.82rem", color: "var(--text-muted)", margin: "0 0 0.5rem", "text-transform": "uppercase", "letter-spacing": "0.04em" }}>
                    General access
                  </h3>
                  <select
                    class="select"
                    style={{ width: "100%", "margin-bottom": "1.25rem" }}
                    value={app().visibility}
                    onChange={(e) => void updateVisibility(app(), e.currentTarget.value as Visibility)}
                  >
                    <option value="restricted">Restricted — Only people with access can open</option>
                    <option value="org">Anyone at {app().org_domain} — Signed-in colleagues can use</option>
                    <option value="public">Anyone with the link — Public (no sign-in required)</option>
                  </select>

                  <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center" }}>
                    <button
                      class="btn btn-ghost"
                      onClick={() => copyText(formatAppUrl(app()), formatAppUrl(app()))}
                    >
                      Copy link
                    </button>
                    <button class="btn btn-primary" onClick={() => setSharingApp(null)}>
                      Done
                    </button>
                  </div>
                </div>
              </div>
            )}
          </Show>

          <Show when={tokenList()}>
            {(list) => (
              <div class="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setTokenList(null); }}>
                <div class="modal">
                  <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", "margin-bottom": "0.75rem" }}>
                    <h2 style={{ margin: 0, "font-size": "1.18rem" }}>Your sessions and tokens</h2>
                    <button class="btn btn-ghost" style={{ padding: "0.25rem 0.55rem" }} onClick={() => setTokenList(null)}>
                      ✕
                    </button>
                  </div>
                  <div style={{ display: "grid", gap: "0.45rem", "margin-bottom": "1rem" }}>
                    <For each={list()} fallback={<div style={{ color: "var(--text-muted)" }}>No active tokens.</div>}>
                      {(t) => (
                        <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", gap: "0.5rem", padding: "0.45rem 0.65rem", background: "var(--surface-2)", "border-radius": "8px", "font-size": "0.84rem" }}>
                          <div>
                            <code>{t.prefix}…</code> <span class="pill">{t.kind}</span>
                            <div style={{ color: "var(--text-dim)", "font-size": "0.76rem" }}>{describeTokenDates(t)}</div>
                          </div>
                          <button class="btn btn-danger" style={{ padding: "0.2rem 0.5rem", "font-size": "0.76rem" }} onClick={() => void revokeToken(t.prefix)}>
                            Revoke
                          </button>
                        </div>
                      )}
                    </For>
                  </div>
                </div>
              </div>
            )}
          </Show>

          <Show when={agentToken()}>
            {(tok) => (
              <div class="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setAgentToken(null); }}>
                <div class="modal">
                  <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", "margin-bottom": "0.75rem" }}>
                    <h2 style={{ margin: 0, "font-size": "1.18rem" }}>{tok().kind === "cli" ? "CLI token" : "Agent token"}</h2>
                    <button class="btn btn-ghost" style={{ padding: "0.25rem 0.55rem" }} onClick={() => setAgentToken(null)}>
                      ✕
                    </button>
                  </div>
                  <p style={{ margin: "0 0 0.85rem", color: "var(--text-muted)", "font-size": "0.85rem" }}>
                    {tok().kind === "cli" ? (
                      <>
                        Shown only once. Acts as you in the <code>easier</code> CLI — keep it private. Expires after 90 days
                        without use.
                      </>
                    ) : (
                      <>
                        Shown only once. Use as <code>EASIER_AGENT_TOKEN</code> for <code>easier-sh-mcp</code>. Agents can deploy, but sharing
                        changes need your approval and they can't set secrets or delete apps.
                        {tok().expires_at ? ` Expires ${new Date(tok().expires_at!).toLocaleDateString()}.` : ""}
                      </>
                    )}
                  </p>
                  <div style={{ display: "grid", gap: "0.5rem", "margin-bottom": "1.25rem" }}>
                    <For
                      each={[
                        tok().token,
                        tok().kind === "cli" ? `easier login --token ${tok().token}` : `EASIER_AGENT_TOKEN=${tok().token}`,
                      ]}
                    >
                      {(text, i) => (
                        <div style={{ display: "flex", gap: "0.5rem" }}>
                          <input class="input" style={{ flex: 1, "font-family": "ui-monospace, monospace", "font-size": "0.8rem" }} value={text} readOnly onFocus={(e) => e.currentTarget.select()} />
                          <button class="btn btn-ghost" onClick={() => copyText(text, i() === 0 ? "token" : tok().kind === "cli" ? "login command" : "env line")}>
                            Copy
                          </button>
                        </div>
                      )}
                    </For>
                  </div>
                  <div style={{ display: "flex", "justify-content": "flex-end" }}>
                    <button class="btn btn-primary" onClick={() => setAgentToken(null)}>
                      Done
                    </button>
                  </div>
                </div>
              </div>
            )}
          </Show>
        </div>
      )}
    </Show>
  );
}
