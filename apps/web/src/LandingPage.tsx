import { createSignal, Show } from "solid-js";

const OPENCODE_CONFIG = `{
  "mcp": {
    "easier": {
      "type": "local",
      "command": ["bun", "apps/mcp/src/index.ts"],
      "environment": {
        "EASIER_API_URL": "https://api.easier.sh",
        "EASIER_AGENT_EMAIL": "you@company.com"
      }
    }
  }
}`;

const CLAUDE_CONFIG = `claude mcp add easier \\
  -e EASIER_API_URL=https://api.easier.sh \\
  -e EASIER_AGENT_EMAIL=you@company.com \\
  -- bun apps/mcp/src/index.ts`;

const CLI_SNIPPET = `# Deploy any static, Vite, or full-stack SQLite app (Private by default)
easier login --email you@company.com
easier deploy ./my-tool

# Share like a Google Doc — zero OAuth boilerplate
easier share my-tool alice@company.com
easier share my-tool --org`;

export function LandingPage(props: {
  readonly loginEmail: string;
  readonly onEmailInput: (v: string) => void;
  readonly onRequestMagicLink: (email: string) => Promise<void>;
  readonly statusMsg: string;
  readonly errorMsg: string;
  readonly magicLinkPreview: string;
}) {
  const [showAuthModal, setShowAuthModal] = createSignal(false);
  const [mcpTab, setMcpTab] = createSignal<"opencode" | "claude" | "cli">("opencode");
  const [copied, setCopied] = createSignal(false);

  const activeSnippet = () =>
    mcpTab() === "opencode" ? OPENCODE_CONFIG : mcpTab() === "claude" ? CLAUDE_CONFIG : CLI_SNIPPET;

  const copySnippet = () => {
    void navigator.clipboard?.writeText(activeSnippet());
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div class="lp-root">
      {/* Top Navbar */}
      <header class="lp-nav">
        <div class="lp-nav-inner">
          <div style={{ display: "flex", "align-items": "center", gap: "0.6rem" }}>
            <div class="brand-mark">E</div>
            <span class="brand-title">easier.sh</span>
          </div>
          <nav class="lp-nav-links">
            <a href="#features">How it works</a>
            <a href="#mcp">MCP Guide</a>
            <a href="#pricing">Pricing</a>
            <a href="https://github.com/Siemko/easier" target="_blank" rel="noreferrer">GitHub</a>
          </nav>
          <button class="btn btn-primary" onClick={() => setShowAuthModal(true)}>
            Sign in
          </button>
        </div>
      </header>

      {/* Hero */}
      <section class="lp-hero">
        <div class="pill pill-blue" style={{ "margin-bottom": "1.25rem" }}>
          Open Source · Built on AWS · Scale-to-Zero
        </div>
        <h1 class="lp-h1">
          AWS is too complicated.<br />
          Share <span class="lp-gradient">Small Software</span> like a Google Doc.
        </h1>
        <p class="lp-sub">
          Deploy agent-built tools, internal dashboards, and prototypes in seconds—with zero-config
          Identity-Aware Proxy auth, isolated subdomains, Varlock secret redaction, and 1-click team sharing.
        </p>
        <div class="lp-hero-cta">
          <button class="btn btn-primary lp-btn-lg" onClick={() => setShowAuthModal(true)}>
            Start Free with Magic Link →
          </button>
          <a href="#mcp" class="btn btn-ghost lp-btn-lg" style={{ "text-decoration": "none" }}>
            Connect MCP Agent
          </a>
        </div>
      </section>

      {/* Feature Grid */}
      <section id="features" class="lp-section">
        <div class="lp-grid-3">
          <div class="card">
            <div class="pill pill-blue" style={{ "margin-bottom": "0.75rem" }}>Auth & Sharing</div>
            <h3 style={{ margin: "0 0 0.5rem" }}>Google-Doc Permissions</h3>
            <p style={{ margin: 0, color: "var(--text-muted)", "font-size": "0.9rem", "line-height": 1.55 }}>
              Every app starts <strong>Private</strong> on its own <code>*.apps.easier.sh</code> origin with
              <code>__Host-</code> AES-GCM cookies. Share with colleagues or your whole org in 1 click—no OAuth boilerplate.
            </p>
          </div>
          <div class="card">
            <div class="pill pill-green" style={{ "margin-bottom": "0.75rem" }}>AI-Safe Security</div>
            <h3 style={{ margin: "0 0 0.5rem" }}>Built for Untrusted Code</h3>
            <p style={{ margin: 0, color: "var(--text-muted)", "font-size": "0.9rem", "line-height": 1.55 }}>
              Varlock <code>.env.schema</code> leak scanning, live <code>@sensitive</code> log redaction,
              Managed HTTP Connectors, and human-only approval gates before agents can widen sharing.
            </p>
          </div>
          <div class="card">
            <div class="pill" style={{ "margin-bottom": "0.75rem" }}>Hosted + BYOC</div>
            <h3 style={{ margin: "0 0 0.5rem" }}>Real AWS, Zero Complexity</h3>
            <p style={{ margin: 0, color: "var(--text-muted)", "font-size": "0.9rem", "line-height": 1.55 }}>
              Runs on scale-to-zero AWS primitives (S3, KMS, Fargate, Aurora 0-ACU, zero-NAT proxy).
              Start Hosted for free, or connect your company's own AWS account in 5 minutes.
            </p>
          </div>
        </div>
      </section>

      {/* Interactive MCP Guide */}
      <section id="mcp" class="lp-section">
        <div style={{ "text-align": "center", "margin-bottom": "1.75rem" }}>
          <h2 class="lp-h2">Deploy straight from your coding agent</h2>
          <p style={{ color: "var(--text-muted)", "max-width": "580px", margin: "0.5rem auto 0" }}>
            Plug <code>easier-mcp</code> into OpenCode or Claude Code. Your agent can deploy, inspect redacted logs,
            read <code>.env.schema</code>, and request human approval to share with your team.
          </p>
        </div>

        <div class="card" style={{ "max-width": "760px", margin: "0 auto" }}>
          <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", "margin-bottom": "0.85rem", "flex-wrap": "wrap", gap: "0.5rem" }}>
            <div style={{ display: "flex", gap: "0.4rem" }}>
              <button class={`btn ${mcpTab() === "opencode" ? "btn-primary" : "btn-ghost"}`} onClick={() => setMcpTab("opencode")}>
                OpenCode
              </button>
              <button class={`btn ${mcpTab() === "claude" ? "btn-primary" : "btn-ghost"}`} onClick={() => setMcpTab("claude")}>
                Claude Code
              </button>
              <button class={`btn ${mcpTab() === "cli" ? "btn-primary" : "btn-ghost"}`} onClick={() => setMcpTab("cli")}>
                CLI
              </button>
            </div>
            <button class="btn btn-ghost" onClick={copySnippet}>
              {copied() ? "✓ Copied" : "Copy"}
            </button>
          </div>
          <pre class="lp-code">{activeSnippet()}</pre>
          <div style={{ "margin-top": "0.85rem", "font-size": "0.84rem", color: "var(--text-muted)" }}>
            <strong>Try prompting your agent:</strong>{" "}
            <em>"Build a sprint turnaround tracker with SQLite, deploy it to Easier, and request approval to share it with my team."</em>
          </div>
        </div>
      </section>

      {/* Pricing */}
      <section id="pricing" class="lp-section">
        <div style={{ "text-align": "center", "margin-bottom": "2rem" }}>
          <h2 class="lp-h2">Simple pricing — viewers are always free</h2>
          <p style={{ color: "var(--text-muted)", margin: "0.5rem 0 0" }}>
            Open-source Data Plane &amp; CLI. Pay only for builders or your BYOC team environment.
          </p>
        </div>
        <div class="lp-grid-3">
          <div class="card lp-price-card">
            <div class="pill">Hobby</div>
            <div class="lp-price">$0<span>/mo</span></div>
            <p class="lp-price-desc">For personal Small Software and weekend agent builds.</p>
            <ul class="lp-list">
              <li>Up to 5 hosted apps</li>
              <li>Magic Link auth &amp; IAP</li>
              <li><code>easier-mcp</code> &amp; CLI</li>
              <li>Varlock secret scanning</li>
            </ul>
            <button class="btn btn-ghost" style={{ width: "100%" }} onClick={() => setShowAuthModal(true)}>
              Get Started Free
            </button>
          </div>

          <div class="card lp-price-card lp-price-featured">
            <div class="pill pill-blue">Pro</div>
            <div class="lp-price">$15<span>/builder/mo</span></div>
            <p class="lp-price-desc">For makers sharing unlimited tools with teammates.</p>
            <ul class="lp-list">
              <li>Unlimited hosted apps</li>
              <li><strong>Unlimited free viewers</strong></li>
              <li>Full-stack SQLite + backups</li>
              <li>Webhooks, Crons &amp; custom domains</li>
            </ul>
            <button class="btn btn-primary" style={{ width: "100%" }} onClick={() => setShowAuthModal(true)}>
              Start Pro
            </button>
          </div>

          <div class="card lp-price-card">
            <div class="pill pill-green">Team BYOC</div>
            <div class="lp-price">$25<span>/builder/mo</span></div>
            <p class="lp-price-desc">Runs inside your company's own AWS account.</p>
            <ul class="lp-list">
              <li>Zero-NAT BYOC CloudFormation</li>
              <li>Managed HTTP &amp; DB Connectors</li>
              <li>Okta / Google / Entra SAML + SCIM</li>
              <li>Admin Kill Switch &amp; Audit Logs</li>
            </ul>
            <button class="btn btn-ghost" style={{ width: "100%" }} onClick={() => setShowAuthModal(true)}>
              Connect AWS Account
            </button>
          </div>
        </div>
      </section>

      <footer class="lp-footer">
        <span>© {new Date().getFullYear()} Easier · Open-source Small Software Cloud on AWS</span>
        <a href="https://github.com/Siemko/easier" target="_blank" rel="noreferrer">GitHub ↗</a>
      </footer>

      {/* Magic Link Sign-In Modal */}
      <Show when={showAuthModal()}>
        <div class="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setShowAuthModal(false); }}>
          <div class="modal" style={{ "text-align": "center" }}>
            <div style={{ display: "flex", "justify-content": "flex-end" }}>
              <button class="btn btn-ghost" style={{ padding: "0.2rem 0.5rem" }} onClick={() => setShowAuthModal(false)}>✕</button>
            </div>
            <div style={{ display: "flex", "justify-content": "center", "margin-bottom": "0.75rem" }}>
              <div class="brand-mark" style={{ width: "42px", height: "42px", "font-size": "1.15rem" }}>E</div>
            </div>
            <h2 style={{ margin: "0 0 0.35rem" }}>Sign in to Easier</h2>
            <p style={{ color: "var(--text-muted)", "font-size": "0.88rem", "margin-bottom": "1.25rem" }}>
              Passwordless single-use Magic Link sent to your inbox.
            </p>
            <Show when={props.errorMsg}>
              <div class="banner banner-err">{props.errorMsg}</div>
            </Show>
            <Show when={props.statusMsg}>
              <div class="banner banner-ok">
                <div>{props.statusMsg}</div>
                <Show when={props.magicLinkPreview}>
                  <div style={{ "margin-top": "0.45rem" }}>
                    <a href={props.magicLinkPreview} style={{ "font-weight": 600, color: "#6ee7b7" }}>
                      Open Magic Link (Local Dev) →
                    </a>
                  </div>
                </Show>
              </div>
            </Show>
            <div style={{ display: "flex", gap: "0.5rem" }}>
              <input
                class="input"
                style={{ flex: 1 }}
                type="email"
                value={props.loginEmail}
                onInput={(e) => props.onEmailInput(e.currentTarget.value)}
                placeholder="you@company.com"
              />
              <button class="btn btn-primary" onClick={() => void props.onRequestMagicLink(props.loginEmail)}>
                Send Link
              </button>
            </div>
          </div>
        </div>
      </Show>
    </div>
  );
}
