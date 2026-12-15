import Bot from "lucide-solid/icons/bot";
import Terminal from "lucide-solid/icons/terminal";
import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { useUi } from "./Dashboard.tsx";
import { GithubCard } from "./GithubPanel.tsx";
import {
  billingStatusText,
  canManageBilling,
  canUpgrade,
  PRO_PRICES,
  proLimitsText,
  type UsageReport,
  usageAdvice,
  usageAmount,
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
  Modal,
  PageHeader,
  SelectField,
  Spinner,
  StatusDot,
  Time,
} from "./ui.tsx";

const KIND_LABEL: Record<TokenSummary["kind"], string> = { session: "Browser", cli: "CLI", agent: "Agent" };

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

      <Card
        id="plan"
        title="Plan and usage"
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
                You're on the <strong>{report().plan.name}</strong> plan.{" "}
                <Show when={billingStatusText(report())}>{(text) => <>{text()} </>}</Show>
                Limits count everything your apps use, whoever deploys them (you, a teammate, an agent or GitHub).
              </p>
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
                    Update your payment method to keep Pro.{" "}
                    {report().billing?.grace_until
                      ? `If it isn't paid by ${new Date(report().billing!.grace_until!).toLocaleDateString(undefined, { dateStyle: "long" })}, Free limits apply`
                      : "If it isn't paid soon, Free limits apply"}
                    : apps over them can't be deployed until you remove some, and nothing is deleted.
                  </p>
                </Callout>
              </Show>
              <Show when={canUpgrade(report())}>
                <div class="plan-upgrade">
                  <span class="plan-upgrade-text">
                    <strong>Pro: {PRO_PRICES.month} a month</strong>
                    <span class="ui-muted">
                      <Show when={report().billing?.pro}>{(pro) => <>{proLimitsText(pro().limits)} </>}</Show>
                      Payments by Polar. {VAT_NOTE} Cancel any time.
                    </span>
                  </span>
                  <span class="ui-row">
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
                  </span>
                </div>
              </Show>
              <Show when={canManageBilling(report())}>
                <div class="ui-row">
                  <Button size="sm" disabled={billingBusy()} onClick={() => void billingAction(store.openBillingPortal)}>
                    Manage billing
                  </Button>
                  <span class="ui-muted">Cancel, invoices and payment method, at Polar.</span>
                </div>
              </Show>
              <ul class="ui-list usage-list">
                <For each={report().limits}>
                  {(limit) => (
                    <li class="ui-list-row">
                      <span class="ui-list-main">
                        <span class="usage-head">
                          <strong id={`usage-${limit.name}`}>{limit.label}</strong>
                          <span id={`usage-${limit.name}-amount`}>{usageAmount(limit)}</span>
                        </span>
                        <div
                          class={`usage-bar usage-bar-${usageTone(limit)}`}
                          role="meter"
                          aria-labelledby={`usage-${limit.name}`}
                          aria-valuemin={0}
                          aria-valuemax={limit.max}
                          aria-valuenow={Math.min(limit.used, limit.max)}
                          aria-valuetext={usageAmount(limit)}
                        >
                          <span
                            style={{
                              width: `${limit.max > 0 ? Math.min(100, (limit.used / limit.max) * 100) : limit.used > 0 ? 100 : 0}%`,
                            }}
                          />
                        </div>
                        <Show when={usageAdvice(limit)}>
                          {(advice) => (
                            <span class="usage-reached">
                              <StatusDot tone="err" label="Limit reached." /> {advice()}
                            </span>
                          )}
                        </Show>
                        <Show when={limit.note}>
                          <span class="ui-muted">{limit.note}</span>
                        </Show>
                      </span>
                    </li>
                  )}
                </For>
              </ul>
              <Show when={store.publicSharing() && !store.publicSharing()!.allowed}>
                <Callout
                  tone="info"
                  title={
                    store.publicSharing()?.requested_at
                      ? "Public sharing review pending"
                      : "Public sharing requires a quick review"
                  }
                  actions={
                    <Show when={!store.publicSharing()?.requested_at}>
                      <Button size="sm" variant="primary" onClick={() => void store.requestPublicSharingReview()}>
                        Request review
                      </Button>
                    </Show>
                  }
                >
                  <p>
                    {store.publicSharing()?.requested_at
                      ? "Your request is in the operator queue. You can still share apps with specific people by email."
                      : "New accounts need a quick operator review before making apps public (or org-wide on consumer email domains)."}
                  </p>
                </Callout>
              </Show>
              <Show when={report().upgrade_plan !== "pro" && report().upgrade_url}>
                {(url) => (
                  <p class="ui-muted">
                    Need more? <a href={url()}>Request a higher limit</a> (a public GitHub issue: no email needed).
                  </p>
                )}
              </Show>
            </>
          )}
        </Show>
      </Card>

      <GithubCard />

      <div class="settings-create">
        <Card title={<span class="ui-title-icon"><Terminal size={18} aria-hidden="true" /> CLI token</span>}>
          <p class="ui-muted">Acts as you in the <code>easier</code> CLI. Expires after 90 days without use.</p>
          <div class="ui-row">
            <Button variant="primary" onClick={() => void create("cli")}>
              Create CLI token
            </Button>
          </div>
        </Card>
        <Card title={<span class="ui-title-icon"><Bot size={18} aria-hidden="true" /> Agent token</span>}>
          <p class="ui-muted">For MCP clients and CI. Agents can deploy, but sharing changes wait for your approval; they can't set secrets or delete apps.</p>
          <div class="ui-row ui-row-bottom">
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
            <Button variant="primary" onClick={() => void create("agent")}>
              Create agent token
            </Button>
          </div>
        </Card>
      </div>

      <Card title="Active sessions and tokens" actions={<Button size="sm" variant="ghost" onClick={() => void load()}>Refresh</Button>}>
        <Show when={tokens()} fallback={<Spinner label="Loading tokens" />}>
          {(list) => (
            <Show when={list().length > 0} fallback={<p class="ui-muted">No active tokens.</p>}>
              <div class="ui-table-scroll">
                <table class="ui-table">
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
                          <td>
                            <Badge tone={t.kind === "agent" ? "pink" : "muted"}>{KIND_LABEL[t.kind]}</Badge>
                          </td>
                          <td>
                            <Time iso={t.last_used_at} />
                          </td>
                          <td>{t.expires_at ? new Date(t.expires_at).toLocaleDateString() : "Never"}</td>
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
