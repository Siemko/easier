import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { Visibility } from "@easier/schema";
import { AppDetail } from "./AppDetail.tsx";
import { ConnectorsView } from "./ConnectorsView.tsx";
import {
  CONTROL_PLANE_URL,
  SAMPLE_FULLSTACK_SQLITE_SERVER,
  SAMPLE_PROTOTYPE_HTML,
  formatAppUrl,
  type ApprovalSummary,
  type AppSummary,
  type UserSummary,
} from "./apps.ts";

function initials(email: string): string {
  return email.slice(0, 2).toUpperCase();
}

export function App() {
  const urlParams = new URLSearchParams(window.location.search);
  const callbackToken = urlParams.get("token");
  if (callbackToken) {
    localStorage.setItem("easier_dev_token", callbackToken);
    urlParams.delete("token");
    const clean = urlParams.toString();
    window.history.replaceState({}, "", `${window.location.pathname}${clean ? `?${clean}` : ""}`);
  }

  const [token, setToken] = createSignal<string>(localStorage.getItem("easier_dev_token") ?? "");
  const [user, setUser] = createSignal<UserSummary | null>(null);
  const [loginEmail, setLoginEmail] = createSignal("alice@acme.com");
  const [magicLinkPreview, setMagicLinkPreview] = createSignal<string>("");
  const [apps, setApps] = createSignal<readonly AppSummary[]>([]);
  const [approvals, setApprovals] = createSignal<readonly ApprovalSummary[]>([]);
  const [statusMsg, setStatusMsg] = createSignal<string>("");
  const [errorMsg, setErrorMsg] = createSignal<string>("");

  const [section, setSection] = createSignal<"my-apps" | "shared" | "connectors" | "approvals">("my-apps");
  const [search, setSearch] = createSignal("");
  const highlightedApprovalId = new URLSearchParams(window.location.search).get("approve");

  const [newSlug, setNewSlug] = createSignal("team-kpi-pulse");
  const [githubUrl, setGithubUrl] = createSignal("");
  const [isDragging, setIsDragging] = createSignal(false);

  const [selectedApp, setSelectedApp] = createSignal<AppSummary | null>(null);
  const [sharingApp, setSharingApp] = createSignal<AppSummary | null>(null);
  const [inviteEmail, setInviteEmail] = createSignal("");
  const [inviteRole, setInviteRole] = createSignal<"user" | "editor">("user");

  const api = async (path: string, init?: RequestInit) => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(token() ? { Authorization: `Bearer ${token()}` } : {}),
    };
    return fetch(`${CONTROL_PLANE_URL}${path}`, {
      ...init,
      headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
    });
  };

  const refreshAll = async () => {
    if (!token()) return;
    setErrorMsg("");
    try {
      const [meRes, appsRes, aprRes] = await Promise.all([
        api("/v1/me"),
        api("/v1/apps"),
        api("/v1/approvals"),
      ]);
      if (meRes.status === 401) {
        setToken("");
        localStorage.removeItem("easier_dev_token");
        setUser(null);
        return;
      }
      const meData = (await meRes.json()) as { user: UserSummary };
      const appsData = (await appsRes.json()) as { apps: AppSummary[] };
      const aprData = (await aprRes.json()) as { approvals: ApprovalSummary[] };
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
    } catch {
      setErrorMsg(`Cannot reach Control Plane at ${CONTROL_PLANE_URL}. Run \`bun run dev\`.`);
    }
  };

  createEffect(() => {
    if (token()) {
      void refreshAll();
    }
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
      const res = await fetch(`${CONTROL_PLANE_URL}/v1/auth/magic-link/request`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const data = (await res.json()) as { message?: string; error?: string; dev_preview_url?: string };
      if (!res.ok) {
        setErrorMsg(data.message ?? data.error ?? "Failed to send magic link.");
        return;
      }
      setStatusMsg(data.message ?? `Magic link sent to ${email}`);
      if (data.dev_preview_url) {
        setMagicLinkPreview(data.dev_preview_url);
      }
    } catch {
      setErrorMsg(`Control Plane not reachable at ${CONTROL_PLANE_URL}`);
    }
  };

  const signIn = async (email: string) => {
    setErrorMsg("");
    try {
      const res = await fetch(`${CONTROL_PLANE_URL}/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      if (!res.ok) {
        setErrorMsg("Sign-in failed.");
        return;
      }
      const data = (await res.json()) as { token: string; user: UserSummary };
      localStorage.setItem("easier_dev_token", data.token);
      setToken(data.token);
      setUser(data.user);
      setSelectedApp(null);
      setStatusMsg(`Signed in as ${data.user.email}`);
    } catch {
      setErrorMsg(`Control Plane not reachable at ${CONTROL_PLANE_URL}`);
    }
  };

  const deployFiles = async (slug: string, files: Record<string, string>) => {
    setErrorMsg("");
    setStatusMsg(`Deploying ${slug}...`);
    const createRes = await api("/v1/apps", {
      method: "POST",
      body: JSON.stringify({ name: slug }),
    });
    if (!createRes.ok) {
      setErrorMsg(`Create app failed: ${await createRes.text()}`);
      return;
    }
    const { app } = (await createRes.json()) as { app: AppSummary };
    const depRes = await api(`/v1/apps/${app.id}/deploy`, {
      method: "POST",
      body: JSON.stringify({ files }),
    });
    if (!depRes.ok) {
      const body = await depRes.text();
      setErrorMsg(`Deploy blocked (${depRes.status}): ${body}`);
      setStatusMsg("");
      return;
    }
    setStatusMsg(`Live (Private): ${formatAppUrl(app)}`);
    setSection("my-apps");
    await refreshAll();
  };

  const handleFileList = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;

    // 1. Single .zip archive -> POST directly to /deploy-zip
    if (fileList.length === 1 && fileList[0]!.name.toLowerCase().endsWith(".zip")) {
      const zipFile = fileList[0]!;
      const slug = newSlug() || zipFile.name.replace(/\.zip$/i, "");
      setErrorMsg("");
      setStatusMsg(`Uploading ${zipFile.name}...`);
      const createRes = await api("/v1/apps", { method: "POST", body: JSON.stringify({ name: slug }) });
      if (!createRes.ok) {
        setErrorMsg(`Create app failed: ${await createRes.text()}`);
        return;
      }
      const { app } = (await createRes.json()) as { app: AppSummary };
      const buf = await zipFile.arrayBuffer();
      const depRes = await fetch(`${CONTROL_PLANE_URL}/v1/apps/${app.id}/deploy-zip`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token()}`,
          "Content-Type": "application/zip",
        },
        body: buf,
      });
      if (!depRes.ok) {
        setErrorMsg(`Zip deploy failed (${depRes.status}): ${await depRes.text()}`);
        setStatusMsg("");
        return;
      }
      setStatusMsg(`Live (Private): ${formatAppUrl(app)}`);
      setSection("my-apps");
      await refreshAll();
      return;
    }

    // 2. Folder upload (webkitdirectory) or multi-file drop
    const files: Record<string, string> = {};
    const skipSegs = new Set([".git", "node_modules", ".turbo", ".easier-dev", ".venv"]);
    for (const file of Array.from(fileList)) {
      const relRaw = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      const parts = relRaw.split("/").filter(Boolean);
      if (parts.some((p) => skipSegs.has(p))) continue;
      if (file.name === ".env" || file.name.startsWith(".env.local") || file.name.endsWith(".local")) continue;
      const relPath = parts.length > 1 ? parts.slice(1).join("/") : file.name;
      const key = fileList.length === 1 && file.name.endsWith(".html") ? "index.html" : relPath;
      files[key] = await file.text();
    }
    await deployFiles(newSlug() || "my-prototype", files);
  };

  const deployGithubRepo = async () => {
    const repoUrl = githubUrl().trim();
    if (!repoUrl) return;
    const inferredSlug = repoUrl.replace(/\/$/, "").split("/").pop()?.replace(/\.git$/, "") || "github-app";
    const slug = newSlug() === "team-kpi-pulse" ? inferredSlug : newSlug();
    setErrorMsg("");
    setStatusMsg(`Cloning & deploying ${repoUrl}...`);
    const createRes = await api("/v1/apps", { method: "POST", body: JSON.stringify({ name: slug }) });
    if (!createRes.ok) {
      setErrorMsg(`Create app failed: ${await createRes.text()}`);
      return;
    }
    const { app } = (await createRes.json()) as { app: AppSummary };
    const depRes = await api(`/v1/apps/${app.id}/deploy-github`, {
      method: "POST",
      body: JSON.stringify({ repo_url: repoUrl }),
    });
    if (!depRes.ok) {
      setErrorMsg(`GitHub deploy failed (${depRes.status}): ${await depRes.text()}`);
      setStatusMsg("");
      return;
    }
    setGithubUrl("");
    setStatusMsg(`Live from GitHub (Private): ${formatAppUrl(app)}`);
    await refreshAll();
  };

  const updateVisibility = async (app: AppSummary, visibility: Visibility) => {
    await api(`/v1/apps/${app.id}/shares`, {
      method: "PUT",
      body: JSON.stringify({ visibility }),
    });
    setStatusMsg(`Updated ${app.slug} access to ${visibility}`);
    await refreshAll();
  };

  const addGrant = async (app: AppSummary) => {
    const email = inviteEmail().trim();
    if (!email) return;
    await api(`/v1/apps/${app.id}/shares`, {
      method: "PUT",
      body: JSON.stringify({ grant: { email, role: inviteRole() } }),
    });
    setInviteEmail("");
    setStatusMsg(`Shared ${app.slug} with ${email} (${inviteRole()})`);
    await refreshAll();
  };

  const removeGrant = async (app: AppSummary, email: string) => {
    await api(`/v1/apps/${app.id}/shares`, {
      method: "PUT",
      body: JSON.stringify({ remove_email: email }),
    });
    setStatusMsg(`Revoked ${email} from ${app.slug} (IAP synced)`);
    await refreshAll();
  };

  const toggleQuarantine = async (app: AppSummary) => {
    const action = app.state === "quarantined" ? "resume" : "quarantine";
    await api(`/v1/apps/${app.id}/${action}`, { method: "POST" });
    setStatusMsg(`${app.slug} is now ${action === "quarantine" ? "quarantined" : "active"}`);
    await refreshAll();
  };

  const deleteApp = async (app: AppSummary) => {
    const res = await api(`/v1/apps/${app.id}`, { method: "DELETE" });
    if (res.ok) {
      if (selectedApp()?.id === app.id) setSelectedApp(null);
      setStatusMsg(`Deleted ${app.slug} (removed from Go IAP)`);
      await refreshAll();
    }
  };

  const decideApproval = async (apr: ApprovalSummary, decision: "approved" | "denied", role: "user" | "editor" = "user") => {
    await api(`/v1/approvals/${apr.id}/decide`, {
      method: "POST",
      body: JSON.stringify({ decision, role }),
    });
    setStatusMsg(`${decision === "approved" ? "Approved" : "Denied"} ${apr.action_kind} for ${apr.app_slug}`);
    await refreshAll();
  };

  return (
    <Show
      when={user()}
      fallback={
        <div class="auth-screen">
          <div class="auth-card">
            <div style={{ display: "flex", "justify-content": "center", "margin-bottom": "1rem" }}>
              <div class="brand-mark" style={{ width: "44px", height: "44px", "font-size": "1.2rem" }}>E</div>
            </div>
            <h1 style={{ margin: "0 0 0.4rem", "font-size": "1.5rem" }}>Easier</h1>
            <p style={{ color: "var(--text-muted)", "font-size": "0.92rem", "margin-bottom": "1.5rem" }}>
              Deploy, secure, and share Small Software on AWS like a Google Doc.
            </p>
            <Show when={errorMsg()}>
              <div class="banner banner-err">{errorMsg()}</div>
            </Show>
            <Show when={statusMsg()}>
              <div class="banner banner-ok">
                <div>{statusMsg()}</div>
                <Show when={magicLinkPreview()}>
                  <div style={{ "margin-top": "0.5rem" }}>
                    <a href={magicLinkPreview()} style={{ "font-weight": 600, color: "#6ee7b7" }}>
                      Open Magic Link (Local Dev) →
                    </a>
                  </div>
                </Show>
              </div>
            </Show>
            <div style={{ display: "flex", gap: "0.5rem", "margin-bottom": "0.85rem" }}>
              <input
                class="input"
                style={{ flex: 1 }}
                value={loginEmail()}
                onInput={(e) => setLoginEmail(e.currentTarget.value)}
                placeholder="alice@acme.com"
              />
              <button class="btn btn-primary" onClick={() => void requestMagicLink(loginEmail())}>
                Send Magic Link
              </button>
            </div>
            <div style={{ "font-size": "0.76rem", color: "var(--text-dim)", "margin-bottom": "0.65rem" }}>
              Or quick local dev sign-in:
            </div>
            <div style={{ display: "flex", gap: "0.5rem" }}>
              <button class="btn btn-ghost" style={{ flex: 1 }} onClick={() => void signIn("alice@acme.com")}>
                alice@acme.com
              </button>
              <button class="btn btn-ghost" style={{ flex: 1 }} onClick={() => void signIn("bob@acme.com")}>
                bob@acme.com
              </button>
            </div>
          </div>
        </div>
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
              <button
                class="btn btn-ghost"
                style={{ width: "100%", "font-size": "0.78rem" }}
                onClick={() => void signIn(u().email === "alice@acme.com" ? "bob@acme.com" : "alice@acme.com")}
              >
                Switch to {u().email === "alice@acme.com" ? "bob@acme.com" : "alice@acme.com"}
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
              <ConnectorsView token={token()} onNotify={(m) => setStatusMsg(m)} />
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
                    token={token()}
                    onClose={() => setSelectedApp(null)}
                    onShare={() => setSharingApp(app())}
                    onMutated={async (msg) => {
                      setStatusMsg(msg);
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
                      onClick={() => {
                        void navigator.clipboard?.writeText(formatAppUrl(app()));
                        setStatusMsg(`Copied ${formatAppUrl(app())}`);
                      }}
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
        </div>
      )}
    </Show>
  );
}
