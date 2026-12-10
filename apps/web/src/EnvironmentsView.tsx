import { createEffect, createSignal, For, Show } from "solid-js";
import { apiRequest, describeError } from "./api.ts";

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

export function EnvironmentsView(props: { readonly onNotify: (msg: string) => void }) {
  const [envs, setEnvs] = createSignal<readonly EnvironmentItem[]>([]);
  const [slug, setSlug] = createSignal("acme-internal");
  const [region, setRegion] = createSignal("eu-west-1");
  const [domain, setDomain] = createSignal("apps.acme.com");
  const [runtime, setRuntime] = createSignal<"auto" | "container">("auto");
  const [verifyRoleArn, setVerifyRoleArn] = createSignal<Record<string, string>>({});
  const [verifyBucket, setVerifyBucket] = createSignal<Record<string, string>>({});
  const [errMsg, setErrMsg] = createSignal("");

  const load = async () => {
    try {
      const data = await apiRequest<{ environments: EnvironmentItem[] }>("/v1/environments");
      setEnvs(data.environments ?? []);
    } catch {}
  };

  createEffect(() => {
    void load();
  });

  const createByoc = async () => {
    setErrMsg("");
    if (!slug().trim() || !domain().trim()) return;
    try {
      await apiRequest("/v1/environments", {
        method: "POST",
        body: JSON.stringify({
          slug: slug().trim(),
          aws_region: region(),
          app_domain: domain().trim(),
          default_runtime: runtime(),
        }),
      });
      props.onNotify(`Created BYOC Environment "${slug().trim()}". Launch the CloudFormation stack below, then verify STS AssumeRole.`);
      await load();
    } catch (err) {
      setErrMsg(`Failed to create environment: ${describeError(err)}`);
    }
  };

  const verifyEnv = async (env: EnvironmentItem) => {
    setErrMsg("");
    const roleArn = (verifyRoleArn()[env.id] ?? env.role_arn ?? "").trim();
    const dataBucket = (verifyBucket()[env.id] ?? env.data_bucket ?? "").trim();
    if (!roleArn) {
      setErrMsg("Paste the RoleArn output from your CloudFormation stack first.");
      return;
    }
    try {
      const data = await apiRequest<{ verified?: boolean; assumed_role_arn?: string; message?: string }>(
        `/v1/environments/${encodeURIComponent(env.id)}/verify`,
        { method: "POST", body: JSON.stringify({ role_arn: roleArn, data_bucket: dataBucket }) },
      );
      if (!data.verified) {
        setErrMsg(`STS AssumeRole verification failed: ${data.message ?? "not verified"}`);
        return;
      }
      props.onNotify(`Verified AWS BYOC Environment "${env.slug}" via STS AssumeRole (${data.assumed_role_arn ?? roleArn})`);
      await load();
    } catch (err) {
      setErrMsg(`STS AssumeRole verification failed: ${describeError(err)}`);
    }
  };

  const deleteEnv = async (env: EnvironmentItem) => {
    setErrMsg("");
    try {
      await apiRequest(`/v1/environments/${encodeURIComponent(env.id)}`, { method: "DELETE" });
      props.onNotify(`Disconnected BYOC Environment "${env.slug}"`);
      await load();
    } catch (err) {
      setErrMsg(`Failed to disconnect "${env.slug}": ${describeError(err)}`);
    }
  };

  return (
    <div style={{ display: "grid", gap: "1.25rem" }}>
      <Show when={errMsg()}>
        <div class="banner banner-err">{errMsg()}</div>
      </Show>

      <div class="card">
        <h3 style={{ margin: "0 0 0.35rem", "font-size": "1.05rem" }}>Connect Your Own AWS Account (BYOC)</h3>
        <p style={{ margin: "0 0 1rem", color: "var(--text-muted)", "font-size": "0.86rem" }}>
          Deploy Small Software inside your company's AWS VPC with least-privilege STS <code>AssumeRole</code> + <code>ExternalId</code>.
          Zero app data or secrets ever leave your AWS account.
        </p>
        <div style={{ display: "grid", "grid-template-columns": "repeat(auto-fit, minmax(180px, 1fr))", gap: "0.65rem", "margin-bottom": "0.75rem" }}>
          <input class="input" value={slug()} onInput={(e) => setSlug(e.currentTarget.value)} placeholder="env slug (acme-internal)" />
          <select class="select" value={region()} onChange={(e) => setRegion(e.currentTarget.value)}>
            <option value="eu-west-1">eu-west-1 (Ireland)</option>
            <option value="eu-central-1">eu-central-1 (Frankfurt)</option>
            <option value="us-east-1">us-east-1 (N. Virginia)</option>
            <option value="us-west-2">us-west-2 (Oregon)</option>
          </select>
          <input class="input" value={domain()} onInput={(e) => setDomain(e.currentTarget.value)} placeholder="apps.acme.com" />
          <select class="select" value={runtime()} onChange={(e) => setRuntime(e.currentTarget.value as "auto" | "container")}>
            <option value="auto">Auto (Static / Lambda / Fargate)</option>
            <option value="container">Container-Only (All Fargate)</option>
          </select>
        </div>
        <button class="btn btn-primary" onClick={() => void createByoc()}>
          Generate 1-Click CloudFormation Bootstrap
        </button>
      </div>

      <div class="app-grid">
        <For each={envs()}>
          {(env) => (
            <div class="card" style={{ display: "grid", gap: "0.85rem" }}>
              <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", "flex-wrap": "wrap", gap: "0.75rem" }}>
                <div>
                  <div style={{ display: "flex", "align-items": "center", gap: "0.5rem" }}>
                    <strong>{env.slug}</strong>
                    <span class={`pill ${env.status === "healthy" ? "pill-green" : "pill-blue"}`}>
                      ● {env.status}
                    </span>
                    <span class="pill">{env.ownership.toUpperCase()}</span>
                    <span class="pill">{env.aws_region}</span>
                    <span class="pill">{env.default_runtime}</span>
                  </div>
                  <div style={{ "margin-top": "0.35rem", "font-size": "0.84rem", color: "var(--text-muted)" }}>
                    Domain: <code>*.{env.app_domain}</code>
                    <Show when={env.aws_account_id}>
                      <span> · Account: <code>{env.aws_account_id}</code></span>
                    </Show>
                  </div>
                </div>
                <Show when={env.ownership === "byoc"}>
                  <button class="btn btn-danger" onClick={() => void deleteEnv(env)}>
                    Disconnect
                  </button>
                </Show>
              </div>

              <Show when={env.ownership === "byoc" && env.status !== "healthy"}>
                <div style={{ background: "var(--surface-2)", padding: "0.9rem 1rem", "border-radius": "10px", display: "grid", gap: "0.65rem" }}>
                  <div style={{ "font-size": "0.84rem", color: "var(--text-muted)" }}>
                    <strong>Step 1:</strong> Launch the open-source CloudFormation stack in your AWS account (pre-filled with your unique{" "}
                    <code>ExternalId</code>).
                  </div>
                  <div style={{ display: "flex", gap: "0.6rem", "align-items": "center", "flex-wrap": "wrap" }}>
                    <a
                      href={env.cfn_launch_url}
                      target="_blank"
                      rel="noreferrer"
                      class="btn btn-primary"
                      style={{ "text-decoration": "none" }}
                    >
                      Launch CloudFormation in AWS ↗
                    </a>
                    <span style={{ "font-size": "0.78rem", color: "var(--text-dim)" }}>
                      ExternalId: <code>{env.external_id}</code>
                    </span>
                  </div>
                  <div style={{ "font-size": "0.84rem", color: "var(--text-muted)", "margin-top": "0.25rem" }}>
                    <strong>Step 2:</strong> Paste your stack's <code>RoleArn</code> and <code>DataBucketName</code> outputs to verify STS handshake:
                  </div>
                  <div style={{ display: "flex", gap: "0.5rem", "flex-wrap": "wrap" }}>
                    <input
                      class="input"
                      style={{ flex: 2, "min-width": "240px" }}
                      value={verifyRoleArn()[env.id] ?? ""}
                      onInput={(e) => setVerifyRoleArn({ ...verifyRoleArn(), [env.id]: e.currentTarget.value })}
                      placeholder="arn:aws:iam::123456789012:role/EasierControlPlaneRole-acme-internal"
                    />
                    <input
                      class="input"
                      style={{ flex: 1, "min-width": "180px" }}
                      value={verifyBucket()[env.id] ?? ""}
                      onInput={(e) => setVerifyBucket({ ...verifyBucket(), [env.id]: e.currentTarget.value })}
                      placeholder="easier-acme-internal-123456789012-data"
                    />
                    <button class="btn btn-green" onClick={() => void verifyEnv(env)}>
                      Verify STS Role
                    </button>
                  </div>
                </div>
              </Show>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}
