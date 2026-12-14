import { createEffect, createSignal, For, on, Show } from "solid-js";
import { ApiError, apiRequest, describeError } from "../api.ts";
import { Badge, Button, Callout, Card, Field, LoadPanel, notify, PageHeader, SelectField, Time } from "./ui.tsx";

type ReportStatusFilter = "open" | "resolved" | "dismissed" | "all";

interface OpsAbuseReport {
  readonly id: string;
  readonly app_id: string;
  readonly app_slug: string;
  readonly app_hostname: string;
  readonly owner_user_id: string;
  readonly owner_email: string;
  readonly source: "user" | "scanner";
  readonly reason: string;
  readonly details: string;
  readonly page_path: string;
  readonly reporter_email: string;
  readonly status: "open" | "resolved" | "dismissed";
  readonly resolved_by: string;
  readonly resolved_note: string;
  readonly notified_at: number;
  readonly created_at: string;
  readonly app_state: string | null;
  readonly app_visibility: string | null;
  readonly app_operator_quarantined: boolean;
  readonly app_content_flagged: boolean;
  readonly owner_suspended: boolean;
}

interface PendingReview {
  readonly user_id: string;
  readonly email: string;
  readonly org_domain: string;
  readonly created_at: string;
  readonly requested_at: string;
  readonly note: string;
  readonly app_count: number;
}

interface SuspendedAccount {
  readonly user_id: string;
  readonly email: string;
  readonly suspended_at: string;
  readonly suspended_by: string;
  readonly suspended_reason: string;
  readonly app_count: number;
}

interface HeldApp {
  readonly id: string;
  readonly slug: string;
  readonly hostname: string;
  readonly owner_email: string;
  readonly visibility: string;
  readonly state: string;
  readonly operator_quarantined?: boolean;
  readonly quarantine_reason?: string;
  readonly content_flagged_at?: number;
  readonly content_flag_summary?: string;
}

interface AbuseOverview {
  readonly reports: readonly OpsAbuseReport[];
  readonly pending_reviews: readonly PendingReview[];
  readonly suspended_accounts: readonly SuspendedAccount[];
  readonly held_apps: readonly HeldApp[];
}

interface AccountDetails {
  readonly user_id: string;
  readonly email: string;
  readonly plan: string;
  readonly org_domain: string;
  readonly created_at: string;
  readonly public_sharing: {
    readonly allowed: boolean;
    readonly reason: string;
    readonly approved_at: string | null;
    readonly requested_at: string | null;
  };
  readonly suspended: boolean;
  readonly suspended_at: string | null;
  readonly suspended_reason: string;
  readonly apps: readonly HeldApp[];
}

const STATUS_OPTIONS: readonly { value: ReportStatusFilter; label: string }[] = [
  { value: "open", label: "Open reports" },
  { value: "resolved", label: "Resolved" },
  { value: "dismissed", label: "Dismissed" },
  { value: "all", label: "All reports" },
];

/** Operator Trust & Safety queue (`/ops/abuse`): abuse reports, public-sharing reviews, quarantine and suspension. */
export function OpsAbusePage() {
  const [status, setStatus] = createSignal<ReportStatusFilter>("open");
  const [data, setData] = createSignal<AbuseOverview | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [forbidden, setForbidden] = createSignal(false);
  const [busyKey, setBusyKey] = createSignal<string | null>(null);

  const [lookupInput, setLookupInput] = createSignal("");
  const [lookupAccount, setLookupAccount] = createSignal<AccountDetails | null>(null);
  const [lookupError, setLookupError] = createSignal<string | null>(null);

  const load = async () => {
    try {
      setData(await apiRequest<AbuseOverview>(`/v1/ops/abuse/overview?status=${status()}`));
      setError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) setForbidden(true);
      else setError(describeError(err));
    }
  };
  createEffect(on(status, () => void load()));

  const act = async (key: string, label: string, path: string, body: Record<string, unknown> = {}) => {
    setBusyKey(key);
    try {
      await apiRequest(path, { method: "POST", body: JSON.stringify(body) });
      notify.ok(label);
      await load();
      const acct = lookupAccount();
      if (acct) await doLookup(acct.email);
    } catch (err) {
      notify.err("Operator action failed", describeError(err));
    } finally {
      setBusyKey(null);
    }
  };

  const doLookup = async (raw?: string) => {
    const query = (raw ?? lookupInput()).trim();
    if (!query) return;
    setLookupError(null);
    try {
      const res = await apiRequest<{ account: AccountDetails }>(`/v1/ops/abuse/accounts/${encodeURIComponent(query)}`);
      setLookupAccount(res.account);
    } catch (err) {
      setLookupAccount(null);
      setLookupError(describeError(err));
    }
  };

  return (
    <div class="ui-page">
      <PageHeader
        title="Trust & safety"
        description="Abuse reports, free-account public-sharing reviews, operator quarantines, and account suspensions. Every action is audited."
        actions={
          <Show when={!forbidden()}>
            <div class="ui-row">
              <SelectField label="Reports" value={status()} onChange={setStatus} options={STATUS_OPTIONS} />
              <Button size="sm" variant="ghost" onClick={() => void load()}>
                Refresh
              </Button>
            </div>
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
        <LoadPanel what="the trust & safety queue" error={error()} loaded={data() !== null} onRetry={load}>
          <Show when={data()}>
            {(d) => (
              <div class="ui-stack">
                <Card title={`Abuse reports (${d().reports.length})`}>
                  <Show when={d().reports.length > 0} fallback={<p class="ui-muted">No reports matching this filter.</p>}>
                    <div class="ui-table-scroll">
                      <table class="ui-table">
                        <caption class="ui-sr-only">Abuse reports</caption>
                        <thead>
                          <tr>
                            <th scope="col">Report</th>
                            <th scope="col">App</th>
                            <th scope="col">Owner</th>
                            <th scope="col">Details</th>
                            <th scope="col">When</th>
                            <th scope="col">Actions</th>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={d().reports}>
                            {(r) => (
                              <tr>
                                <td>
                                  <div>
                                    <code>{r.id}</code>
                                  </div>
                                  <div class="ui-row" style={{ "margin-top": "0.25rem" }}>
                                    <Badge tone={r.source === "scanner" ? "warn" : "err"}>{r.reason}</Badge>
                                    <Badge tone={r.status === "open" ? "err" : "muted"}>{r.status}</Badge>
                                  </div>
                                </td>
                                <td>
                                  <div>{r.app_hostname || r.app_slug || "(unresolved)"}</div>
                                  <Show when={r.app_state}>
                                    <div class="ui-muted">
                                      {r.app_visibility} · {r.app_state}
                                      {r.app_operator_quarantined ? " (operator hold)" : ""}
                                    </div>
                                  </Show>
                                </td>
                                <td>
                                  <div>{r.owner_email || "—"}</div>
                                  <Show when={r.owner_suspended}>
                                    <Badge tone="err">Suspended</Badge>
                                  </Show>
                                </td>
                                <td>
                                  <div>{r.details || "(no details)"}</div>
                                  <Show when={r.page_path}>
                                    <div class="ui-muted">Path: <code>{r.page_path}</code></div>
                                  </Show>
                                  <Show when={r.reporter_email}>
                                    <div class="ui-muted">Reporter: {r.reporter_email}</div>
                                  </Show>
                                </td>
                                <td>
                                  <Time iso={r.created_at} />
                                </td>
                                <td>
                                  <div class="ui-row">
                                    <Show when={r.app_id && !r.app_operator_quarantined}>
                                      <Button
                                        size="sm"
                                        variant="danger"
                                        disabled={busyKey() !== null}
                                        onClick={() =>
                                          void act(
                                            `q:${r.id}`,
                                            `Quarantined ${r.app_slug || r.app_id}`,
                                            `/v1/ops/abuse/apps/${encodeURIComponent(r.app_id)}/quarantine`,
                                            { reason: `Abuse report ${r.id} (${r.reason})` },
                                          )
                                        }
                                      >
                                        Quarantine app
                                      </Button>
                                    </Show>
                                    <Show when={r.app_id && r.app_content_flagged}>
                                      <Button
                                        size="sm"
                                        disabled={busyKey() !== null}
                                        onClick={() =>
                                          void act(
                                            `cf:${r.id}`,
                                            `Cleared scan flag on ${r.app_slug || r.app_id}`,
                                            `/v1/ops/abuse/apps/${encodeURIComponent(r.app_id)}/clear-flag`,
                                            { reason: `Cleared from report ${r.id}` },
                                          )
                                        }
                                      >
                                        Clear flag
                                      </Button>
                                    </Show>
                                    <Show when={r.owner_user_id && !r.owner_suspended}>
                                      <Button
                                        size="sm"
                                        variant="danger"
                                        disabled={busyKey() !== null}
                                        onClick={() =>
                                          void act(
                                            `s:${r.id}`,
                                            `Suspended ${r.owner_email}`,
                                            `/v1/ops/abuse/accounts/${encodeURIComponent(r.owner_user_id)}/suspend`,
                                            { reason: `Abuse report ${r.id} (${r.reason})` },
                                          )
                                        }
                                      >
                                        Suspend owner
                                      </Button>
                                    </Show>
                                    <Show when={r.status === "open"}>
                                      <Button
                                        size="sm"
                                        variant="primary"
                                        disabled={busyKey() !== null}
                                        onClick={() =>
                                          void act(
                                            `res:${r.id}`,
                                            `Resolved ${r.id}`,
                                            `/v1/ops/abuse/reports/${encodeURIComponent(r.id)}/resolve`,
                                            { status: "resolved" },
                                          )
                                        }
                                      >
                                        Resolve
                                      </Button>
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        disabled={busyKey() !== null}
                                        onClick={() =>
                                          void act(
                                            `dis:${r.id}`,
                                            `Dismissed ${r.id}`,
                                            `/v1/ops/abuse/reports/${encodeURIComponent(r.id)}/resolve`,
                                            { status: "dismissed" },
                                          )
                                        }
                                      >
                                        Dismiss
                                      </Button>
                                    </Show>
                                  </div>
                                </td>
                              </tr>
                            )}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </Show>
                </Card>

                <Card title={`Public-sharing review requests (${d().pending_reviews.length})`}>
                  <Show
                    when={d().pending_reviews.length > 0}
                    fallback={<p class="ui-muted">No accounts waiting for public-sharing review.</p>}
                  >
                    <div class="ui-table-scroll">
                      <table class="ui-table">
                        <caption class="ui-sr-only">Public-sharing review requests</caption>
                        <thead>
                          <tr>
                            <th scope="col">Account</th>
                            <th scope="col">Apps</th>
                            <th scope="col">Note</th>
                            <th scope="col">Requested</th>
                            <th scope="col">Actions</th>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={d().pending_reviews}>
                            {(p) => (
                              <tr>
                                <td>
                                  <div>{p.email}</div>
                                  <div class="ui-muted">
                                    Signed up <Time iso={p.created_at} />
                                  </div>
                                </td>
                                <td>{p.app_count}</td>
                                <td>{p.note || <span class="ui-muted">(no note)</span>}</td>
                                <td>
                                  <Time iso={p.requested_at} />
                                </td>
                                <td>
                                  <div class="ui-row">
                                    <Button
                                      size="sm"
                                      variant="primary"
                                      disabled={busyKey() !== null}
                                      onClick={() =>
                                        void act(
                                          `ap:${p.user_id}`,
                                          `Approved public sharing for ${p.email}`,
                                          `/v1/ops/abuse/accounts/${encodeURIComponent(p.user_id)}/approve-public-sharing`,
                                          { reason: "Approved from Trust & Safety queue" },
                                        )
                                      }
                                    >
                                      Approve
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="danger"
                                      disabled={busyKey() !== null}
                                      onClick={() =>
                                        void act(
                                          `sp:${p.user_id}`,
                                          `Suspended ${p.email}`,
                                          `/v1/ops/abuse/accounts/${encodeURIComponent(p.user_id)}/suspend`,
                                          { reason: "Rejected during public-sharing review" },
                                        )
                                      }
                                    >
                                      Suspend
                                    </Button>
                                  </div>
                                </td>
                              </tr>
                            )}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </Show>
                </Card>

                <Card title="Account lookup & actions">
                  <form
                    class="ui-row ui-row-bottom"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void doLookup();
                    }}
                  >
                    <Field
                      label="Account email or user ID"
                      placeholder="alice@gmail.com"
                      value={lookupInput()}
                      onChange={setLookupInput}
                    />
                    <Button type="submit" variant="primary">
                      Look up
                    </Button>
                  </form>
                  <Show when={lookupError()}>
                    {(msg) => (
                      <Callout tone="err" title="Lookup failed">
                        <p>{msg()}</p>
                      </Callout>
                    )}
                  </Show>
                  <Show when={lookupAccount()}>
                    {(acct) => (
                      <div class="ui-stack" style={{ "margin-top": "1rem" }}>
                        <div class="ui-row">
                          <strong>{acct().email}</strong>
                          <Badge tone="muted">{acct().plan}</Badge>
                          <Badge tone={acct().public_sharing.allowed ? "ok" : "warn"}>
                            Public sharing: {acct().public_sharing.allowed ? acct().public_sharing.reason : "review required"}
                          </Badge>
                          <Show when={acct().suspended}>
                            <Badge tone="err">Suspended</Badge>
                          </Show>
                        </div>
                        <div class="ui-row">
                          <Show
                            when={!acct().public_sharing.allowed}
                            fallback={
                              <Button
                                size="sm"
                                disabled={busyKey() !== null}
                                onClick={() =>
                                  void act(
                                    `rev:${acct().user_id}`,
                                    `Revoked public sharing for ${acct().email}`,
                                    `/v1/ops/abuse/accounts/${encodeURIComponent(acct().user_id)}/revoke-public-sharing`,
                                    { reason: "Revoked from Trust & Safety lookup" },
                                  )
                                }
                              >
                                Revoke public sharing
                              </Button>
                            }
                          >
                            <Button
                              size="sm"
                              variant="primary"
                              disabled={busyKey() !== null}
                              onClick={() =>
                                void act(
                                  `app:${acct().user_id}`,
                                  `Approved public sharing for ${acct().email}`,
                                  `/v1/ops/abuse/accounts/${encodeURIComponent(acct().user_id)}/approve-public-sharing`,
                                  { reason: "Approved from Trust & Safety lookup" },
                                )
                              }
                            >
                              Approve public sharing
                            </Button>
                          </Show>
                          <Show
                            when={!acct().suspended}
                            fallback={
                              <Button
                                size="sm"
                                variant="primary"
                                disabled={busyKey() !== null}
                                onClick={() =>
                                  void act(
                                    `un:${acct().user_id}`,
                                    `Unsuspended ${acct().email}`,
                                    `/v1/ops/abuse/accounts/${encodeURIComponent(acct().user_id)}/unsuspend`,
                                    { reason: "Unsuspended from Trust & Safety lookup" },
                                  )
                                }
                              >
                                Unsuspend account
                              </Button>
                            }
                          >
                            <Button
                              size="sm"
                              variant="danger"
                              disabled={busyKey() !== null}
                              onClick={() =>
                                void act(
                                  `sus:${acct().user_id}`,
                                  `Suspended ${acct().email}`,
                                  `/v1/ops/abuse/accounts/${encodeURIComponent(acct().user_id)}/suspend`,
                                  { reason: "Suspended from Trust & Safety lookup" },
                                )
                              }
                            >
                              Suspend account
                            </Button>
                          </Show>
                        </div>
                        <Show when={acct().apps.length > 0}>
                          <div class="ui-table-scroll">
                            <table class="ui-table">
                              <caption class="ui-sr-only">Account apps</caption>
                              <thead>
                                <tr>
                                  <th scope="col">App</th>
                                  <th scope="col">Visibility</th>
                                  <th scope="col">State</th>
                                  <th scope="col">Actions</th>
                                </tr>
                              </thead>
                              <tbody>
                                <For each={acct().apps}>
                                  {(a) => (
                                    <tr>
                                      <td>
                                        <code>{a.slug}</code>
                                      </td>
                                      <td>{a.visibility}</td>
                                      <td>
                                        {a.state}
                                        {a.operator_quarantined ? " (operator hold)" : ""}
                                        {(a.content_flagged_at ?? 0) > 0 ? " (flagged)" : ""}
                                      </td>
                                      <td>
                                        <div class="ui-row">
                                          <Show
                                            when={a.state !== "quarantined"}
                                            fallback={
                                              <Button
                                                size="sm"
                                                disabled={busyKey() !== null || acct().suspended}
                                                onClick={() =>
                                                  void act(
                                                    `resapp:${a.id}`,
                                                    `Resumed ${a.slug}`,
                                                    `/v1/ops/abuse/apps/${encodeURIComponent(a.id)}/resume`,
                                                    { reason: "Resumed from Trust & Safety lookup" },
                                                  )
                                                }
                                              >
                                                Resume
                                              </Button>
                                            }
                                          >
                                            <Button
                                              size="sm"
                                              variant="danger"
                                              disabled={busyKey() !== null}
                                              onClick={() =>
                                                void act(
                                                  `qapp:${a.id}`,
                                                  `Quarantined ${a.slug}`,
                                                  `/v1/ops/abuse/apps/${encodeURIComponent(a.id)}/quarantine`,
                                                  { reason: "Quarantined from Trust & Safety lookup" },
                                                )
                                              }
                                            >
                                              Quarantine
                                            </Button>
                                          </Show>
                                          <Show when={(a.content_flagged_at ?? 0) > 0}>
                                            <Button
                                              size="sm"
                                              disabled={busyKey() !== null}
                                              onClick={() =>
                                                void act(
                                                  `cfapp:${a.id}`,
                                                  `Cleared flag on ${a.slug}`,
                                                  `/v1/ops/abuse/apps/${encodeURIComponent(a.id)}/clear-flag`,
                                                  { reason: "Cleared from Trust & Safety lookup" },
                                                )
                                              }
                                            >
                                              Clear flag
                                            </Button>
                                          </Show>
                                        </div>
                                      </td>
                                    </tr>
                                  )}
                                </For>
                              </tbody>
                            </table>
                          </div>
                        </Show>
                      </div>
                    )}
                  </Show>
                </Card>

                <Show when={d().suspended_accounts.length > 0}>
                  <Card title={`Suspended accounts (${d().suspended_accounts.length})`}>
                    <div class="ui-table-scroll">
                      <table class="ui-table">
                        <caption class="ui-sr-only">Suspended accounts</caption>
                        <thead>
                          <tr>
                            <th scope="col">Account</th>
                            <th scope="col">Apps</th>
                            <th scope="col">Reason</th>
                            <th scope="col">Suspended</th>
                            <th scope="col">Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={d().suspended_accounts}>
                            {(s) => (
                              <tr>
                                <td>{s.email}</td>
                                <td>{s.app_count}</td>
                                <td>{s.suspended_reason || "—"}</td>
                                <td>
                                  <Time iso={s.suspended_at} /> ({s.suspended_by})
                                </td>
                                <td>
                                  <Button
                                    size="sm"
                                    disabled={busyKey() !== null}
                                    onClick={() =>
                                      void act(
                                        `unsus:${s.user_id}`,
                                        `Unsuspended ${s.email}`,
                                        `/v1/ops/abuse/accounts/${encodeURIComponent(s.user_id)}/unsuspend`,
                                        { reason: "Unsuspended from Trust & Safety queue" },
                                      )
                                    }
                                  >
                                    Unsuspend
                                  </Button>
                                </td>
                              </tr>
                            )}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </Card>
                </Show>

                <Show when={d().held_apps.length > 0}>
                  <Card title={`Operator-quarantined & flagged apps (${d().held_apps.length})`}>
                    <div class="ui-table-scroll">
                      <table class="ui-table">
                        <caption class="ui-sr-only">Operator-quarantined and flagged apps</caption>
                        <thead>
                          <tr>
                            <th scope="col">App</th>
                            <th scope="col">Owner</th>
                            <th scope="col">Status</th>
                            <th scope="col">Reason / summary</th>
                            <th scope="col">Actions</th>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={d().held_apps}>
                            {(a) => (
                              <tr>
                                <td>
                                  <code>{a.slug}</code>
                                </td>
                                <td>{a.owner_email}</td>
                                <td>
                                  <div class="ui-row">
                                    <Show when={a.operator_quarantined}>
                                      <Badge tone="err">Operator hold</Badge>
                                    </Show>
                                    <Show when={(a.content_flagged_at ?? 0) > 0}>
                                      <Badge tone="warn">Scan flagged</Badge>
                                    </Show>
                                  </div>
                                </td>
                                <td>{a.quarantine_reason || ((a.content_flagged_at ?? 0) > 0 ? a.content_flag_summary : "") || "—"}</td>
                                <td>
                                  <div class="ui-row">
                                    <Show when={a.operator_quarantined}>
                                      <Button
                                        size="sm"
                                        disabled={busyKey() !== null}
                                        onClick={() =>
                                          void act(
                                            `resheld:${a.id}`,
                                            `Resumed ${a.slug}`,
                                            `/v1/ops/abuse/apps/${encodeURIComponent(a.id)}/resume`,
                                            { reason: "Resumed from Trust & Safety queue" },
                                          )
                                        }
                                      >
                                        Resume
                                      </Button>
                                    </Show>
                                    <Show when={(a.content_flagged_at ?? 0) > 0}>
                                      <Button
                                        size="sm"
                                        disabled={busyKey() !== null}
                                        onClick={() =>
                                          void act(
                                            `cfheld:${a.id}`,
                                            `Cleared flag on ${a.slug}`,
                                            `/v1/ops/abuse/apps/${encodeURIComponent(a.id)}/clear-flag`,
                                            { reason: "Cleared from Trust & Safety queue" },
                                          )
                                        }
                                      >
                                        Clear flag
                                      </Button>
                                    </Show>
                                  </div>
                                </td>
                              </tr>
                            )}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </Card>
                </Show>
              </div>
            )}
          </Show>
        </LoadPanel>
      </Show>
    </div>
  );
}
