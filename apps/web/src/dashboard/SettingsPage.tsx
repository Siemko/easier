import Bot from "lucide-solid/icons/bot";
import ExternalLink from "lucide-solid/icons/external-link";
import Terminal from "lucide-solid/icons/terminal";
import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { useUi } from "./Dashboard.tsx";
import { GithubCard } from "./GithubPanel.tsx";
import {
  billingStatusText,
  canManageBilling,
  canUpgrade,
  groupUsage,
  notIncluded,
  planStatusBadge,
  PRO_PRICES,
  proLimitsText,
  type UsageLimit,
  type UsageReport,
  usageAdvice,
  usageAmount,
  usageParts,
  usageTone,
  VAT_NOTE,
} from "./model.ts";
import { type IssuedToken, type TokenSummary, useStore } from "./store.ts";
import {
  Badge,
  Button,
  Callout,
  Card,
  CodeLine,
  InfoTip,
  Modal,
  PageHeader,
  SelectField,
  Spinner,
  StatusDot,
  Time,
} from "./ui.tsx";

const KIND_LABEL: Record<TokenSummary["kind"], string> = { session: "Browser", cli: "CLI", agent: "Agent" };

/** One limit: its name (and what it counts, behind ⓘ), how much is used of how much, and what to do once reached. */
function UsageTile(props: { readonly limit: UsageLimit; readonly plan: string }) {
  const id = () => `usage-${props.limit.name}`;
  const parts = () => usageParts(props.limit);
  const tone = () => usageTone(props.limit);
  return (
    <li class={`usage-tile usage-tile-${tone()}`}>
      <div class="usage-tile-head">
        <span id={id()} class="usage-tile-label">
          {props.limit.label}
        </span>
        <Show when={props.limit.note}>{(note) => <InfoTip label={`About ${props.limit.label}`}>{note()}</InfoTip>}</Show>
      </div>
      <Show
        when={!notIncluded(props.limit)}
        fallback={<p class="usage-tile-value usage-tile-value-none">Not on the {props.plan} plan</p>}
      >
        <p class="usage-tile-value" aria-hidden="true">
          <strong>{parts().used}</strong> <span>/ {parts().max}</span>
        </p>
      </Show>
      <div
        class={`usage-bar usage-bar-${tone()}`}
        role="meter"
        aria-labelledby={id()}
        aria-valuemin={0}
        aria-valuemax={props.limit.max}
        aria-valuenow={Math.min(props.limit.used, props.limit.max)}
        aria-valuetext={usageAmount(props.limit)}
      >
        <span
          style={{
            width: `${props.limit.max > 0 ? Math.min(100, (props.limit.used / props.limit.max) * 100) : props.limit.used > 0 ? 100 : 0}%`,
          }}
        />
      </div>
      <Show when={usageAdvice(props.limit)}>
        {(advice) => (
          <p class="usage-reached">
            <StatusDot tone="err" label="Limit reached." /> {advice()}
          </p>
        )}
      </Show>
    </li>
  );
}

export function SettingsPage() {
  const store = useStore();
  const ui = useUi();
  const [tokens, setTokens] = createSignal<readonly TokenSummary[] | null>(null);
  const [agentDays, setAgentDays] = createSignal<"7" | "30" | "90" | "365">("90");
  const [issued, setIssued] = createSignal<IssuedToken | null>(null);

  const [usage, setUsage] = createSignal<UsageReport | null>(null);
  const [billingBusy, setBillingBusy] = createSignal(false);
  const load = async () => setTokens((await store.listTokens()) ?? tokens() ?? []);
  const loadUsage = async () => setUsage((await store.getUsage()) ?? usage());
  // Back from Polar's checkout: the plan changes once Polar confirms the payment (its webhook, usually seconds), so
  // the card checks again every few seconds for two minutes. The upgrade buttons stay disabled meanwhile (a second
  // checkout would be a second subscription).
  const [fromCheckout] = createSignal(new URLSearchParams(window.location.search).get("checkout") === "success");
  const [polling, setPolling] = createSignal(false);
  let checkoutPoll: ReturnType<typeof setInterval> | undefined;
  const stopPolling = () => {
    clearInterval(checkoutPoll);
    setPolling(false);
  };
  onMount(() => {
    void load();
    void loadUsage();
    if (fromCheckout()) {
      const until = Date.now() + 2 * 60_000;
      setPolling(true);
      checkoutPoll = setInterval(() => {
        // Done once usage has loaded and no longer offers the upgrade (the webhook landed: Pro, active), not while it's
        // still loading, or after two minutes. A re-upgrade during an ended subscription's grace is already on Pro, so
        // the plan alone can't tell.
        if ((usage() && !canUpgrade(usage()!)) || Date.now() > until) stopPolling();
        else void loadUsage();
      }, 3_000);
    }
    if (window.location.hash === "#plan") document.getElementById("plan")?.scrollIntoView();
  });
  onCleanup(stopPolling);
  const billingAction = async (action: () => Promise<boolean>) => {
    setBillingBusy(true);
    // On success the page leaves for Polar; the button stays busy until it does.
    if (!(await action())) setBillingBusy(false);
  };

  const create = async (kind: "cli" | "agent") => {
    const t = await store.createToken(kind, Number(agentDays()));
    if (t) {
      setIssued(t);
      void load();
    }
  };

  return (
    <div class="ui-page">
      <PageHeader title="Settings" description={`Signed in as ${store.user().email}.`} />

      <section id="plan" class="ui-card plan-card" aria-labelledby="plan-title">
        <Show when={usage()} fallback={<Spinner label="Loading your plan" />}>
          {(report) => (
            <>
              <div class="plan-head">
                <div class="plan-current">
                  <h2 id="plan-title" class="plan-eyebrow">
                    Your plan
                  </h2>
                  <p class="plan-name">
                    <span class="ui-sr-only">You're on the </span>
                    <strong>{report().plan.name}</strong>
                    <span class="ui-sr-only"> plan.</span>
                    <Show when={planStatusBadge(report())}>{(badge) => <Badge tone={badge().tone}>{badge().label}</Badge>}</Show>
                  </p>
                  <Show
                    when={billingStatusText(report())}
                    fallback={
                      <Show when={canUpgrade(report())}>
                        <p class="plan-meta">Pro has room for the tools your team uses every day.</p>
                      </Show>
                    }
                  >
                    {(text) => <p class="plan-meta">{text()}</p>}
                  </Show>
                  <Show
                    when={report().upgrade_plan !== "pro" && report().billing?.status !== "past_due" && report().upgrade_url}
                  >
                    {(url) => (
                      <p class="plan-meta">
                        Need more? <a href={url()}>Request a higher limit</a> (a public GitHub issue: no email needed).
                      </p>
                    )}
                  </Show>
                </div>
                <Show when={canManageBilling(report())}>
                  <div class="plan-manage">
                    <Button disabled={billingBusy()} onClick={() => void billingAction(store.openBillingPortal)}>
                      Manage billing <ExternalLink size={14} aria-hidden="true" />
                    </Button>
                    <span class="ui-help">Invoices, payment method and canceling, at Polar.</span>
                  </div>
                </Show>
              </div>
              <Show when={fromCheckout() && canUpgrade(report())}>
                <Callout tone="info" role="status" title="Thanks for upgrading">
                  <p>Your plan changes to Pro here as soon as Polar confirms the payment, usually within a minute.</p>
                </Callout>
              </Show>
              <Show when={report().billing?.status === "past_due"}>
                <Callout
                  tone="err"
                  title="A payment failed"
                  actions={
                    <Button size="sm" variant="primary" disabled={billingBusy()} onClick={() => void billingAction(store.openBillingPortal)}>
                      Update payment method
                    </Button>
                  }
                >
                  <p>
                    {report().billing?.grace_until
                      ? `If it isn't paid by ${new Date(report().billing!.grace_until!).toLocaleDateString(undefined, { dateStyle: "long" })}, Free limits apply`
                      : "If it isn't paid soon, Free limits apply"}
                    : apps over them can't be deployed until you remove some, and nothing is deleted.
                  </p>
                </Callout>
              </Show>
              <Show when={canUpgrade(report())}>
                <div class="plan-offer">
                  <div class="plan-offer-text">
                    <p class="plan-offer-price">
                      <strong>Pro</strong> <span class="plan-offer-amount">{PRO_PRICES.month}</span> a month
                      <Show when={report().billing?.intervals.includes("year")}>
                        <span class="ui-muted"> or {PRO_PRICES.year} a year</span>
                      </Show>
                    </p>
                    <Show when={report().billing?.pro}>{(pro) => <p class="ui-muted">{proLimitsText(pro().limits)}</p>}</Show>
                    <p class="ui-help">Payments by Polar. {VAT_NOTE} Cancel any time.</p>
                  </div>
                  <div class="plan-offer-actions">
                    <Show when={report().billing?.intervals.includes("year")}>
                      <Button
                        disabled={billingBusy() || polling()}
                        onClick={() => void billingAction(() => store.startCheckout("year"))}
                      >
                        Upgrade yearly ({PRO_PRICES.year} a year)
                      </Button>
                    </Show>
                    <Button
                      variant="primary"
                      disabled={billingBusy() || polling()}
                      onClick={() => void billingAction(() => store.startCheckout("month"))}
                    >
                      Upgrade to Pro
                    </Button>
                  </div>
                </div>
              </Show>
            </>
          )}
        </Show>
      </section>

      <Card
        id="usage"
        title="Usage"
        actions={
          <Button size="sm" variant="ghost" onClick={() => void loadUsage()}>
            Refresh<span class="ui-sr-only"> usage</span>
          </Button>
        }
      >
        <Show when={usage()} fallback={<Spinner label="Loading usage" />}>
          {(report) => (
            <>
              <p class="ui-muted">
                Limits count everything your apps use, whoever deploys them (you, a teammate, an agent or GitHub).
              </p>
              <For each={groupUsage(report().limits)}>
                {(group, i) => (
                  <div class="usage-group" role="group" aria-labelledby={`usage-group-${i()}`}>
                    <h3 id={`usage-group-${i()}`} class="usage-group-title">
                      {group.title}
                    </h3>
                    <ul class="usage-tiles">
                      <For each={group.limits}>{(limit) => <UsageTile limit={limit} plan={report().plan.name} />}</For>
                    </ul>
                  </div>
                )}
              </For>
            </>
          )}
        </Show>
      </Card>

      <Show when={store.publicSharing() && !store.publicSharing()!.allowed}>
        <section class="ui-card" aria-labelledby="public-sharing-title">
          <div class="settings-row">
            <div class="settings-row-text">
              <h2 id="public-sharing-title" class="ui-card-title">
                Public sharing
              </h2>
              <p class="ui-muted">
                {store.publicSharing()?.requested_at
                  ? "Your review request is in the operator queue. You can still share apps with specific people by email."
                  : "New accounts need a quick operator review before making apps public (or org-wide on consumer email domains). You can share apps with specific people by email meanwhile."}
              </p>
            </div>
            <Show when={!store.publicSharing()?.requested_at} fallback={<Badge tone="muted">Review pending</Badge>}>
              <Button onClick={() => void store.requestPublicSharingReview()}>Request review</Button>
            </Show>
          </div>
        </section>
      </Show>

      <GithubCard />

      <Card title="Access tokens" actions={<Button size="sm" variant="ghost" onClick={() => void load()}>Refresh<span class="ui-sr-only"> tokens</span></Button>}>
        <div class="token-kinds">
          <div class="token-kind">
            <h3 class="token-kind-title">
              <Terminal size={16} aria-hidden="true" /> CLI token
            </h3>
            <p class="ui-muted">
              Acts as you in the <code>easier</code> CLI. Expires after 90 days without use.
            </p>
            <div class="ui-row token-kind-actions">
              <Button onClick={() => void create("cli")}>Create CLI token</Button>
            </div>
          </div>
          <div class="token-kind">
            <h3 class="token-kind-title">
              <Bot size={16} aria-hidden="true" /> Agent token
            </h3>
            <p class="ui-muted">
              For MCP clients and CI. Agents can deploy, but sharing changes wait for your approval; they can't set
              secrets or delete apps.
            </p>
            <div class="ui-row ui-row-bottom token-kind-actions">
              <SelectField
                label="Expires after"
                value={agentDays()}
                onChange={setAgentDays}
                options={[
                  { value: "7", label: "7 days" },
                  { value: "30", label: "30 days" },
                  { value: "90", label: "90 days" },
                  { value: "365", label: "1 year" },
                ]}
              />
              <Button onClick={() => void create("agent")}>Create agent token</Button>
            </div>
          </div>
        </div>

        <h3 class="token-list-title">Active sessions and tokens</h3>
        <Show when={tokens()} fallback={<Spinner label="Loading tokens" />}>
          {(list) => (
            <Show when={list().length > 0} fallback={<p class="ui-muted">No active tokens.</p>}>
              <div class="ui-table-scroll">
                <table class="ui-table ui-table-stack">
                  <caption class="ui-sr-only">Active sessions and tokens</caption>
                  <thead>
                    <tr>
                      <th scope="col">Token</th>
                      <th scope="col">Kind</th>
                      <th scope="col">Last used</th>
                      <th scope="col">Expires</th>
                      <th scope="col">
                        <span class="ui-sr-only">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={list()}>
                      {(t) => (
                        <tr>
                          <th scope="row">
                            <code>{t.prefix}…</code>
                          </th>
                          <td data-label="Kind">
                            <Badge tone={t.kind === "agent" ? "pink" : "muted"}>{KIND_LABEL[t.kind]}</Badge>
                          </td>
                          <td data-label="Last used">
                            <Time iso={t.last_used_at} />
                          </td>
                          <td data-label="Expires">
                            {t.expires_at ? new Date(t.expires_at).toLocaleDateString(undefined, { dateStyle: "medium" }) : "Never"}
                          </td>
                          <td class="ui-cell-end">
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={async () => {
                                if (await store.revokeToken(t.prefix)) void load();
                              }}
                            >
                              Revoke<span class="ui-sr-only"> {t.prefix}</span>
                            </Button>
                          </td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            </Show>
          )}
        </Show>
      </Card>

      <Card title="Sign out and revoke" class="ui-card-danger">
        <ul class="ui-list">
          <li class="ui-list-row">
            <span class="ui-list-main">
              <strong>Revoke agent tokens</strong>
              <span class="ui-muted">MCP clients and CI agents stop working until they get a new token.</span>
            </span>
            <Button
              variant="secondary"
              onClick={() =>
                ui.confirm({
                  title: "Revoke every agent token?",
                  body: <p>Agents using them (MCP, CI) need a new token to keep working.</p>,
                  confirmLabel: "Revoke agent tokens",
                  destructive: true,
                  onConfirm: async () => {
                    if (await store.revokeAgentTokens()) void load();
                  },
                })
              }
            >
              Revoke…
            </Button>
          </li>
          <li class="ui-list-row">
            <span class="ui-list-main">
              <strong>Sign out everywhere</strong>
              <span class="ui-muted">Every browser and app session and every CLI token. Agent tokens keep working.</span>
            </span>
            <Button
              variant="secondary"
              onClick={() =>
                ui.confirm({
                  title: "Sign out everywhere?",
                  body: <p>Every browser and app session ends and every CLI token is revoked. Agent tokens keep working.</p>,
                  confirmLabel: "Sign out everywhere",
                  destructive: true,
                  onConfirm: () => store.signOutEverywhere(false),
                })
              }
            >
              Sign out…
            </Button>
          </li>
          <li class="ui-list-row">
            <span class="ui-list-main">
              <strong>Revoke everything</strong>
              <span class="ui-muted">All of the above at once, including agent tokens.</span>
            </span>
            <Button
              variant="danger"
              onClick={() =>
                ui.confirm({
                  title: "Revoke everything?",
                  body: <p>Every session, CLI token and agent token is revoked, and you're signed out here too.</p>,
                  confirmLabel: "Revoke everything",
                  destructive: true,
                  onConfirm: () => store.signOutEverywhere(true),
                })
              }
            >
              Revoke everything…
            </Button>
          </li>
        </ul>
      </Card>

      <Modal
        open={issued() !== null}
        onOpenChange={(open) => !open && setIssued(null)}
        title={issued()?.kind === "cli" ? "Your CLI token" : "Your agent token"}
        description="Copy it now: it's shown only once."
        footer={
          <>
            <span class="ui-spacer" />
            <Button variant="primary" onClick={() => setIssued(null)}>
              I've copied it
            </Button>
          </>
        }
      >
        <Show when={issued()}>
          {(t) => (
            <div class="ui-stack">
              <CodeLine code={t().token} what="token" label="Token" />
              <Show
                when={t().kind === "cli"}
                fallback={
                  <>
                    <p class="ui-help">
                      Set it as <code>EASIER_AGENT_TOKEN</code> in your MCP client.
                      {t().expires_at ? ` Expires ${new Date(t().expires_at!).toLocaleDateString()}.` : ""}
                    </p>
                    <CodeLine code={`EASIER_AGENT_TOKEN=${t().token}`} what="environment line" />
                  </>
                }
              >
                <p class="ui-help">Run this in your terminal:</p>
                <CodeLine code={`easier login --token ${t().token}`} what="login command" />
              </Show>
              <Callout tone="info">
                <p>Anyone with this token can act as you. Don't paste it into chats or commit it.</p>
              </Callout>
            </div>
          )}
        </Show>
      </Modal>
    </div>
  );
}
