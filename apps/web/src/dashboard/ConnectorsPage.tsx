import Plug from "lucide-solid/icons/plug";
import Plus from "lucide-solid/icons/plus";
import { createSignal, For, onMount, Show } from "solid-js";
import { apiRequest, describeError } from "../api.ts";
import { useUi } from "./Dashboard.tsx";
import { useStore } from "./store.ts";
import { Badge, Button, Card, CodeLine, EmptyState, Field, Modal, notify, PageHeader, SelectField, Spinner } from "./ui.tsx";

interface ConnectorItem {
  readonly name: string;
  readonly kind: string;
  readonly target_base_url: string;
  readonly allowed_methods: readonly string[];
  readonly allowed_path_prefixes: readonly string[];
  readonly proxy_url: string;
  readonly docs: string;
  readonly revoked: boolean;
}

interface IntegrationRequest {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  readonly notes: string;
  readonly requested_by_email: string;
}

const list = (s: string, upper = false) =>
  s
    .split(",")
    .map((x) => (upper ? x.trim().toUpperCase() : x.trim()))
    .filter(Boolean);

export function ConnectorsPage() {
  const store = useStore();
  const ui = useUi();
  const [connectors, setConnectors] = createSignal<readonly ConnectorItem[] | null>(null);
  const [requests, setRequests] = createSignal<readonly IntegrationRequest[]>([]);
  const [creating, setCreating] = createSignal(false);
  // False where the API says connectors are coming soon (the hosted cloud, for now): no list, nothing to create.
  const [available, setAvailable] = createSignal(true);

  const load = async () => {
    const [c, r] = await Promise.allSettled([
      apiRequest<{ connectors: ConnectorItem[]; available?: boolean }>("/v1/connectors"),
      apiRequest<{ requests: IntegrationRequest[] }>("/v1/integration-requests"),
    ]);
    if (c.status === "fulfilled") setAvailable(c.value.available !== false);
    setConnectors(c.status === "fulfilled" ? (c.value.connectors ?? []) : (connectors() ?? []));
    if (c.status === "rejected") notify.err("Could not load connectors", describeError(c.reason));
    if (r.status === "fulfilled") setRequests(r.value.requests ?? []);
  };
  onMount(() => void load());

  const toggle = (con: ConnectorItem) => {
    const go = () =>
      store.run(`Could not ${con.revoked ? "enable" : "revoke"} ${con.name}`, async () => {
        await apiRequest(`/v1/connectors/${encodeURIComponent(con.name)}/${con.revoked ? "enable" : "revoke"}`, { method: "POST" });
        await load();
        return con.revoked ? `${con.name} is enabled again` : `${con.name} is revoked`;
      });
    if (con.revoked) return void go();
    ui.confirm({
      title: `Revoke ${con.name}?`,
      body: <p>Apps and agents using it lose access to {con.target_base_url} immediately. You can enable it again later.</p>,
      confirmLabel: "Revoke connector",
      destructive: true,
      onConfirm: async () => {
        await go();
      },
    });
  };

  return (
    <div class="ui-page">
      <PageHeader
        title="Connectors"
        description="Let apps and agents call internal or third-party APIs through an allowlisted proxy. Apps call through the connector and never see its credentials."
        actions={
          <Show when={available()}>
            <Button variant="primary" onClick={() => setCreating(true)}>
              <Plus size={16} aria-hidden="true" /> New connector
            </Button>
          </Show>
        }
      />

      <Show when={connectors()} fallback={<Spinner label="Loading connectors" />}>
        {(items) => (
          <Show
            when={available()}
            fallback={
              <EmptyState icon={<Plug size={28} />} title="Connectors are coming soon">
                <p>
                  Register an API once, and your apps and agents call it through Easier without ever seeing its
                  credentials. It isn't available here yet: tell us below which APIs you'd connect first.
                </p>
              </EmptyState>
            }
          >
            <Show
              when={items().length > 0}
              fallback={
                <EmptyState
                  icon={<Plug size={28} />}
                  title="No connectors yet"
                  actions={
                    <Button variant="primary" onClick={() => setCreating(true)}>
                      <Plus size={16} aria-hidden="true" /> New connector
                    </Button>
                  }
                >
                  <p>Register an API once, and every app and agent in your organization can discover and use it safely.</p>
                </EmptyState>
              }
            >
              <ul class="cards-list" aria-label="Connectors">
                <For each={items()}>
                  {(con) => (
                    <li class="ui-card connector">
                      <div class="connector-head">
                        <h2 class="ui-card-title">{con.name}</h2>
                        <Badge tone={con.revoked ? "err" : "ok"}>{con.revoked ? "Revoked" : "Active"}</Badge>
                        <span class="ui-spacer" />
                        <Button size="sm" variant={con.revoked ? "secondary" : "ghost"} onClick={() => toggle(con)}>
                          {con.revoked ? "Enable" : "Revoke…"}
                          <span class="ui-sr-only"> {con.name}</span>
                        </Button>
                      </div>
                      <Show when={con.docs}>
                        <p class="ui-muted">{con.docs}</p>
                      </Show>
                      <dl class="ui-dl">
                        <dt>Upstream</dt>
                        <dd>
                          <code>{con.target_base_url}</code>
                        </dd>
                        <dt>Allowed</dt>
                        <dd>
                          {con.allowed_methods.join(", ")} on {con.allowed_path_prefixes.map((p) => p).join(", ") || "any path"}
                        </dd>
                      </dl>
                      <CodeLine code={con.proxy_url} what={`${con.name} proxy URL`} label="Proxy URL" />
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </Show>
        )}
      </Show>

      <IntegrationRequests requests={requests()} onSubmitted={load} />
      <Show when={available()}>
        <NewConnectorDialog open={creating()} onOpenChange={setCreating} onCreated={load} />
      </Show>
    </div>
  );
}

function NewConnectorDialog(props: { readonly open: boolean; readonly onOpenChange: (o: boolean) => void; readonly onCreated: () => Promise<void> }) {
  const [name, setName] = createSignal("");
  const [target, setTarget] = createSignal("");
  const [methods, setMethods] = createSignal("GET");
  const [paths, setPaths] = createSignal("/");
  const [secret, setSecret] = createSignal("");
  const [docs, setDocs] = createSignal("");
  const [errors, setErrors] = createSignal<{ name?: string; target?: string }>({});
  const [busy, setBusy] = createSignal(false);

  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    const errs: { name?: string; target?: string } = {};
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(name().trim())) errs.name = "Lowercase letters, digits and dashes, like github-ro.";
    if (!/^https:\/\//.test(target().trim())) errs.target = "An https:// URL, like https://api.github.com.";
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    try {
      await apiRequest("/v1/connectors", {
        method: "POST",
        body: JSON.stringify({
          name: name().trim(),
          target_base_url: target().trim(),
          allowed_methods: list(methods(), true),
          allowed_path_prefixes: list(paths()),
          secret_value: secret() || undefined,
          docs: docs().trim(),
        }),
      });
      notify.ok(`Saved connector ${name().trim()}`);
      setName("");
      setTarget("");
      setSecret("");
      setDocs("");
      props.onOpenChange(false);
      await props.onCreated();
    } catch (err) {
      notify.err("Could not save the connector", describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={props.open}
      onOpenChange={props.onOpenChange}
      title="New connector"
      description="Requests outside the allowed methods and path prefixes are rejected by the proxy."
      footer={
        <>
          <span class="ui-spacer" />
          <Button variant="ghost" onClick={() => props.onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="submit" form="new-connector" variant="primary" disabled={busy()}>
            {busy() ? "Saving…" : "Save connector"}
          </Button>
        </>
      }
    >
      <form id="new-connector" class="ui-form-grid" onSubmit={submit} novalidate>
        <Field label="Name" placeholder="github-ro" value={name()} onChange={setName} error={errors().name} mono required />
        <Field label="Upstream URL" placeholder="https://api.github.com" value={target()} onChange={setTarget} error={errors().target} mono required />
        <Field label="Allowed methods" description="Comma-separated." placeholder="GET, POST" value={methods()} onChange={setMethods} mono />
        <Field label="Allowed path prefixes" description="Comma-separated." placeholder="/repos/" value={paths()} onChange={setPaths} mono />
        <Field
          class="ui-span-2"
          label="Upstream bearer token"
          description="Optional. The connector sends it upstream; apps and agents never see it."
          type="password"
          autocomplete="new-password"
          value={secret()}
          onChange={setSecret}
        />
        <Field class="ui-span-2" label="What it's for" description="Shown to agents deciding whether to use it." placeholder="Read-only GitHub API access for team dashboards" value={docs()} onChange={setDocs} />
      </form>
    </Modal>
  );
}

function IntegrationRequests(props: { readonly requests: readonly IntegrationRequest[]; readonly onSubmitted: () => Promise<void> }) {
  const [name, setName] = createSignal("");
  const [category, setCategory] = createSignal<"runtime" | "connector" | "auth">("connector");
  const [notes, setNotes] = createSignal("");
  const [busy, setBusy] = createSignal(false);

  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!name().trim()) return;
    setBusy(true);
    try {
      await apiRequest("/v1/integration-requests", {
        method: "POST",
        body: JSON.stringify({ name: name().trim(), category: category(), notes: notes().trim() }),
      });
      notify.ok("Request sent", "Thanks! We'll let you know when it's available.");
      setName("");
      setNotes("");
      await props.onSubmitted();
    } catch (err) {
      notify.err("Could not send the request", describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="Missing something?">
      <p class="ui-muted">Ask for a framework (Next.js SSR, Streamlit), a data connector (Snowflake, Linear) or an SSO provider.</p>
      <form class="request-form" onSubmit={submit}>
        <Field label="What do you need?" placeholder="Snowflake" value={name()} onChange={setName} />
        <SelectField
          label="Kind"
          value={category()}
          onChange={setCategory}
          options={[
            { value: "connector", label: "Data or API connector" },
            { value: "runtime", label: "Framework or runtime" },
            { value: "auth", label: "Sign-in provider" },
          ]}
        />
        <Field label="Use case" placeholder="Optional: what you'd build, or a repo link" value={notes()} onChange={setNotes} class="request-notes" />
        <Button type="submit" disabled={busy() || !name().trim()}>
          {busy() ? "Sending…" : "Send request"}
        </Button>
      </form>
      <Show when={props.requests.length > 0}>
        <h3 class="ui-section-label">Requested so far</h3>
        <ul class="ui-list">
          <For each={props.requests}>
            {(r) => (
              <li class="ui-list-row">
                <span class="ui-list-main">
                  <strong>{r.name}</strong>
                  <span class="ui-muted">{r.notes || "—"}</span>
                </span>
                <Badge>{r.category}</Badge>
                <span class="ui-muted ui-hide-sm">{r.requested_by_email}</span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </Card>
  );
}
