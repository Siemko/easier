import { type Accessor, createEffect, createSignal, For, type JSX, on, Show } from "solid-js";
import { ApiError, apiRequest, describeError } from "../api.ts";
import {
  channelRows,
  conversion,
  countWithPercent,
  day7,
  type FunnelReport,
  type FunnelTally,
  p50p90,
} from "./funnel.ts";
import { Callout, Card, LoadPanel, PageHeader, SelectField } from "./ui.tsx";

/** Whether the signed-in person may read the operator reports (`is_operator` of /v1/me): shows the nav entry. */
export function createOperatorFlag(): Accessor<boolean> {
  const [isOperator, setIsOperator] = createSignal(false);
  void apiRequest<{ is_operator?: boolean }>("/v1/me")
    .then((me) => setIsOperator(me.is_operator === true))
    .catch(() => {});
  return isOperator;
}

type Weeks = "4" | "8" | "12" | "26";
const WEEK_OPTIONS: readonly { value: Weeks; label: string }[] = [
  { value: "4", label: "Last 4 weeks" },
  { value: "8", label: "Last 8 weeks" },
  { value: "12", label: "Last 12 weeks" },
  { value: "26", label: "Last 26 weeks" },
];

/** A table that scrolls sideways on narrow screens, reachable by keyboard; `name` is its accessible name. */
function FunnelTable(props: { readonly name: string; readonly head: readonly string[]; readonly children: JSX.Element }) {
  return (
    <div class="ui-table-scroll" tabindex="0" role="region" aria-label={`${props.name} (scrolls sideways)`}>
      <table class="ui-table">
        <caption class="ui-sr-only">{props.name}</caption>
        <thead>
          <tr>
            <For each={props.head}>{(h) => <th scope="col">{h}</th>}</For>
          </tr>
        </thead>
        <tbody>{props.children}</tbody>
      </table>
    </div>
  );
}

const urlCells = (t: FunnelTally) => (
  <>
    <td>{p50p90(t.sharedUrl.fromDeployStart)}</td>
    <td>{p50p90(t.sharedUrl.fromSignup)}</td>
  </>
);

/** The activation funnel for operators (GET /v1/ops/funnel): the same tables as scripts/ops/funnel.ts, no names. */
export function OpsFunnelPage() {
  const [weeks, setWeeks] = createSignal<Weeks>("8");
  const [report, setReport] = createSignal<FunnelReport | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [forbidden, setForbidden] = createSignal(false);

  const load = async () => {
    try {
      setReport(await apiRequest<FunnelReport>(`/v1/ops/funnel?weeks=${weeks()}`));
      setError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) setForbidden(true);
      else setError(describeError(err));
    }
  };
  createEffect(on(weeks, () => void load()));

  return (
    <div class="ui-page">
      <PageHeader
        title="Activation funnel"
        description="Sign-up → first deploy → first share → first viewer visit → active on day 7, from the control plane's own records. Counts only."
        actions={
          <Show when={!forbidden()}>
            <SelectField label="Weeks" value={weeks()} onChange={setWeeks} options={WEEK_OPTIONS} />
          </Show>
        }
      />
      <Show
        when={!forbidden()}
        fallback={
          <Callout tone="info" role="status" title="Operators only">
            <p>This page is for the people who run this Easier deployment.</p>
          </Callout>
        }
      >
        <LoadPanel what="the funnel" error={error()} loaded={report() !== null} onRetry={load}>
          <Show when={report()}>
            {(r) => (
              <div class="ui-stack">
                <p class="ui-muted">
                  As of {new Date(r().asOf).toUTCString()}: complete weeks from {r().from.slice(0, 10)} to{" "}
                  {r().to.slice(0, 10)} (Monday to Monday, UTC). {r().excludedAccounts}{" "}
                  {r().excludedAccounts === 1 ? "account" : "accounts"} excluded (the smoke test, service accounts,
                  operators). Times are median / 90th percentile.
                </p>

                <Card title="Week by week">
                  <p class="ui-muted">Each person's first, counted in the week it happened. Day 7: people whose day-7 window closed that week.</p>
                  <FunnelTable
                    name="Week by week"
                    head={["Week", "Sign-ups", "First deploys", "First shares", "First viewer visits", "Active on day 7", "Shared URLs", "Deploy start → URL", "Sign-up → URL"]}
                  >
                    <For each={r().weekly}>
                      {(w) => (
                        <tr>
                          <th scope="row">{w.week}</th>
                          <td>{w.signups}</td>
                          <td>{w.deployed}</td>
                          <td>{w.shared}</td>
                          <td>{w.viewerVisited}</td>
                          <td>{day7(w)}</td>
                          <td>{w.sharedUrl.fromSignup.n}</td>
                          {urlCells(w)}
                        </tr>
                      )}
                    </For>
                  </FunnelTable>
                </Card>

                <Card title="By sign-up cohort">
                  <p class="ui-muted">The people who signed up each week, and how far they got so far. Recent cohorts are still maturing.</p>
                  <FunnelTable
                    name="By sign-up cohort"
                    head={["Cohort", "Sign-ups", "Deployed", "Shared", "Viewer visit", "Deploy → share", "Share → view", "Active on day 7", "Day 7 pending", "Deploy start → URL", "Sign-up → URL"]}
                  >
                    <For each={r().cohorts}>
                      {(c) => (
                        <tr>
                          <th scope="row">{c.week}</th>
                          <td>{c.signups}</td>
                          <td>{countWithPercent(c.deployed, c.signups)}</td>
                          <td>{countWithPercent(c.shared, c.signups)}</td>
                          <td>{countWithPercent(c.viewerVisited, c.signups)}</td>
                          <td>{conversion(c.conversions.deployToShare)}</td>
                          <td>{conversion(c.conversions.shareToView)}</td>
                          <td>{day7(c)}</td>
                          <td>{c.day7Pending}</td>
                          {urlCells(c)}
                        </tr>
                      )}
                    </For>
                  </FunnelTable>
                </Card>

                <Card title="By channel of the first deploy">
                  <p class="ui-muted">All the cohorts above, by how each person first deployed.</p>
                  <FunnelTable
                    name="By channel of the first deploy"
                    head={["Channel", "People", "Deployed", "Shared", "Viewer visit", "Active on day 7", "Deploy start → URL", "Sign-up → URL"]}
                  >
                    <For each={channelRows(r().totals)}>
                      {([label, t]) => (
                        <tr>
                          <th scope="row">{label}</th>
                          <td>{t.signups}</td>
                          <td>{countWithPercent(t.deployed, t.signups)}</td>
                          <td>{countWithPercent(t.shared, t.signups)}</td>
                          <td>{countWithPercent(t.viewerVisited, t.signups)}</td>
                          <td>{day7(t)}</td>
                          {urlCells(t)}
                        </tr>
                      )}
                    </For>
                  </FunnelTable>
                </Card>
              </div>
            )}
          </Show>
        </LoadPanel>
      </Show>
    </div>
  );
}
