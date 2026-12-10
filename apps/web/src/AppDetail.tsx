import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { apiFetch, apiRequest, describeError } from "./api.ts";
import { containerBanner, formatAppUrl, type AppSummary, type ContainerRuntimeState } from "./apps.ts";

interface ReleaseItem {
  readonly id: string;
  readonly seq_num: number;
  readonly actor_type: string;
  readonly file_count: number;
  readonly created_at: string;
}

interface BuildState {
  readonly seq_num: number;
  readonly status: "queued" | "building" | "deploying" | "succeeded" | "failed";
  readonly error?: string | null;
  readonly log_tail?: string | null;
}

interface LogItem {
  readonly id: string;
  readonly event_type: string;
  readonly actor_email: string;
  readonly message: string;
  readonly created_at: string;
}

interface EnvEntry {
  readonly key: string;
  readonly type: string;
  readonly sensitive: boolean;
  readonly required: boolean;
  readonly is_set: boolean;
  readonly value?: string;
}

interface DbTableInfo {
  readonly name: string;
  readonly row_count: number;
  readonly rows: readonly Record<string, unknown>[];
}

interface WebhookItem {
  readonly path: string;
  readonly methods: readonly string[];
  readonly verify?: { readonly type: string; readonly secret_env: string };
}

interface CronItem {
  readonly name: string;
  readonly schedule: string;
  readonly timezone?: string;
  readonly path: string;
}

export function AppDetail(props: {
  readonly app: AppSummary;
  readonly onClose: () => void;
  readonly onShare: () => void;
  readonly onMutated: (msg: string) => Promise<void>;
}) {
  const [tab, setTab] = createSignal<"releases" | "logs" | "secrets" | "db" | "jobs">("releases");
  const [releases, setReleases] = createSignal<readonly ReleaseItem[]>([]);
  const [logs, setLogs] = createSignal<readonly LogItem[]>([]);
  const [envEntries, setEnvEntries] = createSignal<readonly EnvEntry[]>([]);
  const [webhooks, setWebhooks] = createSignal<readonly WebhookItem[]>([]);
  const [crons, setCrons] = createSignal<readonly CronItem[]>([]);
  const [dbInitialized, setDbInitialized] = createSignal(false);
  const [dbTables, setDbTables] = createSignal<readonly DbTableInfo[]>([]);
  const [build, setBuild] = createSignal<BuildState | null>(null);
  const [runtimeError, setRuntimeError] = createSignal<string | null>(null);
  const [container, setContainer] = createSignal<ContainerRuntimeState | null>(null);

  const [secretKey, setSecretKey] = createSignal("");
  const [secretVal, setSecretVal] = createSignal("");
  const [renameSlug, setRenameSlug] = createSignal("");
  const [localMsg, setLocalMsg] = createSignal("");
  const [localErr, setLocalErr] = createSignal("");

  const ok = (msg: string) => {
    setLocalErr("");
    setLocalMsg(msg);
  };

  const fail = (prefix: string, err: unknown) => {
    setLocalMsg("");
    setLocalErr(`${prefix}: ${describeError(err)}`);
  };

  const loadWorkspace = async () => {
    const id = props.app.id;
    const [statusRes, logsRes, dbRes] = await Promise.allSettled([
      apiRequest<{
        releases: ReleaseItem[];
        env_schema: { entries: EnvEntry[] };
        webhooks?: WebhookItem[];
        crons?: CronItem[];
        build?: BuildState | null;
        runtime_sync?: { pending: boolean; error: string | null } | null;
        runtime?: ContainerRuntimeState | null;
      }>(`/v1/apps/${id}/status`),
      apiRequest<{ logs: LogItem[] }>(`/v1/apps/${id}/logs?limit=60`),
      apiRequest<{ initialized: boolean; tables: DbTableInfo[] }>(`/v1/apps/${id}/db`),
    ]);
    if (statusRes.status === "fulfilled") {
      const s = statusRes.value;
      setReleases(s.releases ?? []);
      setEnvEntries(s.env_schema?.entries ?? []);
      setWebhooks(s.webhooks ?? []);
      setCrons(s.crons ?? []);
      setBuild(s.build ?? null);
      setRuntimeError(s.runtime_sync?.error ?? null);
      setContainer(s.runtime ?? null);
    }
    if (logsRes.status === "fulfilled") {
      setLogs(logsRes.value.logs ?? []);
    }
    if (dbRes.status === "fulfilled") {
      setDbInitialized(dbRes.value.initialized);
      setDbTables(dbRes.value.tables ?? []);
    }
  };

  createEffect(() => {
    void props.app.id;
    setRenameSlug(props.app.slug);
    void loadWorkspace();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") {
        void loadWorkspace();
      }
    }, 2500);
    onCleanup(() => clearInterval(timer));
  });

  const handleRename = async () => {
    const next = renameSlug().trim();
    if (!next || next === props.app.slug) return;
    try {
      await apiRequest(`/v1/apps/${props.app.id}`, {
        method: "PATCH",
        body: JSON.stringify({ slug: next }),
      });
      ok(`Renamed to ${next} (IAP route updated live)`);
      await props.onMutated(`Renamed app to ${next}`);
    } catch (err) {
      fail("Rename failed", err);
    }
  };

  const rollbackTo = async (releaseId: string, seqNum: number) => {
    try {
      const res = await apiRequest<{ rollback?: { status: string } }>(`/v1/apps/${props.app.id}/rollback`, {
        method: "POST",
        body: JSON.stringify({ release_id: releaseId }),
      });
      // Apps with persistent storage go live on the release once its task is running.
      const msg = res.rollback
        ? `Rolling back ${props.app.slug} to release #${seqNum}; it goes live once its task is running`
        : `Rolled back ${props.app.slug} to release #${seqNum}`;
      ok(msg);
      await loadWorkspace();
      await props.onMutated(msg);
    } catch (err) {
      fail("Rollback failed", err);
    }
  };

  const saveSecret = async () => {
    const k = secretKey().trim();
    const v = secretVal();
    if (!k || !v) return;
    try {
      await apiRequest(`/v1/apps/${props.app.id}/secrets`, {
        method: "POST",
        body: JSON.stringify({ secrets: { [k]: v } }),
      });
      setSecretKey("");
      setSecretVal("");
      ok(`Saved ${k} to Data Plane secrets (auto-redacted in logs)`);
      await loadWorkspace();
    } catch (err) {
      fail(`Could not save ${k}`, err);
    }
  };

  const downloadSqlite = async () => {
    let blob: Blob;
    try {
      blob = await (await apiFetch(`/v1/apps/${props.app.id}/db/download`)).blob();
    } catch (err) {
      fail("Download failed", err);
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${props.app.slug}.sqlite`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const runCronNow = async (name: string) => {
    try {
      const data = await apiRequest<{ status?: number; duration_ms?: number }>(
        `/v1/apps/${props.app.id}/crons/${encodeURIComponent(name)}/run`,
        { method: "POST" },
      );
      ok(`Cron '${name}' ran -> HTTP ${data.status} (${data.duration_ms}ms)`);
    } catch (err) {
      fail(`Cron '${name}' failed`, err);
    }
    await loadWorkspace();
  };

  const tabBtn = (id: "releases" | "logs" | "secrets" | "db" | "jobs", label: string) => (
    <button
      onClick={() => setTab(id)}
      style={{
        padding: "0.45rem 0.9rem",
        "border-radius": "8px",
        border: 0,
        background: tab() === id ? "#3b82f6" : "#1f2638",
        color: "#fff",
        cursor: "pointer",
        "font-size": "0.86rem",
        "font-weight": tab() === id ? 600 : 400,
      }}
    >
      {label}
    </button>
  );

  return (
    <section style={{ background: "#141824", border: "1px solid #2e3750", "border-radius": "14px", padding: "1.25rem 1.5rem", "margin-bottom": "1.5rem" }}>
      <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", gap: "1rem", "flex-wrap": "wrap", "margin-bottom": "1rem" }}>
        <div>
          <div style={{ display: "flex", "align-items": "center", gap: "0.5rem" }}>
            <h2 style={{ margin: 0, "font-size": "1.25rem" }}>{props.app.slug}</h2>
            <span style={{ "font-size": "0.75rem", padding: "0.15rem 0.5rem", "border-radius": "999px", background: "#1e293b", color: "#93c5fd" }}>
              {props.app.runtime_tier ?? "static"}
            </span>
            <Show when={props.app.db_engine === "sqlite"}>
              <span style={{ "font-size": "0.75rem", padding: "0.15rem 0.5rem", "border-radius": "999px", background: "#064e3b", color: "#a7f3d0" }}>
                sqlite
              </span>
            </Show>
          </div>
          <a href={formatAppUrl(props.app)} target="_blank" rel="noreferrer" style={{ color: "#93c5fd", "font-size": "0.86rem" }}>
            {formatAppUrl(props.app)} ↗
          </a>
        </div>
        <div style={{ display: "flex", gap: "0.5rem", "align-items": "center", "flex-wrap": "wrap" }}>
          <input
            class="input"
            value={renameSlug()}
            onInput={(e) => setRenameSlug(e.currentTarget.value)}
            style={{ width: "150px", padding: "0.35rem 0.6rem", "font-size": "0.82rem" }}
            placeholder="new-slug"
          />
          <Show when={renameSlug().trim() && renameSlug().trim() !== props.app.slug}>
            <button onClick={() => void handleRename()} style={{ padding: "0.4rem 0.7rem", "border-radius": "8px", border: 0, background: "#10b981", color: "#052e16", "font-weight": 600, cursor: "pointer", "font-size": "0.82rem" }}>
              Rename
            </button>
          </Show>
          <button onClick={() => void loadWorkspace()} style={{ padding: "0.4rem 0.75rem", "border-radius": "8px", border: "1px solid #374151", background: "transparent", color: "#d1d5db", cursor: "pointer", "font-size": "0.84rem" }}>
            Refresh
          </button>
          <button onClick={props.onShare} style={{ padding: "0.4rem 0.85rem", "border-radius": "8px", border: 0, background: "#3b82f6", color: "#fff", "font-weight": 600, cursor: "pointer", "font-size": "0.84rem" }}>
            Share
          </button>
          <button onClick={props.onClose} style={{ padding: "0.4rem 0.75rem", "border-radius": "8px", border: "1px solid #374151", background: "transparent", color: "#9ca3af", cursor: "pointer", "font-size": "0.84rem" }}>
            Close
          </button>
        </div>
      </div>

      <Show when={build() && build()!.status !== "succeeded" ? build() : null}>
        {(b) => (
          <div class={b().status === "failed" ? "banner banner-err" : "banner"} style={{ "margin-bottom": "0.85rem" }}>
            {b().status === "failed"
              ? `Build failed (release #${b().seq_num}): ${b().error ?? "unknown error"}`
              : b().status === "deploying"
                ? `Deploying release #${b().seq_num}…`
                : `Building release #${b().seq_num}…`}
            <Show when={b().status === "failed" && b().log_tail}>
              <details style={{ "margin-top": "0.5rem" }}>
                <summary style={{ cursor: "pointer" }}>Build log (last lines)</summary>
                <pre style={{ "max-height": "280px", overflow: "auto", "font-size": "0.75rem", "white-space": "pre-wrap", margin: "0.4rem 0 0" }}>
                  {b().log_tail}
                </pre>
              </details>
            </Show>
          </div>
        )}
      </Show>
      <Show when={containerBanner(container())}>
        {(banner) => (
          <div class={banner().tone === "err" ? "banner banner-err" : "banner"} style={{ "margin-bottom": "0.85rem" }}>
            {banner().text}
            <Show when={container()?.log_tail}>
              <details style={{ "margin-top": "0.5rem" }}>
                <summary style={{ cursor: "pointer" }}>App log (last lines)</summary>
                <pre style={{ "max-height": "280px", overflow: "auto", "font-size": "0.75rem", "white-space": "pre-wrap", margin: "0.4rem 0 0" }}>
                  {container()!.log_tail}
                </pre>
              </details>
            </Show>
            <Show when={container()?.diagnostics}>
              <details style={{ "margin-top": "0.5rem" }}>
                <summary style={{ cursor: "pointer" }}>Diagnostics (ECS)</summary>
                <pre style={{ "max-height": "280px", overflow: "auto", "font-size": "0.75rem", "white-space": "pre-wrap", margin: "0.4rem 0 0" }}>
                  {JSON.stringify(container()!.diagnostics, null, 2)}
                </pre>
              </details>
            </Show>
          </div>
        )}
      </Show>
      <Show when={runtimeError()}>
        <div class="banner banner-err" style={{ "margin-bottom": "0.85rem" }}>
          Updating the app's runtime failed (retrying): {runtimeError()}
        </div>
      </Show>
      <Show when={localMsg()}>
        <div style={{ background: "#0b2e26", border: "1px solid #10b981", color: "#a7f3d0", padding: "0.55rem 0.85rem", "border-radius": "8px", "margin-bottom": "0.85rem", "font-size": "0.85rem" }}>
          {localMsg()}
        </div>
      </Show>
      <Show when={localErr()}>
        <div class="banner banner-err" style={{ "margin-bottom": "0.85rem" }}>
          {localErr()}
        </div>
      </Show>

      <div style={{ display: "flex", gap: "0.5rem", "margin-bottom": "1rem", "flex-wrap": "wrap" }}>
        {tabBtn("releases", `Releases (${releases().length})`)}
        {tabBtn("logs", `Logs (${logs().length})`)}
        {tabBtn("secrets", "Varlock Secrets & Config")}
        {tabBtn("db", `SQLite Data (${dbTables().length})`)}
        {tabBtn("jobs", `Jobs & Webhooks (${crons().length + webhooks().length})`)}
      </div>

      <Show when={tab() === "releases"}>
        <div style={{ display: "grid", gap: "0.5rem" }}>
          <For each={releases()} fallback={<p style={{ color: "#9ca3af", "font-size": "0.88rem" }}>No releases yet.</p>}>
            {(rel) => (
              <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", padding: "0.6rem 0.85rem", background: "#0f131d", "border-radius": "8px", "font-size": "0.88rem" }}>
                <div>
                  <strong>Release #{rel.seq_num}</strong>{" "}
                  <span style={{ color: "#9ca3af" }}>
                    · {rel.file_count} files · via {rel.actor_type} · {rel.created_at}
                  </span>
                </div>
                <Show
                  when={rel.id === props.app.active_release_id}
                  fallback={
                    <button
                      onClick={() => void rollbackTo(rel.id, rel.seq_num)}
                      style={{ padding: "0.3rem 0.65rem", "border-radius": "6px", border: "1px solid #4b5563", background: "transparent", color: "#93c5fd", cursor: "pointer", "font-size": "0.8rem" }}
                    >
                      Roll back here
                    </button>
                  }
                >
                  <span style={{ color: "#34d399", "font-weight": 600, "font-size": "0.8rem" }}>● Live</span>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>

      <Show when={tab() === "logs"}>
        <div style={{ background: "#0a0d14", border: "1px solid #1f2937", "border-radius": "8px", padding: "0.75rem", "max-height": "320px", overflow: "auto", "font-family": "ui-monospace, monospace", "font-size": "0.8rem" }}>
          <For each={logs()} fallback={<div style={{ color: "#6b7280" }}>No logs recorded yet.</div>}>
            {(l) => (
              <div style={{ "margin-bottom": "0.35rem", color: l.event_type.startsWith("runtime.stderr") ? "#fca5a5" : "#d1d5db" }}>
                <span style={{ color: "#6b7280" }}>{l.created_at}</span>{" "}
                <span style={{ color: "#60a5fa" }}>[{l.event_type}]</span> {l.message}
              </div>
            )}
          </For>
        </div>
      </Show>

      <Show when={tab() === "secrets"}>
        <div style={{ display: "grid", gap: "0.85rem" }}>
          <div style={{ display: "flex", gap: "0.5rem", "flex-wrap": "wrap" }}>
            <input
              value={secretKey()}
              onInput={(e) => setSecretKey(e.currentTarget.value)}
              placeholder="SECRET_KEY"
              style={{ padding: "0.45rem 0.65rem", "border-radius": "8px", border: "1px solid #374151", background: "#0b0d13", color: "#fff", width: "180px" }}
            />
            <input
              type="password"
              value={secretVal()}
              onInput={(e) => setSecretVal(e.currentTarget.value)}
              placeholder="Secret value (never shown to agents)"
              style={{ flex: 1, "min-width": "200px", padding: "0.45rem 0.65rem", "border-radius": "8px", border: "1px solid #374151", background: "#0b0d13", color: "#fff" }}
            />
            <button onClick={() => void saveSecret()} style={{ padding: "0.45rem 0.85rem", "border-radius": "8px", border: 0, background: "#10b981", color: "#052e16", "font-weight": 600, cursor: "pointer" }}>
              Save Secret
            </button>
          </div>
          <div style={{ display: "grid", gap: "0.4rem" }}>
            <For each={envEntries()} fallback={<p style={{ color: "#9ca3af", "font-size": "0.85rem", margin: 0 }}>No .env.schema declared yet. Secrets added above are injected at runtime and auto-redacted from logs.</p>}>
              {(e) => (
                <div style={{ display: "flex", "justify-content": "space-between", padding: "0.45rem 0.7rem", background: "#0f131d", "border-radius": "8px", "font-size": "0.85rem" }}>
                  <span>
                    <code>{e.key}</code> <span style={{ color: "#9ca3af" }}>({e.type}{e.sensitive ? " · @sensitive" : ""})</span>
                  </span>
                  <span style={{ color: e.is_set ? "#34d399" : "#fbbf24" }}>
                    {e.is_set ? (e.sensitive ? "•••••••• (set)" : e.value ?? "set") : "missing"}
                  </span>
                </div>
              )}
            </For>
          </div>
        </div>
      </Show>

      <Show when={tab() === "db"}>
        <Show
          when={dbInitialized()}
          fallback={<p style={{ color: "#9ca3af", "font-size": "0.88rem" }}>No SQLite database initialized yet. Open the app to trigger its first write.</p>}
        >
          <div style={{ "margin-bottom": "0.75rem" }}>
            <button onClick={() => void downloadSqlite()} style={{ padding: "0.4rem 0.8rem", "border-radius": "8px", border: "1px solid #3b82f6", background: "transparent", color: "#93c5fd", cursor: "pointer", "font-size": "0.84rem" }}>
              Download {props.app.slug}.sqlite backup
            </button>
          </div>
          <For each={dbTables()}>
            {(t) => (
              <div style={{ "margin-bottom": "1rem" }}>
                <h4 style={{ margin: "0 0 0.4rem", "font-size": "0.92rem" }}>
                  Table <code>{t.name}</code> ({t.row_count} rows)
                </h4>
                <pre style={{ background: "#0a0d14", border: "1px solid #1f2937", "border-radius": "8px", padding: "0.65rem", overflow: "auto", "font-size": "0.78rem", margin: 0 }}>
                  {JSON.stringify(t.rows, null, 2)}
                </pre>
              </div>
            )}
          </For>
        </Show>
      </Show>
      <Show when={tab() === "jobs"}>
        <div style={{ display: "grid", gap: "1rem" }}>
          <div>
            <h4 style={{ margin: "0 0 0.5rem", "font-size": "0.92rem" }}>Scheduled Crons (`[[crons]]`)</h4>
            <For each={crons()} fallback={<p style={{ color: "#9ca3af", "font-size": "0.85rem", margin: 0 }}>No crons declared in easier.toml.</p>}>
              {(c) => (
                <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", padding: "0.55rem 0.75rem", background: "#0f131d", "border-radius": "8px", "margin-bottom": "0.4rem", "font-size": "0.86rem" }}>
                  <div>
                    <strong>{c.name}</strong> · <code>{c.schedule}</code> → <code>{c.path}</code>
                  </div>
                  <button onClick={() => void runCronNow(c.name)} style={{ padding: "0.3rem 0.7rem", "border-radius": "6px", border: 0, background: "#10b981", color: "#052e16", "font-weight": 600, cursor: "pointer", "font-size": "0.8rem" }}>
                    Run Now
                  </button>
                </div>
              )}
            </For>
          </div>
          <div>
            <h4 style={{ margin: "0 0 0.5rem", "font-size": "0.92rem" }}>Proxy-Verified Webhooks (`[[webhooks]]`)</h4>
            <For each={webhooks()} fallback={<p style={{ color: "#9ca3af", "font-size": "0.85rem", margin: 0 }}>No webhooks declared in easier.toml.</p>}>
              {(wh) => (
                <div style={{ padding: "0.55rem 0.75rem", background: "#0f131d", "border-radius": "8px", "margin-bottom": "0.4rem", "font-size": "0.86rem" }}>
                  <code>{wh.methods.join(",")} {formatAppUrl(props.app)}{wh.path}</code>{" "}
                  <span style={{ color: "#9ca3af" }}>
                    {wh.verify ? `(${wh.verify.type} via ${wh.verify.secret_env})` : "(unverified)"}
                  </span>
                </div>
              )}
            </For>
          </div>
        </div>
      </Show>
    </section>
  );
}
