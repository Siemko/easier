import { Switch } from "@kobalte/core/switch";
import { Tabs } from "@kobalte/core/tabs";
import { A, useNavigate, useParams, useSearchParams } from "@solidjs/router";
import ChevronRight from "lucide-solid/icons/chevron-right";
import Download from "lucide-solid/icons/download";
import ExternalLink from "lucide-solid/icons/external-link";
import Pause from "lucide-solid/icons/pause";
import Play from "lucide-solid/icons/play";
import RotateCcw from "lucide-solid/icons/rotate-ccw";
import SearchX from "lucide-solid/icons/search-x";
import Upload from "lucide-solid/icons/upload";
import UserPlus from "lucide-solid/icons/user-plus";
import { batch, createEffect, createMemo, createSignal, For, Index, on, onCleanup, Show } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { ApiError, apiFetch, apiRequest, describeError } from "../api.ts";
import { containerBanner, formatAppUrl, type AppSummary, type ContainerRuntimeState } from "../apps.ts";
import { useUi } from "./Dashboard.tsx";
import { AppGithubCard, GithubDeployNotice } from "./GithubPanel.tsx";
import {
  accessLabel,
  type AppTab,
  appStatus,
  canManage,
  containerStateHint,
  type CronRun,
  cronRunStatus,
  cronRunSummary,
  cronRunTime,
  type CronScheduleState,
  cronScheduleBadge,
  parseAppTab,
  peopleSummary,
  runtimeLabel,
  slugify,
} from "./model.ts";
import { PageDrop } from "./PageDrop.tsx";
import { useStore } from "./store.ts";
import {
  Badge,
  Button,
  Callout,
  Card,
  CopyButton,
  EmptyState,
  Field,
  LoadPanel,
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

/** A table as the Data tab shows it: its columns, and each row's cells as text (rows have no identity of their own). */
interface DbTableView {
  readonly name: string;
  readonly row_count: number;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

function tableView(t: DbTableInfo): DbTableView {
  const columns = [...new Set(t.rows.flatMap((r) => Object.keys(r)))];
  const cell = (v: unknown) => (v === null || v === undefined ? "NULL" : typeof v === "object" ? JSON.stringify(v) : String(v));
  return { name: t.name, row_count: t.row_count, columns, rows: t.rows.map((r) => columns.map((c) => cell(r[c]))) };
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
  /** Its EventBridge schedule, when crons run on schedule here (null or absent: only "Run now" runs it). */
  readonly scheduling?: CronScheduleState | null;
  readonly last_run?: CronRun | null;
  /** Newest first, scheduled runs and "Run now" alike; missed and failed ones included. */
  readonly recent_runs?: readonly CronRun[];
}

/** The app's detail requests; each panel shows its own load error. */
type Source = "status" | "logs" | "db";

interface Workspace {
  readonly releases: readonly ReleaseItem[];
  readonly env: readonly EnvEntry[];
  /** The live release has a `.env.schema` (without one, `env` lists only config values, and every other key is a secret). */
  readonly envSchema: boolean;
  readonly webhooks: readonly WebhookItem[];
  readonly crons: readonly CronItem[];
  /** "enabled": crons run on their schedules; "disabled": only with "Run now" (null until known). */
  readonly cronScheduling: "enabled" | "disabled" | null;
  readonly build: WorkspaceBuild | null;
  readonly runtimeError: string | null;
  readonly container: ContainerRuntimeState | null;
  readonly logs: readonly LogItem[];
  readonly db: { readonly initialized: boolean; readonly tables: readonly DbTableView[] };
  /** Whether each source loaded at least once (until then its panel shows no data, not empty data). */
  readonly loaded: Readonly<Record<Source, boolean>>;
  /** The last request's error, per source (null once it succeeds again). */
  readonly errors: Readonly<Record<Source, string | null>>;
}

/** A fresh one per workspace: the store updates its arrays and objects in place. */
const emptyWorkspace = (): Workspace => ({
  releases: [],
  env: [],
  envSchema: false,
  webhooks: [],
  crons: [],
  cronScheduling: null,
  build: null,
  runtimeError: null,
  container: null,
  logs: [],
  db: { initialized: false, tables: [] },
  loaded: { status: false, logs: false, db: false },
  errors: { status: null, logs: null, db: null },
});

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

  // Keyed by id: another app (Back, a link) gets a fresh workspace (its own drafts, confirmations and requests), while
  // data refreshes of the same app keep it, since the store keeps each app's identity.
  return (
    <Show
      when={app() ? params.id : null}
      keyed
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
      {(id) => {
        // The last known app while it disappears (deleted), until the Show above swaps in the fallback.
        const current = createMemo<AppSummary>((prev) => store.appById(id) ?? prev, store.appById(id)!);
        return <AppWorkspace app={current()} />;
      }}
    </Show>
  );
}

/** A failed request's message for its panel; null for a 401, which signs out (see App.tsx) instead. */
function loadError(result: PromiseSettledResult<unknown>): string | null {
  if (result.status === "fulfilled") return null;
  if (result.reason instanceof ApiError && result.reason.status === 401) return null;
  return describeError(result.reason);
}

function AppWorkspace(props: { readonly app: AppSummary }) {
  const store = useStore();
  const ui = useUi();
  const [search, setSearch] = useSearchParams<{ tab?: string }>();
  const manage = () => canManage(props.app);
  /** A new version can be uploaded here: by its owner or an editor, and not to a PR's preview (pushes deploy those). */
  const canUpload = () => manage() && !props.app.is_preview;
  const tab = () => (manage() ? parseAppTab(search.tab) : "overview");
  // Reconciled like the store's apps: a refresh keeps rows (releases, logs, tables) and their focus in place. `ws()` is
  // null until the first load.
  const [state, setState] = createStore<{ -readonly [K in keyof Workspace]: Workspace[K] }>(emptyWorkspace());
  const [ready, setReady] = createSignal(false);
  const ws = (): Workspace | null => (ready() ? state : null);

  const load = async () => {
    const id = props.app.id;
    const [status, logs, db] = await Promise.allSettled([
      apiRequest<{
        releases?: ReleaseItem[];
        env_schema?: { has_schema?: boolean; entries: EnvEntry[] };
        webhooks?: WebhookItem[];
        crons?: CronItem[];
        cron_scheduling?: "enabled" | "disabled";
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
    const next: Workspace = {
      releases: s?.releases ?? prev?.releases ?? [],
      env: s?.env_schema?.entries ?? prev?.env ?? [],
      envSchema: s?.env_schema ? s.env_schema.has_schema !== false : (prev?.envSchema ?? false),
      webhooks: s?.webhooks ?? prev?.webhooks ?? [],
      crons: s?.crons ?? prev?.crons ?? [],
      cronScheduling: s ? (s.cron_scheduling ?? null) : (prev?.cronScheduling ?? null),
      build: s ? (s.build ?? null) : (prev?.build ?? null),
      runtimeError: s ? (s.runtime_sync?.error ?? null) : (prev?.runtimeError ?? null),
      container: s ? (s.runtime ?? null) : (prev?.container ?? null),
      logs: logs.status === "fulfilled" ? (logs.value.logs ?? []) : (prev?.logs ?? []),
      db:
        db.status === "fulfilled"
          ? { initialized: db.value.initialized, tables: (db.value.tables ?? []).map(tableView) }
          : (prev?.db ?? { initialized: false, tables: [] }),
      loaded: {
        status: status.status === "fulfilled" || !!prev?.loaded.status,
        logs: logs.status === "fulfilled" || !!prev?.loaded.logs,
        db: db.status === "fulfilled" || !!prev?.loaded.db,
      },
      errors: { status: loadError(status), logs: loadError(logs), db: loadError(db) },
    };
    // Each list is reconciled by what identifies its items, so a row (its DOM node, its focus) stays with the item it
    // shows when items are added, removed or reordered. A table's rows have no identity: they match by position.
    batch(() => {
      setState("releases", reconcile(next.releases, { key: "id" }));
      setState("logs", reconcile(next.logs, { key: "id" }));
      setState("env", reconcile(next.env, { key: "key" }));
      setState("webhooks", reconcile(next.webhooks, { key: "path" }));
      setState("crons", reconcile(next.crons, { key: "name" }));
      setState("db", reconcile(next.db, { key: "name" }));
      setState("build", reconcile(next.build, { key: null }));
      setState("container", reconcile(next.container, { key: null }));
      setState("envSchema", next.envSchema);
      setState("runtimeError", next.runtimeError);
      setState("cronScheduling", next.cronScheduling);
      setState("loaded", reconcile(next.loaded));
      setState("errors", reconcile(next.errors));
      setReady(true);
    });
  };

  // Loads when the workspace opens (it is keyed by app id) and polls; never resets what is on screen.
  createEffect(
    on(manage, (canManageApp) => {
      if (!canManageApp) return;
      void load();
      const timer = setInterval(() => {
        if (document.visibilityState === "visible") void load();
      }, 3000);
      onCleanup(() => clearInterval(timer));
    }),
  );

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
            <Show when={!pendingBuild() && status().hint}>
              <span class="apps-status-hint">{status().hint}</span>
            </Show>
            <a href={url()} target="_blank" rel="noreferrer" class="app-head-url">
              {url().replace(/^https?:\/\//, "")}
              <ExternalLink size={13} aria-hidden="true" />
              <span class="ui-sr-only"> (opens in a new tab)</span>
            </a>
            <Show
              when={props.app.preview_of}
              fallback={
                <Show when={props.app.is_preview}>
                  <Badge>Preview</Badge>
                </Show>
              }
            >
              {(parent) => (
                <Show when={store.appById(parent().id)} fallback={<Badge>Preview of {parent().slug}</Badge>}>
                  <A href={`/apps/${parent().id}`} class="ui-badge ui-badge-muted preview-of-link">
                    Preview of {parent().slug}
                  </A>
                </Show>
              )}
            </Show>
          </span>
        }
        actions={
          <>
            <a href={url()} target="_blank" rel="noreferrer" class="ui-btn ui-btn-secondary ui-btn-md">
              Open <ExternalLink size={14} aria-hidden="true" />
              <span class="ui-sr-only"> {props.app.slug} in a new tab</span>
            </a>
            <Show when={canUpload()}>
              <Button onClick={(e) => ui.openNewVersion(props.app, e)}>
                <Upload size={16} aria-hidden="true" /> Deploy new version
              </Button>
            </Show>
            <Show when={manage()}>
              <Button variant="primary" onClick={(e) => ui.openShare(props.app, e)}>
                <UserPlus size={16} aria-hidden="true" /> Share
              </Button>
            </Show>
          </>
        }
      />

      <Show when={canUpload()}>
        <PageDrop
          title={`Drop to update ${props.app.slug}`}
          help="A folder, a .zip or an .html file. It goes live in place of the current version; sharing and data stay."
          onDropped={(dropped) => ui.openNewVersion(props.app, undefined, dropped)}
        />
      </Show>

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
                    <Show when={value === "releases" && ws()?.loaded.status}>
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
                  <LoadPanel what="the app's details" error={w().errors.status} loaded={w().loaded.status} onRetry={load}>
                    <OverviewTab app={props.app} ws={w()} liveSeq={liveRelease()?.seq_num ?? null} onRetry={load} />
                  </LoadPanel>
                </Tabs.Content>
                <Tabs.Content value="releases" class="ui-tab-panel">
                  <LoadPanel what="releases" error={w().errors.status} loaded={w().loaded.status} onRetry={load}>
                    <ReleasesTab app={props.app} ws={w()} onChanged={load} />
                  </LoadPanel>
                </Tabs.Content>
                <Tabs.Content value="logs" class="ui-tab-panel">
                  <LoadPanel what="logs" error={w().errors.logs} loaded={w().loaded.logs} onRetry={load}>
                    <LogsTab ws={w()} />
                  </LoadPanel>
                </Tabs.Content>
                <Tabs.Content value="config" class="ui-tab-panel">
                  <LoadPanel what="settings" error={w().errors.status} loaded={w().loaded.status} onRetry={load}>
                    <ConfigTab app={props.app} ws={w()} onChanged={load} />
                  </LoadPanel>
                </Tabs.Content>
                <Tabs.Content value="data" class="ui-tab-panel">
                  <LoadPanel what="the database" error={w().errors.db} loaded={w().loaded.db} onRetry={load}>
                    <DataTab app={props.app} ws={w()} />
                  </LoadPanel>
                </Tabs.Content>
                <Tabs.Content value="jobs" class="ui-tab-panel">
                  <LoadPanel what="jobs and webhooks" error={w().errors.status} loaded={w().loaded.status} onRetry={load}>
                    <JobsTab app={props.app} ws={w()} onChanged={load} />
                  </LoadPanel>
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

function OverviewTab(props: {
  readonly app: AppSummary;
  readonly ws: Workspace;
  readonly liveSeq: number | null;
  readonly onRetry: () => Promise<void>;
}) {
  const ui = useUi();
  const store = useStore();
  const missing = () => props.ws.env.filter((e) => e.required && !e.is_set);
  /** Its first release is being built: the header says so, and it isn't "nothing online" for long. */
  const firstBuildRunning = () => {
    const status = props.ws.build?.status;
    return status === "queued" || status === "building" || status === "deploying";
  };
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
          hint={
            props.ws.container
              ? [containerStateHint(props.ws.container.state), props.app.always_on ? "kept awake" : ""]
                  .filter(Boolean)
                  .join(" · ")
              : props.app.runtime_tier === "static" || !props.app.runtime_tier
                ? "Static files — always ready, nothing to wake up"
                : undefined
          }
        />
      </div>

      <GithubDeployNotice
        app={props.app}
        unlinked={
          <Show when={!props.app.active_release_id && !props.app.is_preview && !firstBuildRunning()}>
            <Callout
              tone="pink"
              title="Nothing is online yet"
              actions={
                <Button size="sm" onClick={(e) => ui.openNewVersion(props.app, e)}>
                  <Upload size={14} aria-hidden="true" /> Deploy files
                </Button>
              }
            >
              <p>
                {props.app.slug} has its address, but no files to serve: anyone opening it sees nothing of yours. Deploy a
                folder, a .zip or an .html file (or drop one on this page), or deploy from your terminal or AI agent.
              </p>
            </Callout>
          </Show>
        }
      />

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
        <LoadPanel what="recent activity" error={props.ws.errors.logs} loaded={props.ws.loaded.logs} onRetry={props.onRetry}>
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
        </LoadPanel>
      </Card>

      <Card title="People with access" actions={<Button size="sm" variant="ghost" onClick={(e) => ui.openShare(props.app, e)}>Manage</Button>}>
        <p class="ui-muted">{peopleSummary(props.app, store.user().email)}</p>
      </Card>
    </div>
  );
}

/** Where a release came from, in plain words (its `actor_type`). */
function releaseSource(actorType: string): string {
  switch (actorType) {
    case "human":
      return "uploaded by a person (dashboard or CLI)";
    case "agent":
      return "deployed by an AI agent";
    case "git":
      return "from a GitHub push";
    default:
      return `via ${actorType}`;
  }
}

function ReleasesTab(props: { readonly app: AppSummary; readonly ws: Workspace; readonly onChanged: () => Promise<void> }) {
  const store = useStore();
  const ui = useUi();
  const rollback = (rel: ReleaseItem) => {
    // What the dialog asks about, fixed when it opens.
    const appId = props.app.id;
    const release = { id: rel.id, seq_num: rel.seq_num };
    ui.confirm({
      title: `Roll back to release #${release.seq_num}?`,
      body: <p>Release #{release.seq_num} becomes live again. Newer releases stay in the list, so you can roll forward later.</p>,
      confirmLabel: `Roll back to #${release.seq_num}`,
      onConfirm: async () => {
        await store.run("Rollback failed", async () => {
          const res = await apiRequest<{ rollback?: { status: string } }>(`/v1/apps/${appId}/rollback`, {
            method: "POST",
            body: JSON.stringify({ release_id: release.id }),
          });
          return res.rollback
            ? `Rolling back to #${release.seq_num}; it goes live once it has started`
            : `Release #${release.seq_num} is live again`;
        });
        await props.onChanged();
      },
    });
  };

  return (
    <Show when={props.ws.releases.length > 0} fallback={<p class="ui-muted">No releases yet.</p>}>
      <ol class="releases" aria-label="Releases, newest first">
        <For each={props.ws.releases}>
          {(rel) => (
            <li class={`release ${rel.id === props.app.active_release_id ? "live" : ""}`}>
              <span class="release-seq">#{rel.seq_num}</span>
              <span class="release-meta">
                <span>
                  {rel.file_count} file{rel.file_count === 1 ? "" : "s"} · {releaseSource(rel.actor_type)}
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
      <p class="ui-help">Each app keeps its last 10 releases; older ones are removed and can't be rolled back to.</p>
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
  /**
   * The key typed is one `.env.schema` declares non-sensitive: a setting, saved as config (its value shown here, and
   * agents may change it). Never as a secret: a secret of the same name wins at runtime, so the app would use a value
   * this page doesn't show, and an agent's later change to the setting would do nothing.
   */
  const plain = () => {
    // Without a schema the server counts every key as a secret, even one listed here from an earlier config value.
    if (!props.ws.envSchema) return false;
    const declared = props.ws.env.find((e) => e.key === key().trim());
    return !!declared && !declared.sensitive;
  };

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
    const setting = plain();
    try {
      if (setting) {
        await apiRequest(`/v1/apps/${props.app.id}/config`, {
          method: "PUT",
          body: JSON.stringify({ vars: { [k]: value() } }),
        });
      } else {
        await apiRequest(`/v1/apps/${props.app.id}/secrets`, {
          method: "POST",
          body: JSON.stringify({ secrets: { [k]: value() } }),
        });
      }
      setKey("");
      setValue("");
      if (setting) notify.ok(`Saved ${k}`, "The app picks it up within moments; no deploy needed.");
      else notify.ok(`Saved ${k}`, "Injected at runtime and redacted from logs.");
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
                          // A setting's value is shown, so it starts from the current one; a secret's never is.
                          setValue(plain() ? (e.value ?? "") : "");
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

      <Card title={plain() ? "Change a setting" : "Add or change a secret"}>
        <form class="secret-form" onSubmit={save} novalidate>
          <Field label="Key" placeholder="API_KEY" value={key()} onChange={setKey} error={keyError()} mono />
          <Field
            label="Value"
            type={plain() ? "text" : "password"}
            placeholder={plain() ? undefined : "Never shown to agents"}
            value={value()}
            onChange={setValue}
            autocomplete={plain() ? "off" : "new-password"}
            ref={(el) => (valueInput = el)}
          />
          <Button type="submit" variant="primary" disabled={busy() || !key().trim() || !value()}>
            {busy() ? "Saving…" : plain() ? "Save setting" : "Save secret"}
          </Button>
        </form>
        <p class="ui-help">
          <Show
            when={plain()}
            fallback="Given to the app when it runs and hidden in its logs. Once saved, a value is never shown again, to you or to agents."
          >
            <code>{key().trim()}</code> isn't a secret: the app's <code>.env.schema</code> says so. Its value is shown
            here, agents can change it too, and the app picks a change up within moments, without a deploy.
          </Show>
        </p>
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
                        <For each={t.columns}>{(c) => <th scope="col">{c}</th>}</For>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={t.rows}>
                        {(row) => (
                          <tr>
                            <Index each={row}>{(cell) => <td>{cell()}</td>}</Index>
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
          <Show when={props.ws.cronScheduling === "disabled"}>
            <p class="ui-muted cron-note">Crons don't run on a schedule in this environment yet; run them with Run now.</p>
          </Show>
          <ul class="ui-list">
            <For each={props.ws.crons}>
              {(c) => (
                <li class="ui-list-row cron-row">
                  <span class="ui-list-main">
                    <span class="cron-head">
                      <strong>{c.name}</strong>
                      <Show when={c.scheduling}>
                        {(sched) => {
                          const badge = () => cronScheduleBadge(sched());
                          return (
                            <Badge tone={badge().tone} title={badge().detail ?? undefined}>
                              {badge().label}
                            </Badge>
                          );
                        }}
                      </Show>
                    </span>
                    <span class="ui-muted">
                      <code>{c.schedule}</code>
                      {c.timezone ? ` · ${c.timezone}` : ""} → <code>{c.path}</code>
                    </span>
                    <Show when={c.scheduling && cronScheduleBadge(c.scheduling).detail}>
                      {(detail) => <span class={c.scheduling?.state === "error" ? "cron-error" : "ui-muted"}>{detail()}</span>}
                    </Show>
                    <CronLastRun run={c.last_run ?? null} />
                    <Show when={(c.recent_runs?.length ?? 0) > 1}>
                      <details class="ui-details">
                        <summary>
                          Recent runs ({c.recent_runs!.length})<span class="ui-sr-only"> of {c.name}</span>
                        </summary>
                        <ul class="cron-runs">
                          <For each={c.recent_runs}>
                            {(run) => (
                              <li>
                                <StatusDot tone={cronRunStatus(run).tone} label={cronRunStatus(run).label} />
                                <Time iso={cronRunTime(run)} />
                                <span class="ui-muted">{cronRunSummary(run)}</span>
                                <Show when={run.detail}>
                                  <span class="ui-muted cron-detail">{run.detail}</span>
                                </Show>
                              </li>
                            )}
                          </For>
                        </ul>
                      </details>
                    </Show>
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

/** A cron's last run in one line: how it went, when, and why when it didn't. */
function CronLastRun(props: { readonly run: CronRun | null }) {
  return (
    <Show when={props.run} fallback={<span class="ui-muted">No runs yet.</span>}>
      {(run) => (
        <span class="cron-last">
          <span class="ui-muted">Last run</span>
          <StatusDot tone={cronRunStatus(run()).tone} label={cronRunStatus(run()).label} />
          <Time iso={cronRunTime(run())} />
          <span class="ui-muted">{cronRunSummary(run())}</span>
          <Show when={run().status !== "succeeded" && run().detail}>
            <span class="ui-muted cron-detail">{run().detail}</span>
          </Show>
        </span>
      )}
    </Show>
  );
}

/** The owner's always-on switch: shows the asked-for state while the request runs, then the app's. */
function AlwaysOnSwitch(props: { readonly app: AppSummary }) {
  const store = useStore();
  const [pending, setPending] = createSignal<boolean | null>(null);
  const checked = () => pending() ?? !!props.app.always_on;
  // Not disabled while the request runs (that would drop keyboard focus): a second flip waits for the answer.
  const change = async (on: boolean) => {
    if (pending() !== null) return;
    setPending(on);
    try {
      await store.setAlwaysOn(props.app, on);
    } finally {
      setPending(null);
    }
  };
  return (
    <Switch class="ui-switch" checked={checked()} onChange={(on) => void change(on)}>
      <span class="ui-switch-text">
        <Switch.Label class="ui-switch-label">Keep this app awake</Switch.Label>
        <Switch.Description class="ui-switch-desc">
          It never sleeps, and counts toward your plan's database apps awake at once. Off, it sleeps after an hour without visits and
          wakes on the next one.
        </Switch.Description>
      </span>
      <Switch.Input class="ui-switch-input" />
      <Switch.Control class="ui-switch-control">
        <Switch.Thumb class="ui-switch-thumb" />
      </Switch.Control>
    </Switch>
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
      <AppGithubCard app={props.app} />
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

      <Show when={props.app.runtime_tier === "container"}>
        <Card title="Sleep">
          <Show
            when={props.app.role === "owner"}
            fallback={
              <p class="ui-muted">
                {props.app.always_on
                  ? "The owner keeps this app awake: it never sleeps."
                  : "It sleeps after an hour without visits and wakes on the next one. Only the owner can keep it awake."}
              </p>
            }
          >
            <AlwaysOnSwitch app={props.app} />
          </Show>
        </Card>
      </Show>

      <Card title={props.app.state === "quarantined" ? "Paused" : "Pause the app"}>
        <div class="ui-row ui-row-between">
          <p class="ui-muted">
            {props.app.operator_quarantined
              ? `This app was paused by an Easier operator${props.app.quarantine_reason ? ` (${props.app.quarantine_reason})` : ""} and cannot be resumed here.`
              : props.app.state === "quarantined"
                ? "Nobody can open the app until you resume it. Its data is kept."
                : "Stops serving the app to everyone, without deleting anything."}
          </p>
          <Button disabled={Boolean(props.app.operator_quarantined)} onClick={() => void store.togglePause(props.app)}>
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
              onClick={() => {
                // The app the dialog names, fixed when it opens (not whatever page is showing when it is confirmed).
                const target = { id: props.app.id, slug: props.app.slug };
                ui.confirm({
                  title: `Delete ${target.slug}?`,
                  body: (
                    <p>
                      The app, its releases and its data are removed, and its address stops working for everyone. This
                      can't be undone.
                    </p>
                  ),
                  confirmLabel: "Delete app",
                  destructive: true,
                  onConfirm: async () => {
                    if (await store.deleteApp(target)) navigate("/apps");
                  },
                });
              }}
            >
              Delete app…
            </Button>
          </div>
        </Card>
      </Show>
    </div>
  );
}
