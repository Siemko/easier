import { createEffect, createSignal, For, Show } from "solid-js";
import type { Visibility } from "@easier/schema";
import { AppDetail } from "./AppDetail.tsx";
import {
  CONTROL_PLANE_URL,
  SAMPLE_FULLSTACK_SQLITE_SERVER,
  SAMPLE_PROTOTYPE_HTML,
  formatAppUrl,
  type ApprovalSummary,
  type AppSummary,
  type UserSummary,
} from "./apps.ts";

export function App() {
  const [token, setToken] = createSignal<string>(localStorage.getItem("easier_dev_token") ?? "");
  const [user, setUser] = createSignal<UserSummary | null>(null);
  const [loginEmail, setLoginEmail] = createSignal("alice@acme.com");
  const [apps, setApps] = createSignal<readonly AppSummary[]>([]);
  const [approvals, setApprovals] = createSignal<readonly ApprovalSummary[]>([]);
  const [statusMsg, setStatusMsg] = createSignal<string>("");
  const [errorMsg, setErrorMsg] = createSignal<string>("");
  const highlightedApprovalId = new URLSearchParams(window.location.search).get("approve");

  // New App Drop / Upload state
  const [newSlug, setNewSlug] = createSignal("team-kpi-pulse");
  const [isDragging, setIsDragging] = createSignal(false);

  // Google-Doc Share Modal & App Detail Workspace state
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
        const refreshed = appsData.apps.find((a) => a.id === activeModal.id) ?? null;
        setSharingApp(refreshed);
      }
      const activeDetail = selectedApp();
      if (activeDetail) {
        const refreshed = appsData.apps.find((a) => a.id === activeDetail.id) ?? null;
        setSelectedApp(refreshed);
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
    const depRes = await api(`/v1/apps/${app.id}/deploy-static`, {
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
    await refreshAll();
  };

  const handleFileList = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const files: Record<string, string> = {};
    for (const file of Array.from(fileList)) {
      const text = await file.text();
      const key = fileList.length === 1 && file.name.endsWith(".html") ? "index.html" : file.name;
      files[key] = text;
    }
    await deployFiles(newSlug() || "my-prototype", files);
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

  const decideApproval = async (apr: ApprovalSummary, decision: "approved" | "denied", role: "user" | "editor" = "user") => {
    await api(`/v1/approvals/${apr.id}/decide`, {
      method: "POST",
      body: JSON.stringify({ decision, role }),
    });
    setStatusMsg(`${decision === "approved" ? "Approved" : "Denied"} ${apr.requested_by_email} for ${apr.app_slug}`);
    await refreshAll();
  };

  return (
    <div style={{ "font-family": "system-ui, -apple-system, sans-serif", background: "#0b0d13", color: "#f3f4f6", "min-height": "100vh", padding: "2rem 1.5rem" }}>
      <div style={{ "max-width": "880px", margin: "0 auto" }}>
        <header style={{ display: "flex", "justify-content": "space-between", "align-items": "center", "margin-bottom": "1.75rem", gap: "1rem", "flex-wrap": "wrap" }}>
          <div>
            <h1 style={{ margin: 0, "font-size": "1.6rem" }}>Easier</h1>
            <p style={{ margin: "0.25rem 0 0", color: "#9ca3af", "font-size": "0.92rem" }}>
              Small Software on AWS — as easy to share as a Google Doc.
            </p>
          </div>
          <div style={{ display: "flex", gap: "0.5rem", "align-items": "center" }}>
            <Show when={user()} fallback={
              <>
                <input
                  value={loginEmail()}
                  onInput={(e) => setLoginEmail(e.currentTarget.value)}
                  placeholder="alice@acme.com"
                  style={{ padding: "0.45rem 0.65rem", "border-radius": "8px", border: "1px solid #374151", background: "#141824", color: "#fff" }}
                />
                <button onClick={() => void signIn(loginEmail())} style={{ padding: "0.45rem 0.85rem", "border-radius": "8px", border: 0, background: "#3b82f6", color: "#fff", cursor: "pointer", "font-weight": 600 }}>
                  Sign in
                </button>
              </>
            }>
              {(u) => (
                <>
                  <span style={{ "font-size": "0.88rem", color: "#d1d5db" }}>{u().email}</span>
                  <button
                    onClick={() => void signIn(u().email === "alice@acme.com" ? "bob@acme.com" : "alice@acme.com")}
                    style={{ padding: "0.4rem 0.7rem", "border-radius": "8px", border: "1px solid #374151", background: "#181d2a", color: "#d1d5db", cursor: "pointer", "font-size": "0.8rem" }}
                  >
                    Switch to {u().email === "alice@acme.com" ? "bob@acme.com" : "alice@acme.com"}
                  </button>
                </>
              )}
            </Show>
          </div>
        </header>

        <Show when={errorMsg()}>
          <div style={{ background: "#451a1a", border: "1px solid #ef4444", color: "#fecaca", padding: "0.75rem 1rem", "border-radius": "10px", "margin-bottom": "1rem" }}>
            {errorMsg()}
          </div>
        </Show>

        <Show when={statusMsg()}>
          <div style={{ background: "#0b2e26", border: "1px solid #10b981", color: "#a7f3d0", padding: "0.75rem 1rem", "border-radius": "10px", "margin-bottom": "1rem" }}>
            {statusMsg()}
          </div>
        </Show>

        <Show when={user()} fallback={
          <div style={{ background: "#141824", border: "1px solid #242b3d", "border-radius": "14px", padding: "2rem", "text-align": "center" }}>
            <h2>Welcome to Easier Local Dev</h2>
            <p style={{ color: "#9ca3af" }}>Sign in as <code>alice@acme.com</code> or <code>bob@acme.com</code> to deploy and test Google-Doc sharing with the Go IAP.</p>
            <div style={{ display: "flex", gap: "0.75rem", "justify-content": "center", "margin-top": "1rem" }}>
              <button onClick={() => void signIn("alice@acme.com")} style={{ padding: "0.6rem 1.2rem", "border-radius": "8px", border: 0, background: "#3b82f6", color: "#fff", cursor: "pointer", "font-weight": 600 }}>
                Sign in as alice@acme.com
              </button>
              <button onClick={() => void signIn("bob@acme.com")} style={{ padding: "0.6rem 1.2rem", "border-radius": "8px", border: "1px solid #374151", background: "#181d2a", color: "#fff", cursor: "pointer" }}>
                Sign in as bob@acme.com
              </button>
            </div>
          </div>
        }>
          {/* Pending Access Requests & Agent Escalation Approvals */}
          <Show when={approvals().length > 0}>
            <section style={{ background: "#1f1b2e", border: "1px solid #6366f1", "border-radius": "12px", padding: "1rem 1.25rem", "margin-bottom": "1.25rem" }}>
              <h3 style={{ margin: "0 0 0.75rem", "font-size": "1rem" }}>Pending Approvals ({approvals().length})</h3>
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
                      background: highlightedApprovalId === apr.id ? "#2d2650" : "transparent",
                      border: highlightedApprovalId === apr.id ? "1px solid #818cf8" : "none",
                      "border-radius": "8px",
                    }}
                  >
                    <span>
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
                          <code>{apr.app_slug}</code> visibility to{" "}
                          <strong>{apr.payload?.target_visibility ?? "org"}</strong>
                        </>
                      </Show>
                    </span>
                    <div style={{ display: "flex", gap: "0.5rem" }}>
                      <button onClick={() => void decideApproval(apr, "approved", "user")} style={{ padding: "0.35rem 0.7rem", "border-radius": "6px", border: 0, background: "#10b981", color: "#052e16", "font-weight": 600, cursor: "pointer" }}>
                        {apr.action_kind === "share_widen" ? "Approve Share" : "Approve as User"}
                      </button>
                      <button onClick={() => void decideApproval(apr, "denied")} style={{ padding: "0.35rem 0.7rem", "border-radius": "6px", border: "1px solid #4b5563", background: "transparent", color: "#d1d5db", cursor: "pointer" }}>
                        Deny
                      </button>
                    </div>
                  </div>
                )}
              </For>
            </section>
          </Show>

          {/* Drag-and-drop New App Card */}
          <section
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
            style={{
              background: isDragging() ? "#1b2540" : "#141824",
              border: `2px dashed ${isDragging() ? "#3b82f6" : "#2c344a"}`,
              "border-radius": "14px",
              padding: "1.25rem 1.5rem",
              "margin-bottom": "1.75rem",
            }}
          >
            <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", gap: "1rem", "flex-wrap": "wrap" }}>
              <div>
                <h2 style={{ margin: "0 0 0.35rem", "font-size": "1.1rem" }}>+ Deploy a Static App or Prototype</h2>
                <p style={{ margin: 0, color: "#9ca3af", "font-size": "0.88rem" }}>
                  Drop an <code>.html</code> file here (defaults to Private), or deploy the live identity sample in 1 click.
                </p>
              </div>
              <div style={{ display: "flex", gap: "0.5rem", "align-items": "center", "flex-wrap": "wrap" }}>
                <input
                  value={newSlug()}
                  onInput={(e) => setNewSlug(e.currentTarget.value)}
                  placeholder="app-slug"
                  style={{ padding: "0.45rem 0.65rem", "border-radius": "8px", border: "1px solid #374151", background: "#0b0d13", color: "#fff", width: "160px" }}
                />
                <label style={{ padding: "0.45rem 0.85rem", "border-radius": "8px", border: "1px solid #374151", background: "#1f2638", cursor: "pointer", "font-size": "0.88rem" }}>
                  Upload HTML
                  <input type="file" accept=".html,.htm,.css,.js" multiple style={{ display: "none" }} onChange={(e) => void handleFileList(e.currentTarget.files)} />
                </label>
                <button
                  onClick={() => void deployFiles(newSlug() || "team-kpi-pulse", { "index.html": SAMPLE_PROTOTYPE_HTML })}
                  style={{ padding: "0.45rem 0.9rem", "border-radius": "8px", border: 0, background: "#3b82f6", color: "#fff", "font-weight": 600, cursor: "pointer" }}
                >
                  Deploy Static Prototype
                </button>
                <button
                  onClick={() => void deployFiles(newSlug() === "team-kpi-pulse" ? "standup-notes" : newSlug(), { "server.ts": SAMPLE_FULLSTACK_SQLITE_SERVER })}
                  style={{ padding: "0.45rem 0.9rem", "border-radius": "8px", border: 0, background: "#10b981", color: "#052e16", "font-weight": 600, cursor: "pointer" }}
                >
                  Deploy Full-Stack SQLite App
                </button>
              </div>
            </div>
          </section>

          {/* App Detail Workspace (Releases, Logs, Varlock Secrets, SQLite Browser) */}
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

          {/* My Apps & Shared with Me */}
          <section>
            <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", "margin-bottom": "0.75rem" }}>
              <h2 style={{ margin: 0, "font-size": "1.15rem" }}>Apps ({apps().length})</h2>
              <button onClick={() => void refreshAll()} style={{ padding: "0.35rem 0.7rem", "border-radius": "6px", border: "1px solid #374151", background: "transparent", color: "#9ca3af", cursor: "pointer", "font-size": "0.82rem" }}>
                Refresh
              </button>
            </div>
            <Show when={apps().length > 0} fallback={
              <p style={{ color: "#9ca3af" }}>No apps yet. Click <strong>Deploy Sample Prototype</strong> above or run <code>easier deploy</code>.</p>
            }>
              <div style={{ display: "grid", gap: "0.85rem" }}>
                <For each={apps()}>
                  {(app) => (
                    <div style={{ background: "#141824", border: "1px solid #242b3d", "border-radius": "12px", padding: "1rem 1.25rem", display: "flex", "justify-content": "space-between", "align-items": "center", gap: "1rem", "flex-wrap": "wrap" }}>
                      <div>
                        <div style={{ display: "flex", "align-items": "center", gap: "0.55rem" }}>
                          <strong style={{ "font-size": "1.05rem" }}>{app.slug}</strong>
                          <span style={{ "font-size": "0.75rem", padding: "0.15rem 0.5rem", "border-radius": "999px", background: app.state === "quarantined" ? "#7f1d1d" : "#064e3b", color: app.state === "quarantined" ? "#fecaca" : "#a7f3d0" }}>
                            {app.state}
                          </span>
                          <span style={{ "font-size": "0.75rem", padding: "0.15rem 0.5rem", "border-radius": "999px", background: "#1f2937", color: "#d1d5db" }}>
                            {app.visibility}
                          </span>
                          <span style={{ "font-size": "0.75rem", color: "#9ca3af" }}>role: {app.role}</span>
                        </div>
                        <div style={{ "margin-top": "0.35rem", "font-size": "0.88rem" }}>
                          <a href={formatAppUrl(app)} target="_blank" rel="noreferrer" style={{ color: "#93c5fd" }}>
                            {formatAppUrl(app)} ↗
                          </a>
                          <span style={{ color: "#6b7280", "margin-left": "0.75rem" }}>Owner: {app.owner_email}</span>
                        </div>
                      </div>

                      <div style={{ display: "flex", gap: "0.5rem" }}>
                        <Show when={app.role === "owner" || app.role === "editor"}>
                          <button onClick={() => setSelectedApp(app)} style={{ padding: "0.45rem 0.8rem", "border-radius": "8px", border: "1px solid #374151", background: "#1f2638", color: "#fff", cursor: "pointer", "font-size": "0.84rem" }}>
                            Manage
                          </button>
                          <button onClick={() => setSharingApp(app)} style={{ padding: "0.45rem 0.9rem", "border-radius": "8px", border: 0, background: "#3b82f6", color: "#fff", "font-weight": 600, cursor: "pointer" }}>
                            Share
                          </button>
                          <button onClick={() => void toggleQuarantine(app)} style={{ padding: "0.45rem 0.75rem", "border-radius": "8px", border: "1px solid #4b5563", background: "transparent", color: app.state === "quarantined" ? "#6ee7b7" : "#fca5a5", cursor: "pointer", "font-size": "0.84rem" }}>
                            {app.state === "quarantined" ? "Resume" : "Quarantine"}
                          </button>
                        </Show>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </section>
        </Show>

        {/* Google-Doc Share Modal */}
        <Show when={sharingApp()}>
          {(app) => (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.65)", display: "grid", "place-items": "center", padding: "1rem" }}>
              <div style={{ background: "#181d2a", border: "1px solid #323b52", "border-radius": "14px", padding: "1.5rem", width: "min(480px, 95vw)" }}>
                <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", "margin-bottom": "1rem" }}>
                  <h2 style={{ margin: 0, "font-size": "1.2rem" }}>Share "{app().slug}"</h2>
                  <button onClick={() => setSharingApp(null)} style={{ background: "transparent", border: 0, color: "#9ca3af", "font-size": "1.2rem", cursor: "pointer" }}>
                    ✕
                  </button>
                </div>

                <div style={{ display: "flex", gap: "0.5rem", "margin-bottom": "1rem" }}>
                  <input
                    value={inviteEmail()}
                    onInput={(e) => setInviteEmail(e.currentTarget.value)}
                    placeholder="Add people by email (e.g. bob@acme.com)"
                    style={{ flex: 1, padding: "0.5rem 0.7rem", "border-radius": "8px", border: "1px solid #374151", background: "#0b0d13", color: "#fff" }}
                  />
                  <select
                    value={inviteRole()}
                    onChange={(e) => setInviteRole(e.currentTarget.value as "user" | "editor")}
                    style={{ padding: "0.5rem", "border-radius": "8px", border: "1px solid #374151", background: "#0b0d13", color: "#fff" }}
                  >
                    <option value="user">User</option>
                    <option value="editor">Editor</option>
                  </select>
                  <button onClick={() => void addGrant(app())} style={{ padding: "0.5rem 0.85rem", "border-radius": "8px", border: 0, background: "#3b82f6", color: "#fff", "font-weight": 600, cursor: "pointer" }}>
                    Add
                  </button>
                </div>

                <h3 style={{ "font-size": "0.88rem", color: "#9ca3af", margin: "0 0 0.5rem" }}>People with access</h3>
                <div style={{ display: "grid", gap: "0.45rem", "margin-bottom": "1.25rem" }}>
                  <For each={app().grants}>
                    {(g) => (
                      <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", padding: "0.4rem 0.6rem", background: "#111520", "border-radius": "8px", "font-size": "0.88rem" }}>
                        <span>{g.principal_id}</span>
                        <div style={{ display: "flex", gap: "0.5rem", "align-items": "center" }}>
                          <span style={{ color: "#9ca3af" }}>{g.role}</span>
                          <Show when={g.role !== "owner"}>
                            <button onClick={() => void removeGrant(app(), g.principal_id)} style={{ background: "transparent", border: 0, color: "#fca5a5", cursor: "pointer", "font-size": "0.8rem" }}>
                              Remove
                            </button>
                          </Show>
                        </div>
                      </div>
                    )}
                  </For>
                </div>

                <h3 style={{ "font-size": "0.88rem", color: "#9ca3af", margin: "0 0 0.5rem" }}>General access</h3>
                <select
                  value={app().visibility}
                  onChange={(e) => void updateVisibility(app(), e.currentTarget.value as Visibility)}
                  style={{ width: "100%", padding: "0.55rem 0.7rem", "border-radius": "8px", border: "1px solid #374151", background: "#0b0d13", color: "#fff", "margin-bottom": "1.25rem" }}
                >
                  <option value="restricted">Restricted — Only people with access can open</option>
                  <option value="org">Anyone at {app().org_domain} — Signed-in colleagues can use</option>
                  <option value="public">Anyone with the link — Public (no sign-in required)</option>
                </select>

                <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center" }}>
                  <button
                    onClick={() => {
                      void navigator.clipboard?.writeText(formatAppUrl(app()));
                      setStatusMsg(`Copied ${formatAppUrl(app())}`);
                    }}
                    style={{ padding: "0.5rem 0.9rem", "border-radius": "8px", border: "1px solid #3b82f6", background: "transparent", color: "#93c5fd", cursor: "pointer" }}
                  >
                    Copy link
                  </button>
                  <button onClick={() => setSharingApp(null)} style={{ padding: "0.5rem 1rem", "border-radius": "8px", border: 0, background: "#3b82f6", color: "#fff", "font-weight": 600, cursor: "pointer" }}>
                    Done
                  </button>
                </div>
              </div>
            </div>
          )}
        </Show>
      </div>
    </div>
  );
}
