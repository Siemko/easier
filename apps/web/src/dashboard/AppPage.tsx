import { Tabs } from "@kobalte/core/tabs";
import { A, useNavigate, useParams, useSearchParams } from "@solidjs/router";
import ChevronRight from "lucide-solid/icons/chevron-right";
import Download from "lucide-solid/icons/download";
import ExternalLink from "lucide-solid/icons/external-link";
import Pause from "lucide-solid/icons/pause";
import Play from "lucide-solid/icons/play";
import RotateCcw from "lucide-solid/icons/rotate-ccw";
import SearchX from "lucide-solid/icons/search-x";
import UserPlus from "lucide-solid/icons/user-plus";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { apiFetch, apiRequest, describeError } from "../api.ts";
import { containerBanner, formatAppUrl, type AppSummary, type ContainerRuntimeState } from "../apps.ts";
import { useUi } from "./Dashboard.tsx";
import { accessLabel, type AppTab, appStatus, canManage, parseAppTab, runtimeLabel, slugify } from "./model.ts";
import { useStore } from "./store.ts";
import {
  Badge,
  Button,
  Callout,
  Card,
  CopyButton,
  EmptyState,
  Field,
  notify,
  PageHeader,
  Spinner,
  StatusDot,
  Time,
} from "./ui.tsx";

interface ReleaseItem {
  readonly id: string;
  readonly seq_num: number;
  readonly actor_type: string;
  readonly file_count: number;
  readonly created_at: string;
}

interface WorkspaceBuild {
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

interface Workspace {
  readonly releases: readonly ReleaseItem[];
  readonly env: readonly EnvEntry[];
  readonly webhooks: readonly WebhookItem[];
  readonly crons: readonly CronItem[];
  readonly build: WorkspaceBuild | null;
  readonly runtimeError: string | null;
  readonly container: ContainerRuntimeState | null;
  readonly logs: readonly LogItem[];
  readonly db: { readonly initialized: boolean; readonly tables: readonly DbTableInfo[] };
}

const TAB_LABELS: Record<AppTab, string> = {
  overview: "Overview",
  releases: "Releases",
  logs: "Logs",
  config: "Config & secrets",
  data: "Data",
  jobs: "Jobs & webhooks",
  settings: "Settings",
};

export function AppPage() {
  const params = useParams<{ id: string }>();
  const store = useStore();
  const app = () => store.appById(params.id);

  return (
    <Show
      when={app()}
      fallback={
        <Show when={store.loaded()} fallback={<Spinner label="Loading app" />}>
          <div class="ui-page">
            <EmptyState icon={<SearchX size={28} />} title="App not found">
              <p>It was deleted, or you no longer have access to it.</p>
              <A href="/apps" class="ui-btn ui-btn-secondary ui-btn-md">
                Back to your apps
              </A>
            </EmptyState>
          </div>
        </Show>
      }
    >
      {(a) => <AppWorkspace app={a()} />}
    </Show>
  );
}

function AppWorkspace(props: { readonly app: AppSummary }) {
  const store = useStore();
  const ui = useUi();
  const [search, setSearch] = useSearchParams<{ tab?: string }>();
  const manage = () => canManage(props.app);
  const tab = () => (manage() ? parseAppTab(search.tab) : "overview");
  const [ws, setWs] = createSignal<Workspace | null>(null);

  const load = async () => {
    const id = props.app.id;
    const [status, logs, db] = await Promise.allSettled([
      apiRequest<{
        releases?: ReleaseItem[];
        env_schema?: { entries: EnvEntry[] };
        webhooks?: WebhookItem[];
        crons?: CronItem[];
        build?: WorkspaceBuild | null;
        runtime_sync?: { pending: boolean; error: string | null } | null;
        runtime?: ContainerRuntimeState | null;
      }>(`/v1/apps/${id}/status`),
      apiRequest<{ logs: LogItem[] }>(`/v1/apps/${id}/logs?limit=100`),
      apiRequest<{ initialized: boolean; tables: DbTableInfo[] }>(`/v1/apps/${id}/db`),
    ]);
    if (id !== props.app.id) return;
    const prev = ws();
    const s = status.status === "fulfilled" ? status.value : null;
    setWs({
      releases: s?.releases ?? prev?.releases ?? [],
      env: s?.env_schema?.entries ?? prev?.env ?? [],
      webhooks: s?.webhooks ?? prev?.webhooks ?? [],
      crons: s?.crons ?? prev?.crons ?? [],
      build: s ? (s.build ?? null) : (prev?.build ?? null),
      runtimeError: s ? (s.runtime_sync?.error ?? null) : (prev?.runtimeError ?? null),
      container: s ? (s.runtime ?? null) : (prev?.container ?? null),
      logs: logs.status === "fulfilled" ? (logs.value.logs ?? []) : (prev?.logs ?? []),
      db:
        db.status === "fulfilled"
          ? { initialized: db.value.initialized, tables: db.value.tables ?? [] }
          : (prev?.db ?? { initialized: false, tables: [] }),
    });
  };

  createEffect(() => {
    void props.app.id;
    if (!manage()) return;
    setWs(null);
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 3000);
    onCleanup(() => clearInterval(timer));
  });

  const status = () => appStatus(props.app);
  const url = () => formatAppUrl(props.app);
  const liveRelease = () => ws()?.releases.find((r) => r.id === props.app.active_release_id) ?? null;
  const pendingBuild = () => {
    const b = ws()?.build;
    return b && b.status !== "succeeded" ? b : null;
  };

  return (
    <div class="ui-page">
      <nav aria-label="Breadcrumb" class="ui-crumbs">
        <ol>
          <li>
            <A href={props.app.owner_email === store.user().email ? "/apps" : "/shared"}>
              {props.app.owner_email === store.user().email ? "My apps" : "Shared with me"}
            </A>
            <ChevronRight size={14} aria-hidden="true" />
          </li>
          <li aria-current="page">{props.app.slug}</li>
        </ol>
      </nav>

      <PageHeader
        title={props.app.slug}
        description={
          <span class="app-head-meta">
            <Show
              when={pendingBuild()}
              fallback={<StatusDot tone={status().tone} label={status().label} />}
            >
              {(b) =>
                b().status === "failed" ? (
                  <StatusDot tone="err" label={`Release #${b().seq_num} failed`} />
                ) : (
                  <StatusDot tone="warn" pulse label={`${b().status === "deploying" ? "Deploying" : "Building"} #${b().seq_num}`} />
                )
              }
            </Show>
            <a href={url()} target="_blank" rel="noreferrer" class="app-head-url">
              {url().replace(/^https?:\/\//, "")}
              <ExternalLink size={13} aria-hidden="true" />
              <span class="ui-sr-only"> (opens in a new tab)</span>
            </a>
          </span>
        }
        actions={
          <>
            <a href={url()} target="_blank" rel="noreferrer" class="ui-btn ui-btn-secondary ui-btn-md">
              Open <ExternalLink size={14} aria-hidden="true" />
              <span class="ui-sr-only"> {props.app.slug} in a new tab</span>
            </a>
            <Show when={manage()}>
              <Button variant="primary" onClick={(e) => ui.openShare(props.app, e)}>
                <UserPlus size={16} aria-hidden="true" /> Share
              </Button>
            </Show>
          </>
        }
      />

      <AppBanners ws={ws()} />

      <Show
        when={manage()}
        fallback={
          <div class="app-overview-grid">
            <Stat label="Your access" value={props.app.role === "user" ? "User" : props.app.role} hint="You can open this app." />
            <Stat label="Owner" value={props.app.owner_email} />
            <Stat label="Who can open it" value={accessLabel(props.app)} />
          </div>
        }
      >
        <Tabs
          value={tab()}
          onChange={(v) => setSearch({ tab: v === "overview" ? undefined : v }, { replace: true })}
          class="ui-tabs"
        >
          <div class="ui-tabs-scroll">
            <Tabs.List class="ui-tabs-list" aria-label={`${props.app.slug} sections`}>
              <For each={Object.entries(TAB_LABELS) as [AppTab, string][]}>
                {([value, label]) => (
                  <Tabs.Trigger value={value} class="ui-tab">
                    {label}
                    <Show when={value === "releases" && ws()}>
                      <span class="ui-tab-count">{ws()!.releases.length}</span>
                    </Show>
                  </Tabs.Trigger>
                )}
              </For>
              <Tabs.Indicator class="ui-tabs-indicator" />
            </Tabs.List>
          </div>

          <Show when={ws()} fallback={<div class="ui-tab-panel"><Spinner label="Loading app details" /></div>}>
            {(w) => (
              <>
                <Tabs.Content value="overview" class="ui-tab-panel">
                  <OverviewTab app={props.app} ws={w()} liveSeq={liveRelease()?.seq_num ?? null} />
                </Tabs.Content>
                <Tabs.Content value="releases" class="ui-tab-panel">
                  <ReleasesTab app={props.app} ws={w()} onChanged={load} />
                </Tabs.Content>
                <Tabs.Content value="logs" class="ui-tab-panel">
                  <LogsTab ws={w()} />
                </Tabs.Content>
                <Tabs.Content value="config" class="ui-tab-panel">
                  <ConfigTab app={props.app} ws={w()} onChanged={load} />
                </Tabs.Content>
                <Tabs.Content value="data" class="ui-tab-panel">
                  <DataTab app={props.app} ws={w()} />
                </Tabs.Content>
                <Tabs.Content value="jobs" class="ui-tab-panel">
                  <JobsTab app={props.app} ws={w()} onChanged={load} />
                </Tabs.Content>
                <Tabs.Content value="settings" class="ui-tab-panel">
                  <SettingsTab app={props.app} />
                </Tabs.Content>
              </>
            )}
          </Show>
        </Tabs>
      </Show>
    </div>
  );
}

function AppBanners(props: { readonly ws: Workspace | null }) {
  const failed = () => (props.ws?.build?.status === "failed" ? props.ws.build : null);
  return (
    <>
      <Show when={failed()}>
        {(b) => (
          <Callout tone="err" title={`Release #${b().seq_num} failed to build`} role="alert">
            <p>{b().error ?? "Unknown error"}. The previous release is still live.</p>
            <Show when={b().log_tail}>
              <details class="ui-details">
                <summary>Build log (last lines)</summary>
                <pre class="ui-pre">{b().log_tail}</pre>
              </details>
            </Show>
          </Callout>
        )}
      </Show>
      <Show when={containerBanner(props.ws?.container)}>
        {(banner) => (
          <Callout tone={banner().tone === "err" ? "err" : "info"} role={banner().tone === "err" ? "alert" : "status"}>
            <p>{banner().text}</p>
            <Show when={props.ws?.container?.log_tail}>
              <details class="ui-details">
                <summary>App log (last lines)</summary>
                <pre class="ui-pre">{props.ws!.container!.log_tail}</pre>
              </details>
            </Show>
            <Show when={props.ws?.container?.diagnostics}>
              <details class="ui-details">
                <summary>Diagnostics</summary>
                <pre class="ui-pre">{JSON.stringify(props.ws!.container!.diagnostics, null, 2)}</pre>
              </details>
            </Show>
          </Callout>
        )}
      </Show>
      <Show when={props.ws?.runtimeError}>
        <Callout tone="err" title="Updating the app's runtime failed — retrying" role="alert">
          <p>{props.ws!.runtimeError}</p>
        </Callout>
      </Show>
    </>
  );
}

function Stat(props: { readonly label: string; readonly value: string; readonly hint?: string }) {
  return (
    <div class="app-stat">
      <span class="app-stat-label">{props.label}</span>
      <span class="app-stat-value">{props.value}</span>
      <Show when={props.hint}>
        <span class="app-stat-hint">{props.hint}</span>
      </Show>
    </div>
  );
}

function OverviewTab(props: { readonly app: AppSummary; readonly ws: Workspace; readonly liveSeq: number | null }) {
  const ui = useUi();
  const missing = () => props.ws.env.filter((e) => e.required && !e.is_set);
  return (
    <div class="app-overview">
      <div class="app-overview-grid">
        <Stat
          label="Live release"
          value={props.liveSeq !== null ? `#${props.liveSeq}` : "—"}
          hint={`${props.ws.releases.length} release${props.ws.releases.length === 1 ? "" : "s"} in total`}
        />
        <Stat label="Who can open it" value={accessLabel(props.app)} hint={`${props.app.grants.length} with explicit access`} />
        <Stat
          label="Runtime"
          value={runtimeLabel(props.app)}
          hint={props.ws.container ? `Task ${props.ws.container.state}` : props.app.runtime_tier === "static" || !props.app.runtime_tier ? "Served from the CDN" : undefined}
        />
      </div>

      <Show when={missing().length > 0}>
        <Callout
          tone="pink"
          title={`${missing().length} required setting${missing().length === 1 ? " is" : "s are"} missing`}
          actions={
            <A href={`/apps/${props.app.id}?tab=config`} class="ui-btn ui-btn-secondary ui-btn-sm">
              Set them
            </A>
          }
        >
          <p>
            {missing()
              .map((e) => e.key)
              .join(", ")}
          </p>
        </Callout>
      </Show>

      <Card
        title="Recent activity"
        actions={
          <A href={`/apps/${props.app.id}?tab=logs`} class="ui-link-btn">
            All logs
          </A>
        }
      >
        <Show when={props.ws.logs.length > 0} fallback={<p class="ui-muted">Nothing yet. Activity shows up here as people deploy and use the app.</p>}>
          <ul class="app-activity">
            <For each={props.ws.logs.slice(0, 6)}>
              {(l) => (
                <li>
                  <span class="app-activity-type">{l.event_type}</span>
                  <span class="app-activity-msg">{l.message}</span>
                  <span class="app-activity-time">
                    <Time iso={l.created_at} />
                  </span>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Card>

      <Card title="People with access" actions={<Button size="sm" variant="ghost" onClick={(e) => ui.openShare(props.app, e)}>Manage</Button>}>
        <p class="ui-muted">
          {props.app.grants.map((g) => g.principal_id).join(", ")}
          {props.app.visibility === "org" ? `, and anyone at ${props.app.org_domain}` : ""}
          {props.app.visibility === "public" ? ", and anyone with the link" : ""}
        </p>
      </Card>
    </div>
  );
}

function ReleasesTab(props: { readonly app: AppSummary; readonly ws: Workspace; readonly onChanged: () => Promise<void> }) {
  const store = useStore();
  const ui = useUi();
  const rollback = (rel: ReleaseItem) =>
    ui.confirm({
      title: `Roll back to release #${rel.seq_num}?`,
      body: <p>Release #{rel.seq_num} becomes live again. Newer releases stay in the list, so you can roll forward later.</p>,
      confirmLabel: `Roll back to #${rel.seq_num}`,
      onConfirm: async () => {
        await store.run("Rollback failed", async () => {
          const res = await apiRequest<{ rollback?: { status: string } }>(`/v1/apps/${props.app.id}/rollback`, {
            method: "POST",
            body: JSON.stringify({ release_id: rel.id }),
          });
          return res.rollback
            ? `Rolling back to #${rel.seq_num}; it goes live once its task is running`
            : `Release #${rel.seq_num} is live again`;
        });
        await props.onChanged();
      },
    });

  return (
    <Show when={props.ws.releases.length > 0} fallback={<p class="ui-muted">No releases yet.</p>}>
      <ol class="releases" aria-label="Releases, newest first">
        <For each={props.ws.releases}>
          {(rel) => (
            <li class={`release ${rel.id === props.app.active_release_id ? "live" : ""}`}>
              <span class="release-seq">#{rel.seq_num}</span>
              <span class="release-meta">
                <span>
                  {rel.file_count} file{rel.file_count === 1 ? "" : "s"} · via {rel.actor_type}
                </span>
                <span class="ui-muted">
                  <Time iso={rel.created_at} />
                </span>
              </span>
              <Show
                when={rel.id === props.app.active_release_id}
                fallback={
                  <Button size="sm" variant="ghost" onClick={() => rollback(rel)} aria-label={`Roll back to release #${rel.seq_num}`}>
                    <RotateCcw size={14} aria-hidden="true" /> Roll back
                  </Button>
                }
              >
                <Badge tone="ok">Live</Badge>
              </Show>
            </li>
          )}
        </For>
      </ol>
    </Show>
  );
}

function LogsTab(props: { readonly ws: Workspace }) {
  const [filter, setFilter] = createSignal("");
  const [errorsOnly, setErrorsOnly] = createSignal(false);
  const shown = createMemo(() => {
    const q = filter().trim().toLowerCase();
    return props.ws.logs.filter(
      (l) =>
        (!errorsOnly() || l.event_type.includes("stderr") || l.event_type.includes("error") || l.event_type.includes("fail")) &&
        (!q || l.message.toLowerCase().includes(q) || l.event_type.toLowerCase().includes(q)),
    );
  });
  return (
    <div class="logs">
      <div class="ui-row">
        <Field label="Filter logs" hideLabel placeholder="Filter logs…" value={filter()} onChange={setFilter} class="logs-filter" />
        <label class="ui-check">
          <input type="checkbox" checked={errorsOnly()} onChange={(e) => setErrorsOnly(e.currentTarget.checked)} />
          Errors only
        </label>
        <span class="ui-muted logs-count" role="status">
          {shown().length} of {props.ws.logs.length}
        </span>
      </div>
      <div class="logs-view" tabindex="0" role="region" aria-label="Log lines, newest first">
        <Show when={shown().length > 0} fallback={<p class="ui-muted">No log lines{filter() || errorsOnly() ? " match" : " yet"}.</p>}>
          <For each={shown()}>
            {(l) => (
              <div class={`log-line ${l.event_type.includes("stderr") || l.event_type.includes("fail") ? "err" : ""}`}>
                <time class="log-time" datetime={l.created_at}>
                  {new Date(l.created_at).toLocaleTimeString()}
                </time>
                <span class="log-type">{l.event_type}</span>
                <span class="log-msg">{l.message}</span>
              </div>
            )}
          </For>
        </Show>
      </div>
    </div>
  );
}

function ConfigTab(props: { readonly app: AppSummary; readonly ws: Workspace; readonly onChanged: () => Promise<void> }) {
  const [key, setKey] = createSignal("");
  const [value, setValue] = createSignal("");
  const [keyError, setKeyError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  let valueInput: HTMLInputElement | undefined;

  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    const k = key().trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      setKeyError("Use letters, digits and underscores, like API_KEY.");
      return;
    }
    if (!value()) return;
    setKeyError("");
    setBusy(true);
    try {
      await apiRequest(`/v1/apps/${props.app.id}/secrets`, {
        method: "POST",
        body: JSON.stringify({ secrets: { [k]: value() } }),
      });
      setKey("");
      setValue("");
      notify.ok(`Saved ${k}`, "Injected at runtime and redacted from logs.");
      await props.onChanged();
    } catch (err) {
      notify.err(`Could not save ${k}`, describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="ui-stack">
      <Card title="Settings and secrets">
        <Show
          when={props.ws.env.length > 0}
          fallback={<p class="ui-muted">This app declares no <code>.env.schema</code>. Secrets you add below are still injected at runtime.</p>}
        >
          <table class="ui-table">
            <caption class="ui-sr-only">Declared settings</caption>
            <thead>
              <tr>
                <th scope="col">Key</th>
                <th scope="col">Type</th>
                <th scope="col">Value</th>
                <th scope="col">
                  <span class="ui-sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              <For each={props.ws.env}>
                {(e) => (
                  <tr>
                    <th scope="row">
                      <code>{e.key}</code>
                      <Show when={e.required}>
                        <span class="ui-muted"> · required</span>
                      </Show>
                    </th>
                    <td>
                      {e.type}
                      {e.sensitive ? " · sensitive" : ""}
                    </td>
                    <td>
                      <Show when={e.is_set} fallback={<Badge tone="warn">Missing</Badge>}>
                        {e.sensitive ? <Badge tone="ok">Set</Badge> : <code>{e.value ?? "set"}</code>}
                      </Show>
                    </td>
                    <td class="ui-cell-end">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setKey(e.key);
                          valueInput?.focus();
                        }}
                      >
                        {e.is_set ? "Change" : "Set"}
                        <span class="ui-sr-only"> {e.key}</span>
                      </Button>
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </Show>
      </Card>

      <Card title="Add or change a secret">
        <form class="secret-form" onSubmit={save} novalidate>
          <Field label="Key" placeholder="API_KEY" value={key()} onChange={setKey} error={keyError()} mono />
          <Field
            label="Value"
            type="password"
            placeholder="Never shown to agents"
            value={value()}
            onChange={setValue}
            autocomplete="new-password"
            ref={(el) => (valueInput = el)}
          />
          <Button type="submit" variant="primary" disabled={busy() || !key().trim() || !value()}>
            {busy() ? "Saving…" : "Save secret"}
          </Button>
        </form>
        <p class="ui-help">Stored in your data plane, injected at runtime, and redacted from logs. Agents never see values.</p>
      </Card>
    </div>
  );
}

function DataTab(props: { readonly app: AppSummary; readonly ws: Workspace }) {
  const download = async () => {
    try {
      const blob = await (await apiFetch(`/v1/apps/${props.app.id}/db/download`)).blob();
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = href;
      a.download = `${props.app.slug}.sqlite`;
      a.click();
      URL.revokeObjectURL(href);
    } catch (err) {
      notify.err("Download failed", describeError(err));
    }
  };
  const columns = (t: DbTableInfo) => [...new Set(t.rows.flatMap((r) => Object.keys(r)))];
  const cell = (v: unknown) => (v === null || v === undefined ? "NULL" : typeof v === "object" ? JSON.stringify(v) : String(v));

  return (
    <Show
      when={props.ws.db.initialized}
      fallback={
        <EmptyState title="No database yet">
          <p>
            {props.app.db_engine === "sqlite"
              ? "The SQLite database is created on the app's first write. Open the app and use it."
              : "This app doesn't use a database. Declare one in easier.toml to get a SQLite file that persists."}
          </p>
        </EmptyState>
      }
    >
      <div class="ui-stack">
        <div class="ui-row">
          <Button onClick={() => void download()}>
            <Download size={15} aria-hidden="true" /> Download {props.app.slug}.sqlite
          </Button>
        </div>
        <For each={props.ws.db.tables} fallback={<p class="ui-muted">The database has no tables yet.</p>}>
          {(t) => (
            <Card title={<><code>{t.name}</code> <span class="ui-muted">· {t.row_count} row{t.row_count === 1 ? "" : "s"}</span></>}>
              <Show when={t.rows.length > 0} fallback={<p class="ui-muted">Empty table.</p>}>
                <div class="ui-table-scroll" tabindex="0" role="region" aria-label={`${t.name} rows`}>
                  <table class="ui-table ui-table-data">
                    <caption class="ui-sr-only">
                      {t.name}, first {t.rows.length} of {t.row_count} rows
                    </caption>
                    <thead>
                      <tr>
                        <For each={columns(t)}>{(c) => <th scope="col">{c}</th>}</For>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={t.rows}>
                        {(row) => (
                          <tr>
                            <For each={columns(t)}>{(c) => <td>{cell(row[c])}</td>}</For>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </div>
                <Show when={t.rows.length < t.row_count}>
                  <p class="ui-help">
                    Showing the first {t.rows.length} rows. Download the file for everything.
                  </p>
                </Show>
              </Show>
            </Card>
          )}
        </For>
      </div>
    </Show>
  );
}

function JobsTab(props: { readonly app: AppSummary; readonly ws: Workspace; readonly onChanged: () => Promise<void> }) {
  const [running, setRunning] = createSignal<string | null>(null);
  const runNow = async (name: string) => {
    setRunning(name);
    try {
      const data = await apiRequest<{ status?: number; duration_ms?: number }>(
        `/v1/apps/${props.app.id}/crons/${encodeURIComponent(name)}/run`,
        { method: "POST" },
      );
      const ok = (data.status ?? 0) < 400;
      (ok ? notify.ok : notify.err)(`${name} ran`, `HTTP ${data.status} in ${data.duration_ms} ms`);
    } catch (err) {
      notify.err(`${name} failed`, describeError(err));
    } finally {
      setRunning(null);
    }
    await props.onChanged();
  };

  return (
    <div class="ui-stack">
      <Card title="Scheduled jobs">
        <Show when={props.ws.crons.length > 0} fallback={<p class="ui-muted">No <code>[[crons]]</code> in this app's easier.toml.</p>}>
          <ul class="ui-list">
            <For each={props.ws.crons}>
              {(c) => (
                <li class="ui-list-row">
                  <span class="ui-list-main">
                    <strong>{c.name}</strong>
                    <span class="ui-muted">
                      <code>{c.schedule}</code>
                      {c.timezone ? ` · ${c.timezone}` : ""} → <code>{c.path}</code>
                    </span>
                  </span>
                  <Button size="sm" onClick={() => void runNow(c.name)} disabled={running() === c.name}>
                    <Play size={14} aria-hidden="true" /> {running() === c.name ? "Running…" : "Run now"}
                    <span class="ui-sr-only"> {c.name}</span>
                  </Button>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Card>
      <Card title="Webhooks">
        <Show when={props.ws.webhooks.length > 0} fallback={<p class="ui-muted">No <code>[[webhooks]]</code> in this app's easier.toml.</p>}>
          <ul class="ui-list">
            <For each={props.ws.webhooks}>
              {(w) => (
                <li class="ui-list-row">
                  <span class="ui-list-main">
                    <code>
                      {w.methods.join(", ")} {formatAppUrl(props.app)}
                      {w.path}
                    </code>
                    <span class="ui-muted">{w.verify ? `Verified: ${w.verify.type} with ${w.verify.secret_env}` : "Not verified"}</span>
                  </span>
                  <CopyButton text={`${formatAppUrl(props.app)}${w.path}`} what="webhook URL" variant="ghost" />
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Card>
    </div>
  );
}

function SettingsTab(props: { readonly app: AppSummary }) {
  const store = useStore();
  const ui = useUi();
  const navigate = useNavigate();
  const [slug, setSlug] = createSignal(props.app.slug);
  const [error, setError] = createSignal("");
  createEffect(() => setSlug(props.app.slug));

  const rename = async (e: SubmitEvent) => {
    e.preventDefault();
    const next = slugify(slug());
    if (next.length < 3) {
      setError("Use at least 3 letters, digits or dashes.");
      return;
    }
    setError("");
    if (next !== props.app.slug) await store.renameApp(props.app, next);
  };

  return (
    <div class="ui-stack">
      <Card title="Name and address">
        <form class="ui-row ui-row-bottom" onSubmit={rename} novalidate>
          <Field
            label="App name"
            value={slug()}
            onChange={setSlug}
            error={error()}
            description="Changing it moves the app to a new address; the old one stops working."
            mono
            class="settings-slug"
          />
          <Button type="submit" disabled={slugify(slug()) === props.app.slug}>
            Rename
          </Button>
        </form>
      </Card>

      <Card title={props.app.state === "quarantined" ? "Paused" : "Pause the app"}>
        <div class="ui-row ui-row-between">
          <p class="ui-muted">
            {props.app.state === "quarantined"
              ? "Nobody can open the app until you resume it. Its data is kept."
              : "Stops serving the app to everyone, without deleting anything."}
          </p>
          <Button onClick={() => void store.togglePause(props.app)}>
            <Show when={props.app.state === "quarantined"} fallback={<><Pause size={15} aria-hidden="true" /> Pause</>}>
              <Play size={15} aria-hidden="true" /> Resume
            </Show>
          </Button>
        </div>
      </Card>

      <Show when={props.app.role === "owner"}>
        <Card title="Delete app" class="ui-card-danger">
          <div class="ui-row ui-row-between">
            <p class="ui-muted">Removes the app, its releases and its data. This can't be undone.</p>
            <Button
              variant="danger"
              onClick={() =>
                ui.confirm({
                  title: `Delete ${props.app.slug}?`,
                  body: (
                    <p>
                      The app, its releases and its data are removed, and its address stops working for everyone. This
                      can't be undone.
                    </p>
                  ),
                  confirmLabel: "Delete app",
                  destructive: true,
                  onConfirm: async () => {
                    if (await store.deleteApp(props.app)) navigate("/apps");
                  },
                })
              }
            >
              Delete app…
            </Button>
          </div>
        </Card>
      </Show>
    </div>
  );
}
