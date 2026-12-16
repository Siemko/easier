import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { SegmentedControl } from "@kobalte/core/segmented-control";
import { A, useNavigate } from "@solidjs/router";
import Copy from "lucide-solid/icons/copy";
import Ellipsis from "lucide-solid/icons/ellipsis";
import ExternalLink from "lucide-solid/icons/external-link";
import FolderUp from "lucide-solid/icons/folder-up";
import Pause from "lucide-solid/icons/pause";
import Play from "lucide-solid/icons/play";
import Plus from "lucide-solid/icons/plus";
import Search from "lucide-solid/icons/search";
import Settings2 from "lucide-solid/icons/settings-2";
import Trash2 from "lucide-solid/icons/trash";
import Upload from "lucide-solid/icons/upload";
import UserPlus from "lucide-solid/icons/user-plus";
import Users from "lucide-solid/icons/users";
import { createMemo, createSignal, For, Show } from "solid-js";
import { formatAppUrl, type AppSummary } from "../apps.ts";
import { useUi } from "./Dashboard.tsx";
import { FirstRunChecklist } from "./FirstRunChecklist.tsx";
import { PageDrop } from "./PageDrop.tsx";
import { accessLabel, appStatus, canManage, filterApps, runtimeLabel, type StatusFilter } from "./model.ts";
import { describeApproval, useStore } from "./store.ts";
import { Avatar, Badge, Button, Callout, CodeLine, copyToClipboard, EmptyState, PageHeader, Spinner, StatusDot, Time } from "./ui.tsx";

const FILTERS: readonly { readonly value: StatusFilter; readonly label: string }[] = [
  { value: "all", label: "All" },
  { value: "live", label: "Live" },
  { value: "sleeping", label: "Asleep" },
  { value: "paused", label: "Paused" },
];

export function AppsPage(props: { readonly scope: "mine" | "shared" }) {
  const store = useStore();
  const ui = useUi();
  const [query, setQuery] = createSignal("");
  const [status, setStatus] = createSignal<StatusFilter>("all");

  const base = () => (props.scope === "mine" ? store.myApps() : store.sharedApps());
  const visible = createMemo(() => filterApps(base(), query(), status()));
  const filtering = () => query().trim() !== "" || status() !== "all";

  return (
    <div class="ui-page">
      <PageHeader
        title={props.scope === "mine" ? "My apps" : "Shared with me"}
        description={
          props.scope === "mine"
            ? "Apps you own. Drop a folder or a .zip anywhere on this page to deploy it; new apps are private until you share them."
            : "Apps teammates shared with you or with your organization."
        }
        actions={
          <Show when={props.scope === "mine"}>
            <Button variant="primary" onClick={ui.openNewApp}>
              <Plus size={16} aria-hidden="true" /> New app
            </Button>
          </Show>
        }
      />

      <Show when={props.scope === "mine"}>
        <PageDrop
          title="Drop to deploy"
          help="A folder, a .zip or an .html file. You'll name it next, and it stays private."
          onDropped={(dropped) => ui.openNewApp(undefined, dropped)}
        />
      </Show>

      <Show when={props.scope === "mine" && store.approvals().length > 0}>
        <Callout
          tone="pink"
          title={`${store.approvals().length} request${store.approvals().length === 1 ? "" : "s"} waiting for you`}
          actions={
            <A href="/approvals" class="ui-btn ui-btn-secondary ui-btn-sm">
              Review
            </A>
          }
        >
          {describeApproval(store.approvals()[0]!)}
          {store.approvals().length > 1 ? ` and ${store.approvals().length - 1} more` : ""}.
        </Callout>
      </Show>

      <Show when={props.scope === "mine"}>
        <FirstRunChecklist />
      </Show>

      <Show when={store.loaded()} fallback={<Spinner label="Loading apps" />}>
        <Show when={base().length > 0} fallback={<AppsEmpty scope={props.scope} />}>
          <div class="apps-toolbar" role="search">
            <div class="apps-search">
              <Search size={15} aria-hidden="true" class="apps-search-icon" />
              <label for="apps-filter" class="ui-sr-only">
                Filter apps by name, address or owner
              </label>
              <input
                id="apps-filter"
                class="ui-input"
                type="search"
                placeholder="Filter apps…"
                value={query()}
                onInput={(e) => setQuery(e.currentTarget.value)}
              />
            </div>
            <SegmentedControl class="ui-seg" value={status()} onChange={(v) => setStatus(v as StatusFilter)}>
              <SegmentedControl.Label class="ui-sr-only">Status</SegmentedControl.Label>
              <SegmentedControl.Indicator class="ui-seg-indicator" />
              <div role="presentation" class="ui-seg-items">
                <For each={FILTERS}>
                  {(f) => (
                    <SegmentedControl.Item value={f.value} class="ui-seg-item">
                      <SegmentedControl.ItemInput class="ui-seg-input" />
                      <SegmentedControl.ItemLabel class="ui-seg-label">{f.label}</SegmentedControl.ItemLabel>
                    </SegmentedControl.Item>
                  )}
                </For>
              </div>
            </SegmentedControl>
          </div>

          <p class="ui-sr-only" role="status">
            {filtering() ? `${visible().length} of ${base().length} apps shown` : ""}
          </p>

          <Show
            when={visible().length > 0}
            fallback={
              <EmptyState title="No apps match">
                <Button
                  variant="ghost"
                  onClick={() => {
                    setQuery("");
                    setStatus("all");
                  }}
                >
                  Clear filters
                </Button>
              </EmptyState>
            }
          >
            <div class="apps-table" role="table" aria-label={props.scope === "mine" ? "My apps" : "Apps shared with me"}>
              <div class="apps-row apps-head" role="row">
                <span role="columnheader">App</span>
                <span role="columnheader">Status</span>
                <span role="columnheader">Access</span>
                <span role="columnheader">{props.scope === "mine" ? "Runtime" : "Owner"}</span>
                <span role="columnheader">
                  <span class="ui-sr-only">Actions</span>
                </span>
              </div>
              <For each={visible()}>{(app) => <AppRow app={app} scope={props.scope} />}</For>
            </div>
          </Show>
        </Show>
      </Show>
    </div>
  );
}

function AppRow(props: { readonly app: AppSummary; readonly scope: "mine" | "shared" }) {
  const store = useStore();
  const ui = useUi();
  const navigate = useNavigate();
  const build = () => store.builds()[props.app.id];
  const status = () => appStatus(props.app);
  const url = () => formatAppUrl(props.app);

  return (
    <div class="apps-row" role="row">
      <div role="cell" class="apps-cell-name">
        <A href={`/apps/${props.app.id}`} class="apps-name">
          {props.app.slug}
        </A>
        <a href={url()} target="_blank" rel="noreferrer" class="apps-url">
          {url().replace(/^https?:\/\//, "")}
          <ExternalLink size={12} aria-hidden="true" />
          <span class="ui-sr-only"> (opens in a new tab)</span>
        </a>
        <Show when={props.app.is_preview || props.app.preview_of}>
          <span class="preview-of">
            <Show
              when={props.app.preview_of}
              fallback={<Badge title="A pull request's preview. It follows the sharing of the app it previews.">Preview</Badge>}
            >
              {(parent) => (
                <Badge title={`A pull request's preview. It follows ${parent().slug}'s sharing.`}>Preview of {parent().slug}</Badge>
              )}
            </Show>
          </span>
        </Show>
      </div>
      <div role="cell" class="apps-cell-status">
        <Show
          when={build()}
          fallback={
            <>
              <StatusDot tone={status().tone} label={status().label} />
              <Show when={status().hint}>
                <span class="apps-status-hint">{status().hint}</span>
              </Show>
            </>
          }
        >
          {(b) => <StatusDot tone="warn" pulse label={`${b().status === "deploying" ? "Deploying" : "Building"} #${b().seq}`} />}
        </Show>
      </div>
      <div role="cell">
        <Badge tone={props.app.visibility === "public" ? "pink" : "muted"}>{accessLabel(props.app)}</Badge>
      </div>
      <div role="cell" class="apps-cell-meta">
        <Show when={props.scope === "mine"} fallback={<span class="apps-owner"><Avatar email={props.app.owner_email} size="sm" />{props.app.owner_email}</span>}>
          <span class="apps-meta-line">{runtimeLabel(props.app)}</span>
        </Show>
        {/* An app with nothing deployed says so in its status. */}
        <Show when={props.app.last_deployed_at}>
          {(at) => (
            <span class="apps-meta-line apps-deployed">
              Deployed <Time iso={at()} />
            </span>
          )}
        </Show>
      </div>
      <div role="cell" class="apps-cell-actions">
        <Show when={canManage(props.app)}>
          <Button size="sm" variant="ghost" onClick={(e) => ui.openShare(props.app, e)} aria-label={`Share ${props.app.slug}`}>
            <UserPlus size={15} aria-hidden="true" />
            <span class="apps-share-text">Share</span>
          </Button>
        </Show>
        <DropdownMenu placement="bottom-end" gutter={4} modal={false}>
          <DropdownMenu.Trigger class="ui-icon-btn ui-btn-ghost" aria-label={`More actions for ${props.app.slug}`}>
            <Ellipsis size={18} aria-hidden="true" />
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content class="ui-menu">
              <DropdownMenu.Item class="ui-menu-item" onSelect={() => window.open(url(), "_blank", "noopener")}>
                <ExternalLink size={15} aria-hidden="true" /> Open app
              </DropdownMenu.Item>
              <DropdownMenu.Item class="ui-menu-item" onSelect={() => copyToClipboard(url(), "link")}>
                <Copy size={15} aria-hidden="true" /> Copy link
              </DropdownMenu.Item>
              <Show when={canManage(props.app) && !props.app.is_preview}>
                <DropdownMenu.Item class="ui-menu-item" onSelect={() => ui.openNewVersion(props.app)}>
                  <Upload size={15} aria-hidden="true" /> Deploy new version…
                </DropdownMenu.Item>
              </Show>
              <DropdownMenu.Item class="ui-menu-item" onSelect={() => navigate(`/apps/${props.app.id}`)}>
                <Settings2 size={15} aria-hidden="true" /> {canManage(props.app) ? "Manage" : "Details"}
              </DropdownMenu.Item>
              <Show when={canManage(props.app)}>
                <DropdownMenu.Item class="ui-menu-item" onSelect={() => void store.togglePause(props.app)}>
                  <Show when={props.app.state === "quarantined"} fallback={<><Pause size={15} aria-hidden="true" /> Pause</>}>
                    <Play size={15} aria-hidden="true" /> Resume
                  </Show>
                </DropdownMenu.Item>
              </Show>
              <Show when={props.app.role === "owner"}>
                <DropdownMenu.Separator class="ui-menu-sep" />
                <DropdownMenu.Item
                  class="ui-menu-item ui-menu-danger"
                  onSelect={() => {
                    const target = { id: props.app.id, slug: props.app.slug, url: url() };
                    ui.confirm({
                      title: `Delete ${target.slug}?`,
                      body: (
                        <p>
                          The app, its releases and its data are removed, and <strong>{target.url}</strong> stops
                          working for everyone. This can't be undone.
                        </p>
                      ),
                      confirmLabel: "Delete app",
                      destructive: true,
                      onConfirm: async () => {
                        await store.deleteApp(target);
                      },
                    });
                  }}
                >
                  <Trash2 size={15} aria-hidden="true" /> Delete…
                </DropdownMenu.Item>
              </Show>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu>
      </div>
    </div>
  );
}

function AppsEmpty(props: { readonly scope: "mine" | "shared" }) {
  const ui = useUi();
  const store = useStore();
  return (
    <Show
      when={props.scope === "mine"}
      fallback={
        <EmptyState
          icon={<Users size={28} />}
          title="Nothing shared with you yet"
          actions={
            <A href="/apps" class="ui-btn ui-btn-ghost ui-btn-md">
              Go to my apps
            </A>
          }
        >
          <p>
            When someone shares an app with you, or with everyone at {store.user().org_domain}, it shows up here. Waiting
            for one? Send them the email you sign in with:
          </p>
          <CodeLine code={store.user().email} what="your email" />
        </EmptyState>
      }
    >
      <EmptyState
        icon={<FolderUp size={28} />}
        title="Deploy your first app"
        actions={
          <Button variant="primary" onClick={ui.openNewApp}>
            <Plus size={16} aria-hidden="true" /> New app
          </Button>
        }
      >
        <p>
          Drag a folder, a .zip or an .html file onto this page, or choose one with <strong>New app</strong>. It gets
          its own link and stays private until you share it.
        </p>
        <p>Or deploy a GitHub repo, or ship from your terminal or AI agent:</p>
        <CodeLine code="easier deploy" what="deploy command" />
      </EmptyState>
    </Show>
  );
}
