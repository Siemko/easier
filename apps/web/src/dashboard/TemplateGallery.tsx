/**
 * Starter templates as cards: one click deploys a private copy into a new app (`POST /v1/templates/:id/deploy`).
 * Used by the Templates page and inside the first-run checklist. Styles: templates.css.
 */
import { createResource, createSignal, For, Show } from "solid-js";
import { apiRequest, describeError } from "../api.ts";
import type { AppSummary } from "../apps.ts";
import { type TemplateSummary, templateRuntimeLabel } from "./first-run.ts";
import { useStore } from "./store.ts";
import "./templates.css";
import { Button, Callout, Spinner } from "./ui.tsx";

export function TemplateGallery(props: {
  /** After a deploy started: the new app (its toast says when it's live). */
  readonly onDeployed?: (app: AppSummary) => void;
  /** Heading level of the cards' titles (h2 on a page, h3 inside a section). */
  readonly headingLevel?: 2 | 3;
}) {
  const store = useStore();
  const [templates, { refetch }] = createResource(async () => (await apiRequest<{ templates: TemplateSummary[] }>("/v1/templates")).templates);
  /**
   * The templates once loaded, read without suspending: the spinner below shows while they load. Calling `templates()`
   * while it loads would suspend the dashboard's Suspense instead (the whole dashboard swapped out for its loading
   * screen and back, behind an open dialog too, which then never un-hides it, #45).
   */
  const loaded = () => (templates.state === "ready" ? templates.latest : undefined);
  const [busy, setBusy] = createSignal<string | null>(null);

  const deploy = async (t: TemplateSummary) => {
    if (busy()) return;
    setBusy(t.id);
    try {
      const app = await store.deployTemplate(t.id, t.name);
      if (app) props.onDeployed?.(app);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Show
      when={!templates.error || templates.loading}
      fallback={
        <Callout tone="err" title="Couldn't load the templates" actions={<Button size="sm" onClick={() => void refetch()}>Retry</Button>}>
          {describeError(templates.error)}
        </Callout>
      }
    >
      <Show when={loaded()} fallback={<Spinner label="Loading templates" />}>
        {(list) => (
          <ul class="tpl-grid" aria-label="Templates">
            <For each={list()}>
              {(t) => {
                const titleId = `tpl-${t.id}-title`;
                return (
                  <li class="tpl-card" classList={{ "tpl-card-off": !t.available }} aria-labelledby={titleId}>
                    <div class="tpl-card-text">
                      {props.headingLevel === 3 ? (
                        <h3 class="tpl-title" id={titleId}>{t.name}</h3>
                      ) : (
                        <h2 class="tpl-title" id={titleId}>{t.name}</h2>
                      )}
                      <p class="tpl-summary">{t.summary}</p>
                      <p class="tpl-meta">{t.available ? templateRuntimeLabel(t) : t.unavailable_reason}</p>
                    </div>
                    <Button
                      variant={t.runtime === "static" ? "primary" : "secondary"}
                      size="sm"
                      disabled={!t.available || busy() !== null}
                      aria-label={`${busy() === t.id ? "Deploying" : "Deploy"} ${t.name}`}
                      onClick={() => void deploy(t)}
                    >
                      {busy() === t.id ? "Deploying…" : "Deploy"}
                    </Button>
                  </li>
                );
              }}
            </For>
          </ul>
        )}
      </Show>
    </Show>
  );
}
