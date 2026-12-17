// Namespace imports on purpose: in Kobalte 0.13 `AlertDialog` is built with Object.assign on the shared dialog root,
// which turns `Dialog.Content` into an alertdialog. The modules' named exports are not affected.
import * as Dialog from "@kobalte/core/dialog";
import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { A, Navigate, Route, Router, useLocation, useNavigate, type RouteSectionProps } from "@solidjs/router";
import AppWindow from "lucide-solid/icons/app-window";
import Bell from "lucide-solid/icons/bell";
import ChartColumn from "lucide-solid/icons/chart-column";
import ChevronsUpDown from "lucide-solid/icons/chevrons-up-down";
import Cloud from "lucide-solid/icons/cloud";
import LayoutTemplate from "lucide-solid/icons/layout-template";
import LogOut from "lucide-solid/icons/log-out";
import Menu from "lucide-solid/icons/menu";
import Plug from "lucide-solid/icons/plug";
import Plus from "lucide-solid/icons/plus";
import Repeat from "lucide-solid/icons/repeat";
import Settings from "lucide-solid/icons/settings";
import Shield from "lucide-solid/icons/shield";
import Users from "lucide-solid/icons/users";
import X from "lucide-solid/icons/x";
import { createContext, createEffect, createMemo, createSignal, type JSX, on, Show, useContext } from "solid-js";
import type { AppSummary, UserSummary } from "../apps.ts";
import { AppPage } from "./AppPage.tsx";
import { AppsPage } from "./AppsPage.tsx";
import { ApprovalsPage } from "./ApprovalsPage.tsx";
import { ConnectorsPage } from "./ConnectorsPage.tsx";
import "./dashboard.css";
import { EnvironmentsPage } from "./EnvironmentsPage.tsx";
import { type GithubRepository, landingRedirect } from "./model.ts";
import { type DroppedFiles, NewAppDialog } from "./NewAppDialog.tsx";
import { OpsAbusePage } from "./OpsAbusePage.tsx";
import { createOperatorFlag, OpsFunnelPage } from "./OpsFunnelPage.tsx";
import { SettingsPage } from "./SettingsPage.tsx";
import { ShareDialog } from "./ShareDialog.tsx";
import { TemplatesPage } from "./TemplatesPage.tsx";
import { createDashboardStore, StoreContext, useStore } from "./store.ts";
import { Avatar, Button, Callout, type ConfirmRequest, createConfirm, openerOf, ToastRegion } from "./ui.tsx";

interface DashboardUi {
  readonly confirm: (request: ConfirmRequest) => void;
  /**
   * Pass the click event (or the opening element) so focus returns there when the dialog closes; `dropped`, files
   * dropped on the page, opens it with them picked.
   */
  readonly openNewApp: (from?: Event | HTMLElement, dropped?: DroppedFiles) => void;
  /** Opens New app on its GitHub tab with one of the person's connected repositories chosen (Settings → GitHub). */
  readonly openNewAppFromRepository: (repository: GithubRepository, from?: Event | HTMLElement) => void;
  /** Opens the dialog to deploy a new version of `app` (upload only); `dropped`, files dropped on its page. */
  readonly openNewVersion: (app: AppSummary, from?: Event | HTMLElement, dropped?: DroppedFiles) => void;
  /**
   * How many times New app has been opened. A page drop read in the background compares it before opening the dialog:
   * once the dialog was opened since (and files maybe picked or dropped there), the late read is stale.
   */
  readonly newAppOpenings: () => number;
  readonly openShare: (app: AppSummary, from?: Event | HTMLElement) => void;
  /** Closes the app-wide dialogs (on navigation: a confirmation must not outlive the page it was asked on). */
  readonly closeDialogs: () => void;
  /** Whether the operator pages are shown (`is_operator` of /v1/me). */
  readonly isOperator: () => boolean;
}

const UiContext = createContext<DashboardUi>();

export function useUi(): DashboardUi {
  const ui = useContext(UiContext);
  if (!ui) throw new Error("useUi outside the dashboard");
  return ui;
}

export function Dashboard(props: {
  readonly user: UserSummary;
  readonly onSignedOut: () => void;
  /** Dev only: sign in as another seeded user. */
  readonly onSwitchUser?: (email: string) => void;
}) {
  const store = createDashboardStore(props.user, { onSignedOut: props.onSignedOut });
  const confirm = createConfirm();
  const [newAppOpen, setNewAppOpen] = createSignal(false);
  const [newAppDropped, setNewAppDropped] = createSignal<DroppedFiles | null>(null);
  const [newAppRepository, setNewAppRepository] = createSignal<GithubRepository | null>(null);
  /** The app New app deploys a new version of (by id: it follows the live app), or null for a new app. */
  const [newAppTargetId, setNewAppTargetId] = createSignal<string | null>(null);
  // The share dialog stays mounted and closes (rather than unmounting), so focus returns to the button that opened
  // it; it follows the live app because grants change while it is open.
  const [sharingId, setSharingId] = createSignal<string | null>(null);
  const [shareOpen, setShareOpen] = createSignal(false);
  let shareOpener: HTMLElement | null = null;
  let newAppOpener: HTMLElement | null = null;
  let newAppOpenings = 0;
  // The last known app while the dialog is open, should it disappear (deleted) meanwhile: the dialog doesn't turn into New app.
  const newAppTarget = createMemo<AppSummary | null>((prev) => {
    const id = newAppTargetId();
    return id ? (store.appById(id) ?? (prev?.id === id ? prev : null)) : null;
  }, null);
  const sharingApp = () => {
    const id = sharingId();
    return id ? store.appById(id) : null;
  };

  const ui: DashboardUi = {
    confirm: confirm.confirm,
    isOperator: createOperatorFlag(),
    openNewApp: (from, dropped) => {
      newAppOpenings++;
      newAppOpener = openerOf(from);
      setNewAppTargetId(null);
      setNewAppDropped(dropped ?? null);
      setNewAppRepository(null);
      setNewAppOpen(true);
    },
    openNewAppFromRepository: (repository, from) => {
      newAppOpenings++;
      newAppOpener = openerOf(from);
      setNewAppTargetId(null);
      setNewAppDropped(null);
      setNewAppRepository(repository);
      setNewAppOpen(true);
    },
    openNewVersion: (app, from, dropped) => {
      newAppOpenings++;
      newAppOpener = openerOf(from);
      setNewAppTargetId(app.id);
      setNewAppDropped(dropped ?? null);
      setNewAppRepository(null);
      setNewAppOpen(true);
    },
    newAppOpenings: () => newAppOpenings,
    openShare: (app, from) => {
      shareOpener = openerOf(from);
      setSharingId(app.id);
      setShareOpen(true);
    },
    closeDialogs: () => {
      confirm.close();
      setShareOpen(false);
      setNewAppOpen(false);
    },
  };

  // Dialogs render inside the router (they navigate), next to the page.
  const Shell = (routeProps: RouteSectionProps) => (
    <>
      <ShellLayout onSwitchUser={props.onSwitchUser}>{routeProps.children}</ShellLayout>
      <NewAppDialog
        open={newAppOpen()}
        onOpenChange={setNewAppOpen}
        returnFocusTo={() => newAppOpener}
        dropped={newAppDropped()}
        repository={newAppRepository()}
        target={newAppTarget()}
      />
      <Show when={sharingApp()}>
        {(app) => <ShareDialog app={app()} open={shareOpen()} onOpenChange={setShareOpen} returnFocusTo={() => shareOpener} />}
      </Show>
      {confirm.view()}
      <ToastRegion />
    </>
  );

  return (
    <StoreContext.Provider value={store}>
      <UiContext.Provider value={ui}>
        <Router root={Shell}>
          <Route path="/" component={() => <Navigate href={landingRedirect(window.location.search)} />} />
          <Route path="/apps" component={() => <AppsPage scope="mine" />} />
          <Route path="/apps/:id" component={AppPage} />
          <Route path="/shared" component={() => <AppsPage scope="shared" />} />
          <Route path="/templates" component={TemplatesPage} />
          <Route path="/approvals" component={ApprovalsPage} />
          <Route path="/connectors" component={ConnectorsPage} />
          <Route path="/environments" component={EnvironmentsPage} />
          <Route path="/settings" component={SettingsPage} />
          <Route path="/ops/funnel" component={OpsFunnelPage} />
          <Route path="/ops/abuse" component={OpsAbusePage} />
          <Route path="*" component={NotFound} />
        </Router>
      </UiContext.Provider>
    </StoreContext.Provider>
  );
}

function NotFound() {
  return (
    <div class="ui-page">
      <h1 class="ui-page-title" tabindex="-1" data-page-title>
        Page not found
      </h1>
      <p class="ui-page-desc">
        <A href="/apps" class="ui-inline-link">Go to your apps</A>
      </p>
    </div>
  );
}

function ShellLayout(props: { readonly children?: JSX.Element; readonly onSwitchUser?: (email: string) => void }) {
  const store = useStore();
  const ui = useUi();
  const location = useLocation();
  const [drawerOpen, setDrawerOpen] = createSignal(false);
  let main: HTMLElement | undefined;

  // On navigation: close the drawer and any open dialog, scroll up, and move focus to the new page's heading so
  // screen-reader and keyboard users land on the new content. Not on the first page (or its `/` → `/apps` redirect):
  // there the skip link stays first in the tab order.
  let previous: string | null = null;
  createEffect(
    on(
      () => location.pathname,
      (path) => {
        const prev = previous;
        previous = path;
        const moveFocus = prev !== null && prev !== "/";
        setDrawerOpen(false);
        if (prev !== null) ui.closeDialogs();
        if (moveFocus) {
          main?.scrollTo?.({ top: 0 });
          window.scrollTo?.({ top: 0 });
        }
        requestAnimationFrame(() => {
          const title = main?.querySelector<HTMLElement>("[data-page-title]");
          if (moveFocus) title?.focus({ preventScroll: true });
          document.title = title?.textContent ? `${title.textContent} · easier.sh` : "easier.sh";
        });
      },
    ),
  );

  return (
    <div class="dash">
      <a href="#main" class="ui-skip">
        Skip to content
      </a>
      <aside class="dash-side" aria-label="Sidebar">
        <SideContent onSwitchUser={props.onSwitchUser} />
      </aside>

      <header class="dash-mobilebar">
        <A href="/apps" class="dash-logo">
          <span class="dash-logo-mark" aria-hidden="true" />
          easier.sh
        </A>
        <Dialog.Root open={drawerOpen()} onOpenChange={setDrawerOpen}>
          <Dialog.Trigger class="ui-icon-btn ui-btn-ghost" aria-label="Open navigation">
            <Menu size={20} aria-hidden="true" />
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Overlay class="ui-overlay" />
            <Dialog.Content class="dash-drawer" aria-label="Navigation">
              <Dialog.Title class="ui-sr-only">Navigation</Dialog.Title>
              <Dialog.CloseButton class="ui-icon-btn ui-btn-ghost dash-drawer-close" aria-label="Close navigation">
                <X size={20} aria-hidden="true" />
              </Dialog.CloseButton>
              <SideContent onSwitchUser={props.onSwitchUser} />
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      </header>

      <main id="main" class="dash-main" ref={main} tabindex="-1">
        <Show when={store.offline()}>
          {(msg) => (
            <Callout tone="err" role="alert" title="Can't reach Easier right now" actions={<Button size="sm" onClick={() => void store.refresh()}>Retry</Button>}>
              {msg()} Showing the last data we loaded.
            </Callout>
          )}
        </Show>
        {props.children}
      </main>
    </div>
  );
}

function NavLink(props: { readonly href: string; readonly icon: JSX.Element; readonly label: string; readonly count?: number; readonly alert?: boolean; readonly end?: boolean }) {
  return (
    <A href={props.href} class="dash-nav-item" activeClass="active" end={props.end}>
      <span class="dash-nav-icon" aria-hidden="true">
        {props.icon}
      </span>
      <span class="dash-nav-label">{props.label}</span>
      <Show when={props.count !== undefined && (props.count > 0 || !props.alert)}>
        <span class={`dash-nav-count ${props.alert ? "alert" : ""}`}>
          {props.count}
          <span class="ui-sr-only">{props.alert ? " pending" : " apps"}</span>
        </span>
      </Show>
    </A>
  );
}

function SideContent(props: { readonly onSwitchUser?: (email: string) => void }) {
  const store = useStore();
  const ui = useUi();
  return (
    <div class="dash-side-inner">
      <A href="/apps" class="dash-logo">
        <span class="dash-logo-mark" aria-hidden="true" />
        easier.sh
      </A>
      <Button variant="primary" class="dash-new" onClick={ui.openNewApp}>
        <Plus size={16} aria-hidden="true" />
        New app
      </Button>
      <nav aria-label="Main" class="dash-nav">
        <div class="dash-nav-group" id="nav-apps">
          Apps
        </div>
        <ul aria-labelledby="nav-apps">
          <li>
            <NavLink href="/apps" icon={<AppWindow size={16} />} label="My apps" count={store.myApps().length} />
          </li>
          <li>
            <NavLink href="/shared" icon={<Users size={16} />} label="Shared with me" count={store.sharedApps().length} />
          </li>
          <li>
            <NavLink href="/templates" icon={<LayoutTemplate size={16} />} label="Templates" />
          </li>
          <li>
            <NavLink href="/approvals" icon={<Bell size={16} />} label="Approvals" count={store.approvals().length} alert />
          </li>
        </ul>
        <div class="dash-nav-group" id="nav-workspace">
          Workspace
        </div>
        <ul aria-labelledby="nav-workspace">
          <li>
            <NavLink href="/connectors" icon={<Plug size={16} />} label="Connectors" />
          </li>
          <li>
            <NavLink href="/environments" icon={<Cloud size={16} />} label="AWS environments" />
          </li>
          <li>
            <NavLink href="/settings" icon={<Settings size={16} />} label="Settings" />
          </li>
        </ul>
        <Show when={ui.isOperator()}>
          <div class="dash-nav-group" id="nav-operators">
            Operators
          </div>
          <ul aria-labelledby="nav-operators">
            <li>
              <NavLink href="/ops/funnel" icon={<ChartColumn size={16} />} label="Activation funnel" />
            </li>
            <li>
              <NavLink href="/ops/abuse" icon={<Shield size={16} />} label="Trust & safety" />
            </li>
          </ul>
        </Show>
      </nav>
      <AccountMenu onSwitchUser={props.onSwitchUser} />
    </div>
  );
}

function AccountMenu(props: { readonly onSwitchUser?: (email: string) => void }) {
  const store = useStore();
  const ui = useUi();
  const navigate = useNavigate();
  const other = () => (store.user().email === "alice@acme.com" ? "bob@acme.com" : "alice@acme.com");
  return (
    <DropdownMenu placement="top-start" gutter={6} modal={false}>
      <DropdownMenu.Trigger class="dash-account">
        <span class="ui-sr-only">Account menu: </span>
        <Avatar email={store.user().email} />
        <span class="dash-account-text">
          <span class="dash-account-email">{store.user().email}</span>
          <span class="dash-account-org">{store.user().org_domain}</span>
        </span>
        <ChevronsUpDown size={14} aria-hidden="true" class="dash-account-chev" />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content class="ui-menu">
          <DropdownMenu.Item class="ui-menu-item" onSelect={() => navigate("/settings")}>
            <Settings size={15} aria-hidden="true" /> Settings
          </DropdownMenu.Item>
          <Show when={props.onSwitchUser}>
            <DropdownMenu.Item class="ui-menu-item" onSelect={() => props.onSwitchUser?.(other())}>
              <Repeat size={15} aria-hidden="true" /> Switch to {other()} <span class="ui-kbd">dev</span>
            </DropdownMenu.Item>
          </Show>
          <DropdownMenu.Separator class="ui-menu-sep" />
          <DropdownMenu.Item class="ui-menu-item" onSelect={() => void store.signOut()}>
            <LogOut size={15} aria-hidden="true" /> Sign out
          </DropdownMenu.Item>
          <DropdownMenu.Item
            class="ui-menu-item ui-menu-danger"
            onSelect={() =>
              ui.confirm({
                title: "Sign out everywhere?",
                body: (
                  <p>
                    Ends every browser and app session and revokes every CLI token. Agent tokens keep working; revoke
                    them in <strong>Settings</strong>.
                  </p>
                ),
                confirmLabel: "Sign out everywhere",
                destructive: true,
                onConfirm: () => store.signOutEverywhere(false),
              })
            }
          >
            <LogOut size={15} aria-hidden="true" /> Sign out everywhere…
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu>
  );
}
