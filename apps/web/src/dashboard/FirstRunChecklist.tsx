/**
 * The first-run checklist on "My apps": deploy → share → someone else opens it, the activation funnel's milestones
 * (docs/operations/funnel.md). Shown to users with no apps yet, and to new accounts until they finish or dismiss it
 * (first-run.ts decides). Step 1 is the template gallery, so a first app is one click away; step 3 completes from
 * the IAPs' activity reports (`GET /v1/me/first-run`), polled while it's the current step.
 */
import Circle from "lucide-solid/icons/circle";
import CircleCheck from "lucide-solid/icons/circle-check";
import ExternalLink from "lucide-solid/icons/external-link";
import UserPlus from "lucide-solid/icons/user-plus";
import X from "lucide-solid/icons/x";
import { createMemo, createResource, createSignal, For, type JSX, Match, onCleanup, Show, Switch } from "solid-js";
import { apiRequest } from "../api.ts";
import { formatAppUrl } from "../apps.ts";
import { useUi } from "./Dashboard.tsx";
import {
  dismissFirstRun,
  type FirstRunInfo,
  type FirstRunStepId,
  firstRunDismissed,
  firstRunState,
  showFirstRun,
} from "./first-run.ts";
import { useStore } from "./store.ts";
import { TemplateGallery } from "./TemplateGallery.tsx";
import "./templates.css";
import { Button, CopyButton, IconButton } from "./ui.tsx";

/** IAPs report visits every minute: checking a bit more often than that is enough. */
const VIEW_POLL_MS = 20_000;

const TITLES: Readonly<Record<FirstRunStepId, string>> = {
  deploy: "Deploy an app",
  share: "Share it",
  view: "Have someone open it",
};

export function FirstRunChecklist() {
  const store = useStore();
  const ui = useUi();
  const [dismissed, setDismissed] = createSignal(firstRunDismissed());
  // Unknown until it loads (or if it fails): the checklist then shows only to users with no apps.
  const [info, { refetch }] = createResource(() =>
    apiRequest<FirstRunInfo>("/v1/me/first-run").catch((): FirstRunInfo | null => null),
  );
  /**
   * What the last check said, read without suspending: calling `info()` while it loads (first, then on every poll)
   * suspends the dashboard's Suspense, which swaps the whole dashboard out for its loading screen and back, behind an
   * open dialog too (one that then never un-hides it, #45).
   */
  const known = (): FirstRunInfo | null => (info.state === "ready" || info.state === "refreshing" ? (info.latest ?? null) : null);
  /** The first check has finished (it always does: a failed request resolves to null), so no half-known progress shows. */
  const settled = () => info.state === "ready" || info.state === "refreshing";
  const state = createMemo(() => firstRunState(store.myApps(), known()));
  const visible = () =>
    store.loaded() &&
    settled() &&
    showFirstRun({ state: state(), myAppCount: store.myApps().length, info: known(), dismissed: dismissed(), now: Date.now() });

  const timer = setInterval(() => {
    if (visible() && state().current === "view" && document.visibilityState === "visible") void refetch();
  }, VIEW_POLL_MS);
  onCleanup(() => clearInterval(timer));

  const doneCount = () => state().steps.filter((s) => s.done).length;

  return (
    <Show when={visible()}>
      <section class="ui-card firstrun" aria-labelledby="firstrun-title">
        <div class="firstrun-head">
          <div>
            <h2 class="ui-card-title" id="firstrun-title">
              Get your first app live and shared
            </h2>
            <p class="firstrun-progress">{doneCount()} of 3 done · about a minute with a template</p>
          </div>
          <IconButton
            label="Dismiss the checklist"
            onClick={() => {
              dismissFirstRun();
              setDismissed(true);
            }}
          >
            <X size={16} aria-hidden="true" />
          </IconButton>
        </div>
        <ol class="firstrun-steps">
          <For each={state().steps}>
            {(step, i) => (
              <li
                class="firstrun-step"
                classList={{ "firstrun-done": step.done, "firstrun-current": state().current === step.id }}
                aria-current={state().current === step.id ? "step" : undefined}
              >
                <span class="firstrun-mark" aria-hidden="true">
                  {step.done ? <CircleCheck size={18} /> : <Circle size={18} />}
                </span>
                <div class="firstrun-body">
                  <h3 class="firstrun-step-title">
                    {i() + 1}. {TITLES[step.id]}
                    <span class="ui-sr-only">{step.done ? " (done)" : ""}</span>
                  </h3>
                  <Show when={state().current === step.id}>
                    <StepDetail step={step.id} />
                  </Show>
                </div>
              </li>
            )}
          </For>
        </ol>
      </section>
    </Show>
  );

  function StepDetail(props: { readonly step: FirstRunStepId }): JSX.Element {
    const app = () => state().app;
    return (
      <Switch>
        <Match when={props.step === "deploy"}>
          <p class="firstrun-text">
            Pick a template: you get a private copy at its own address, only you can open it until you share it. Or bring
            your own files with <button type="button" class="firstrun-link" onClick={(e) => ui.openNewApp(e)}>New app</button>.
          </p>
          <TemplateGallery headingLevel={3} />
        </Match>
        <Match when={props.step === "share" && app()}>
          {(a) => (
            <>
              <p class="firstrun-text">
                Only you can open <strong>{a().slug}</strong> right now. Share it with a teammate by email, or with your
                whole organization.
              </p>
              <div class="firstrun-actions">
                <Button variant="primary" size="sm" onClick={(e) => ui.openShare(a(), e)}>
                  <UserPlus size={15} aria-hidden="true" /> Share it now
                </Button>
              </div>
            </>
          )}
        </Match>
        <Match when={props.step === "view" && app()}>
          {(a) => (
            <>
              <p class="firstrun-text">
                Send the link to someone you shared <strong>{a().slug}</strong> with. This step is done once someone
                other than you opens it (it can take a minute to show up here).
              </p>
              <div class="firstrun-actions">
                <CopyButton text={formatAppUrl(a())} what="link" label="Copy link" variant="primary" />
                <a class="ui-btn ui-btn-ghost ui-btn-sm" href={formatAppUrl(a())} target="_blank" rel="noreferrer">
                  <ExternalLink size={15} aria-hidden="true" /> Open app<span class="ui-sr-only"> (opens in a new tab)</span>
                </a>
              </div>
            </>
          )}
        </Match>
      </Switch>
    );
  }
}
