import Cloud from "lucide-solid/icons/cloud";
import ExternalLink from "lucide-solid/icons/external-link";
import Plus from "lucide-solid/icons/plus";
import { createSignal, For, onMount, Show } from "solid-js";
import { apiRequest, describeError } from "../api.ts";
import { useUi } from "./Dashboard.tsx";
import { useStore } from "./store.ts";
import { Badge, Button, CodeLine, EmptyState, Field, Modal, notify, PageHeader, SelectField, Spinner } from "./ui.tsx";

interface EnvironmentItem {
  readonly id: string;
  readonly slug: string;
  readonly ownership: "hosted" | "byoc";
  readonly aws_account_id?: string;
  readonly aws_region: string;
  readonly role_arn?: string;
  readonly external_id?: string;
  readonly data_bucket?: string;
  readonly app_domain: string;
  readonly default_runtime: string;
  readonly status: string;
  readonly cfn_launch_url?: string;
}

const REGIONS = [
  { value: "eu-west-1", label: "eu-west-1 (Ireland)" },
  { value: "eu-central-1", label: "eu-central-1 (Frankfurt)" },
  { value: "us-east-1", label: "us-east-1 (N. Virginia)" },
  { value: "us-west-2", label: "us-west-2 (Oregon)" },
] as const;

export function EnvironmentsPage() {
  const store = useStore();
  const ui = useUi();
  const [envs, setEnvs] = createSignal<readonly EnvironmentItem[] | null>(null);
  const [creating, setCreating] = createSignal(false);

  const load = async () => {
    try {
      setEnvs((await apiRequest<{ environments: EnvironmentItem[] }>("/v1/environments")).environments ?? []);
    } catch (err) {
      setEnvs(envs() ?? []);
      notify.err("Could not load environments", describeError(err));
    }
  };
  onMount(() => void load());

  const disconnect = (env: EnvironmentItem) =>
    ui.confirm({
      title: `Disconnect ${env.slug}?`,
      body: <p>Easier stops deploying to this AWS account. Resources already in your account stay there until you delete the CloudFormation stack.</p>,
      confirmLabel: "Disconnect",
      destructive: true,
      onConfirm: async () => {
        await store.run(`Could not disconnect ${env.slug}`, async () => {
          await apiRequest(`/v1/environments/${encodeURIComponent(env.id)}`, { method: "DELETE" });
          await load();
          return `Disconnected ${env.slug}`;
        });
      },
    });

  return (
    <div class="ui-page">
      <PageHeader
        title="AWS environments"
        description="Run apps inside your own AWS account. Easier gets a least-privilege role; app data and secrets never leave your account."
        actions={
          <Button variant="primary" onClick={() => setCreating(true)}>
            <Plus size={16} aria-hidden="true" /> Connect AWS account
          </Button>
        }
      />
      <Show when={envs()} fallback={<Spinner label="Loading environments" />}>
        {(items) => (
          <Show
            when={items().length > 0}
            fallback={
              <EmptyState icon={<Cloud size={28} />} title="Using Easier's hosted cloud">
                <p>Connect an AWS account to deploy into your company's own VPC.</p>
              </EmptyState>
            }
          >
            <ul class="cards-list" aria-label="Environments">
              <For each={items()}>{(env) => <EnvironmentCard env={env} onChanged={load} onDisconnect={() => disconnect(env)} />}</For>
            </ul>
          </Show>
        )}
      </Show>
      <NewEnvironmentDialog open={creating()} onOpenChange={setCreating} onCreated={load} />
    </div>
  );
}

function EnvironmentCard(props: { readonly env: EnvironmentItem; readonly onChanged: () => Promise<void>; readonly onDisconnect: () => void }) {
  const [roleArn, setRoleArn] = createSignal(props.env.role_arn ?? "");
  const [bucket, setBucket] = createSignal(props.env.data_bucket ?? "");
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const healthy = () => props.env.status === "healthy";

  const verify = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!/^arn:aws:iam::\d{12}:role\/.+/.test(roleArn().trim())) {
      setError("Paste the RoleArn output, like arn:aws:iam::123456789012:role/…");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const data = await apiRequest<{ verified?: boolean; assumed_role_arn?: string; message?: string }>(
        `/v1/environments/${encodeURIComponent(props.env.id)}/verify`,
        { method: "POST", body: JSON.stringify({ role_arn: roleArn().trim(), data_bucket: bucket().trim() }) },
      );
      if (data.verified) {
        notify.ok(`${props.env.slug} is connected`, data.assumed_role_arn);
        await props.onChanged();
      } else {
        setError(data.message ?? "Easier could not assume that role.");
      }
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <li class="ui-card env">
      <div class="connector-head">
        <h2 class="ui-card-title">{props.env.slug}</h2>
        <Badge tone={healthy() ? "ok" : "warn"}>{healthy() ? "Connected" : props.env.status}</Badge>
        <Badge>{props.env.ownership === "byoc" ? "Your AWS" : "Hosted"}</Badge>
        <span class="ui-spacer" />
        <Show when={props.env.ownership === "byoc"}>
          <Button size="sm" variant="ghost" onClick={props.onDisconnect}>
            Disconnect…<span class="ui-sr-only"> {props.env.slug}</span>
          </Button>
        </Show>
      </div>
      <dl class="ui-dl">
        <dt>Region</dt>
        <dd>{props.env.aws_region}</dd>
        <dt>App addresses</dt>
        <dd>
          <code>*.{props.env.app_domain}</code>
        </dd>
        <dt>Runtime</dt>
        <dd>{props.env.default_runtime === "container" ? "Containers only" : "Automatic"}</dd>
        <Show when={props.env.aws_account_id}>
          <dt>Account</dt>
          <dd>
            <code>{props.env.aws_account_id}</code>
          </dd>
        </Show>
      </dl>

      <Show when={props.env.ownership === "byoc" && !healthy()}>
        <ol class="env-steps">
          <li>
            <h3>Create the role in your AWS account</h3>
            <p class="ui-muted">Launch the open-source CloudFormation stack. It's pre-filled with your external ID.</p>
            <div class="ui-row">
              <a href={props.env.cfn_launch_url} target="_blank" rel="noreferrer" class="ui-btn ui-btn-primary ui-btn-sm">
                Launch stack in AWS <ExternalLink size={14} aria-hidden="true" />
                <span class="ui-sr-only"> (opens in a new tab)</span>
              </a>
            </div>
            <Show when={props.env.external_id}>
              <CodeLine code={props.env.external_id!} what="external ID" label="External ID" />
            </Show>
          </li>
          <li>
            <h3>Paste the stack's outputs</h3>
            <form class="ui-form-grid" onSubmit={verify} novalidate>
              <Field label="RoleArn" placeholder="arn:aws:iam::123456789012:role/EasierControlPlaneRole" value={roleArn()} onChange={setRoleArn} error={error()} mono class="ui-span-2" />
              <Field label="DataBucketName" placeholder="easier-acme-internal-123456789012-data" value={bucket()} onChange={setBucket} mono />
              <div class="ui-row ui-row-bottom">
                <Button type="submit" variant="primary" disabled={busy()}>
                  {busy() ? "Verifying…" : "Verify connection"}
                </Button>
              </div>
            </form>
          </li>
        </ol>
      </Show>
    </li>
  );
}

function NewEnvironmentDialog(props: { readonly open: boolean; readonly onOpenChange: (o: boolean) => void; readonly onCreated: () => Promise<void> }) {
  const [slug, setSlug] = createSignal("");
  const [region, setRegion] = createSignal<string>("eu-west-1");
  const [domain, setDomain] = createSignal("");
  const [runtime, setRuntime] = createSignal<"auto" | "container">("auto");
  const [errors, setErrors] = createSignal<{ slug?: string; domain?: string }>({});
  const [busy, setBusy] = createSignal(false);

  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    const errs: { slug?: string; domain?: string } = {};
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(slug().trim())) errs.slug = "Lowercase letters, digits and dashes, like acme-internal.";
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain().trim())) errs.domain = "A domain you control, like apps.acme.com.";
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    try {
      await apiRequest("/v1/environments", {
        method: "POST",
        body: JSON.stringify({ slug: slug().trim(), aws_region: region(), app_domain: domain().trim(), default_runtime: runtime() }),
      });
      notify.ok(`Created ${slug().trim()}`, "Next: launch the CloudFormation stack and paste its outputs.");
      setSlug("");
      setDomain("");
      props.onOpenChange(false);
      await props.onCreated();
    } catch (err) {
      notify.err("Could not create the environment", describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={props.open}
      onOpenChange={props.onOpenChange}
      title="Connect an AWS account"
      description="We'll generate a CloudFormation stack that creates a least-privilege role with a unique external ID."
      footer={
        <>
          <span class="ui-spacer" />
          <Button variant="ghost" onClick={() => props.onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="submit" form="new-env" variant="primary" disabled={busy()}>
            {busy() ? "Creating…" : "Continue"}
          </Button>
        </>
      }
    >
      <form id="new-env" class="ui-form-grid" onSubmit={submit} novalidate>
        <Field label="Environment name" placeholder="acme-internal" value={slug()} onChange={setSlug} error={errors().slug} mono />
        <SelectField label="AWS region" value={region()} onChange={setRegion} options={REGIONS} />
        <Field label="App domain" placeholder="apps.acme.com" value={domain()} onChange={setDomain} error={errors().domain} description="Apps get addresses like my-app.apps.acme.com." mono />
        <SelectField
          label="Runtime"
          value={runtime()}
          onChange={setRuntime}
          options={[
            { value: "auto", label: "Automatic (static, serverless or container)" },
            { value: "container", label: "Containers only" },
          ]}
        />
      </form>
    </Modal>
  );
}
