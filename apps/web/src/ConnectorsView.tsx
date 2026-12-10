import { createEffect, createSignal, For, Show } from "solid-js";
import { apiRequest, describeError } from "./api.ts";

interface ConnectorItem {
  readonly name: string;
  readonly kind: string;
  readonly target_base_url: string;
  readonly allowed_methods: readonly string[];
  readonly allowed_path_prefixes: readonly string[];
  readonly proxy_url: string;
  readonly docs: string;
  readonly revoked: boolean;
}

type IntegrationRequest = { id: string; name: string; category: string; notes: string; requested_by_email: string };

export function ConnectorsView(props: { readonly onNotify: (msg: string) => void }) {
  const [connectors, setConnectors] = createSignal<readonly ConnectorItem[]>([]);
  const [name, setName] = createSignal("github-ro");
  const [targetUrl, setTargetUrl] = createSignal("https://api.github.com");
  const [methods, setMethods] = createSignal("GET");
  const [paths, setPaths] = createSignal("/repos/");
  const [secretVal, setSecretVal] = createSignal("");
  const [docs, setDocs] = createSignal("Read-only GitHub API access for team dashboards");
  const [reqName, setReqName] = createSignal("");
  const [reqCategory, setReqCategory] = createSignal("runtime");
  const [reqNotes, setReqNotes] = createSignal("");
  const [requests, setRequests] = createSignal<IntegrationRequest[]>([]);
  const [errMsg, setErrMsg] = createSignal("");

  const load = async () => {
    const [res, reqRes] = await Promise.allSettled([
      apiRequest<{ connectors: ConnectorItem[] }>("/v1/connectors"),
      apiRequest<{ requests: IntegrationRequest[] }>("/v1/integration-requests"),
    ]);
    if (res.status === "fulfilled") setConnectors(res.value.connectors ?? []);
    if (reqRes.status === "fulfilled") setRequests(reqRes.value.requests ?? []);
  };

  const submitRequest = async () => {
    if (!reqName().trim()) return;
    setErrMsg("");
    try {
      await apiRequest("/v1/integration-requests", {
        method: "POST",
        body: JSON.stringify({ name: reqName().trim(), category: reqCategory(), notes: reqNotes().trim() }),
      });
      setReqName("");
      setReqNotes("");
      props.onNotify("Integration request submitted!");
      await load();
    } catch (err) {
      setErrMsg(`Integration request failed: ${describeError(err)}`);
    }
  };

  createEffect(() => {
    void load();
  });

  const createConnector = async () => {
    if (!name().trim() || !targetUrl().trim()) return;
    setErrMsg("");
    try {
      await apiRequest("/v1/connectors", {
        method: "POST",
        body: JSON.stringify({
          name: name().trim(),
          target_base_url: targetUrl().trim(),
          allowed_methods: methods().split(",").map((s) => s.trim().toUpperCase()).filter(Boolean),
          allowed_path_prefixes: paths().split(",").map((s) => s.trim()).filter(Boolean),
          secret_value: secretVal() || undefined,
          docs: docs().trim(),
        }),
      });
      setSecretVal("");
      props.onNotify(`Saved Managed Connector "${name().trim()}" (synced to Go IAP)`);
      await load();
    } catch (err) {
      setErrMsg(`Failed to save connector: ${describeError(err)}`);
    }
  };

  const toggleRevoke = async (con: ConnectorItem) => {
    const action = con.revoked ? "enable" : "revoke";
    setErrMsg("");
    try {
      await apiRequest(`/v1/connectors/${encodeURIComponent(con.name)}/${action}`, { method: "POST" });
      props.onNotify(`Connector "${con.name}" ${con.revoked ? "re-enabled" : "revoked immediately"}`);
      await load();
    } catch (err) {
      setErrMsg(`Failed to ${action} "${con.name}": ${describeError(err)}`);
    }
  };

  return (
    <div style={{ display: "grid", gap: "1.25rem" }}>
      <Show when={errMsg()}>
        <div class="banner banner-err">{errMsg()}</div>
      </Show>

      <div class="card">
        <h3 style={{ margin: "0 0 0.35rem", "font-size": "1.05rem" }}>Register Managed HTTP Connector</h3>
        <p style={{ margin: "0 0 1rem", color: "var(--text-muted)", "font-size": "0.86rem" }}>
          Expose internal or third-party APIs with path/method allowlists. Upstream secrets stay inside Data Plane storage—apps and agents never see them.
        </p>
        <div style={{ display: "grid", "grid-template-columns": "repeat(auto-fit, minmax(200px, 1fr))", gap: "0.65rem", "margin-bottom": "0.75rem" }}>
          <input class="input" value={name()} onInput={(e) => setName(e.currentTarget.value)} placeholder="Connector name (e.g. github-ro)" />
          <input class="input" value={targetUrl()} onInput={(e) => setTargetUrl(e.currentTarget.value)} placeholder="https://api.github.com" />
          <input class="input" value={methods()} onInput={(e) => setMethods(e.currentTarget.value)} placeholder="Allowed methods (GET,POST)" />
          <input class="input" value={paths()} onInput={(e) => setPaths(e.currentTarget.value)} placeholder="Allowed path prefixes (/repos/)" />
          <input class="input" type="password" value={secretVal()} onInput={(e) => setSecretVal(e.currentTarget.value)} placeholder="Upstream Bearer token (optional)" />
          <input class="input" value={docs()} onInput={(e) => setDocs(e.currentTarget.value)} placeholder="Short usage docs for agents" />
        </div>
        <button class="btn btn-primary" onClick={() => void createConnector()}>
          Save Connector
        </button>
      </div>

      <div class="app-grid">
        <For
          each={connectors()}
          fallback={
            <div class="card" style={{ color: "var(--text-muted)", "font-size": "0.9rem" }}>
              No Managed Connectors registered yet. Add one above so apps and <code>easier-mcp</code> agents can discover it safely.
            </div>
          }
        >
          {(con) => (
            <div class="app-card">
              <div>
                <div style={{ display: "flex", "align-items": "center", gap: "0.5rem" }}>
                  <strong>{con.name}</strong>
                  <span class={`pill ${con.revoked ? "pill-red" : "pill-green"}`}>
                    {con.revoked ? "revoked" : "active"}
                  </span>
                  <span class="pill">{con.allowed_methods.join(", ")}</span>
                </div>
                <div style={{ "margin-top": "0.35rem", "font-size": "0.84rem", color: "var(--text-muted)" }}>
                  Proxy: <code>{con.proxy_url}</code> → <code>{con.target_base_url}</code>
                </div>
                <Show when={con.docs}>
                  <div style={{ "margin-top": "0.25rem", "font-size": "0.82rem", color: "var(--text-dim)" }}>
                    {con.docs}
                  </div>
                </Show>
              </div>
              <button
                class={`btn ${con.revoked ? "btn-green" : "btn-danger"}`}
                onClick={() => void toggleRevoke(con)}
              >
                {con.revoked ? "Re-enable" : "Revoke"}
              </button>
            </div>
          )}
        </For>
      </div>

      <div class="card">
        <h3 style={{ margin: "0 0 0.35rem", "font-size": "1.05rem" }}>Request an Integration or Runtime</h3>
        <p style={{ margin: "0 0 0.85rem", color: "var(--text-muted)", "font-size": "0.85rem" }}>
          Missing a framework (Next.js SSR, Streamlit, Astro) or company Connector (Snowflake, Linear, Jira, Notion)? Request it here.
        </p>
        <div style={{ display: "flex", gap: "0.5rem", "flex-wrap": "wrap", "margin-bottom": "0.75rem" }}>
          <input class="input" value={reqName()} onInput={(e) => setReqName(e.currentTarget.value)} placeholder="e.g. Snowflake, Next.js SSR, Linear" style={{ width: "220px" }} />
          <select class="select" value={reqCategory()} onChange={(e) => setReqCategory(e.currentTarget.value)}>
            <option value="runtime">Framework / Runtime</option>
            <option value="connector">Data / API Connector</option>
            <option value="auth">Auth / SSO Provider</option>
          </select>
          <input class="input" style={{ flex: 1, "min-width": "200px" }} value={reqNotes()} onInput={(e) => setReqNotes(e.currentTarget.value)} placeholder="Use case or repo link (optional)" />
          <button class="btn btn-primary" onClick={() => void submitRequest()}>
            Submit Request
          </button>
        </div>
        <Show when={requests().length > 0}>
          <div style={{ display: "grid", gap: "0.4rem" }}>
            <For each={requests()}>
              {(r) => (
                <div style={{ display: "flex", "justify-content": "space-between", padding: "0.45rem 0.7rem", background: "var(--surface-2)", "border-radius": "8px", "font-size": "0.84rem" }}>
                  <span>
                    <strong>{r.name}</strong> <span class="pill">{r.category}</span>{" "}
                    <span style={{ color: "var(--text-muted)" }}>{r.notes}</span>
                  </span>
                  <span style={{ color: "var(--text-dim)" }}>{r.requested_by_email}</span>
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>
    </div>
  );
}
