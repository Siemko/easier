import { createSignal, Show } from "solid-js";
import { closeOnEscape } from "./modal.ts";

const OPENCODE_CONFIG = `{
  "mcp": {
    "easier": {
      "type": "local",
      "command": ["npx", "-y", "easier-sh-mcp"],
      "environment": {
        "EASIER_API_URL": "https://api.easier.sh",
        "EASIER_AGENT_TOKEN": "<token from dashboard>"
      }
    }
  }
}`;

const CLAUDE_CONFIG = `claude mcp add easier \\
  -e EASIER_API_URL=https://api.easier.sh \\
  -e EASIER_AGENT_TOKEN=<token-from-dashboard> \\
  -- npx -y easier-sh-mcp`;

const CLI_SNIPPET = `# macOS / Linux
curl -fsSL https://easier.sh/install.sh | sh

# Windows (PowerShell)
irm https://easier.sh/install.ps1 | iex

# Deploy & share like a Google Doc
easier login --token <token-from-dashboard>
easier deploy ./sprint-board
easier share sprint-board alice@company.com`;

export function LandingPage(props: {
  readonly loginEmail: string;
  readonly onEmailInput: (v: string) => void;
  readonly onRequestMagicLink: (email: string) => Promise<void>;
  readonly statusMsg: string;
  readonly errorMsg: string;
  readonly magicLinkPreview: string;
}) {
  const [showAuthModal, setShowAuthModal] = createSignal(false);
  closeOnEscape(showAuthModal, () => setShowAuthModal(false));
  const [mcpTab, setMcpTab] = createSignal<"opencode" | "claude" | "cli">("opencode");
  const [copied, setCopied] = createSignal(false);
  const [installOs, setInstallOs] = createSignal<"unix" | "win">("unix");
  const [copiedInstall, setCopiedInstall] = createSignal(false);
  const [demoAccess, setDemoAccess] = createSignal<"restricted" | "org" | "public">("restricted");

  const installCmd = () =>
    installOs() === "unix"
      ? "curl -fsSL https://easier.sh/install.sh | sh"
      : "irm https://easier.sh/install.ps1 | iex";

  const copyInstall = () => {
    void navigator.clipboard?.writeText(installCmd());
    setCopiedInstall(true);
    setTimeout(() => setCopiedInstall(false), 1800);
  };

  const activeSnippet = () =>
    mcpTab() === "opencode" ? OPENCODE_CONFIG : mcpTab() === "claude" ? CLAUDE_CONFIG : CLI_SNIPPET;

  const copySnippet = () => {
    void navigator.clipboard?.writeText(activeSnippet());
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div class="lp">
      {/* Minimal monochrome topbar */}
      <header class="lp-header">
        <div class="lp-container lp-header-row">
          <a href="#" class="lp-logo">
            <span class="lp-dot" />
            <span>easier.sh</span>
          </a>
          <nav class="lp-links">
            <a href="#how">Architecture</a>
            <a href="#mcp">MCP</a>
            <a href="#pricing">Pricing</a>
            <a href="https://github.com/Siemko/easier" target="_blank" rel="noreferrer">GitHub</a>
          </nav>
          <div class="lp-header-actions">
            <button class="lp-btn-text" onClick={() => setShowAuthModal(true)}>Sign in</button>
            <button class="lp-btn-white" onClick={() => setShowAuthModal(true)}>Start free</button>
          </div>
        </div>
      </header>

      {/* Editorial Hero */}
      <section class="lp-container lp-hero">
        <div class="lp-kicker">SMALL SOFTWARE CLOUD · WRAPS AWS</div>
        <h1 class="lp-title">
          Deploy on AWS.<br />
          Share like a Google Doc.
        </h1>
        <p class="lp-lead">
          Agents made building internal tools trivial. Deploying and sharing them shouldn't take a VPC,
          three IAM roles, and an OAuth callback.
        </p>
        <div class="lp-cta-row">
          <button class="lp-btn-white lp-btn-md" onClick={() => setShowAuthModal(true)}>
            Deploy your first app
          </button>
          <a href="#mcp" class="lp-btn-outline lp-btn-md">
            Connect MCP server
          </a>
        </div>

        {/* One-line CLI Install Bar (macOS/Linux + Windows) */}
        <div class="lp-install-bar">
          <div class="lp-tabs">
            <button class={`lp-tab ${installOs() === "unix" ? "active" : ""}`} onClick={() => setInstallOs("unix")}>
              macOS / Linux
            </button>
            <button class={`lp-tab ${installOs() === "win" ? "active" : ""}`} onClick={() => setInstallOs("win")}>
              Windows
            </button>
          </div>
          <code class="lp-install-cmd">{installCmd()}</code>
          <button class="lp-copy-btn" onClick={copyInstall}>
            {copiedInstall() ? "Copied" : "Copy"}
          </button>
        </div>

        {/* Interactive Product Preview (Terminal + Google-Doc Share Control) */}
        <div class="lp-preview">
          <div class="lp-preview-pane">
            <div class="lp-pane-bar">
              <span class="lp-mono-dim">TERMINAL</span>
              <span class="lp-mono-dim">eu-west-1</span>
            </div>
            <div class="lp-term">
              <div><span class="lp-dim">$</span> easier deploy ./sprint-board</div>
              <div class="lp-dim">  varlock scan ........... 0 secrets leaked</div>
              <div class="lp-dim">  build (vite + sqlite) .. 1.8s</div>
              <div class="lp-dim">  origin ................. sprint-board.apps.easier.sh</div>
              <div style={{ "margin-top": "0.5rem" }}>
                <span class="lp-ok">✓ Live</span>{" "}
                <span class="lp-dim">({demoAccess()})</span>{" "}
                https://sprint-board.apps.easier.sh
              </div>
            </div>
          </div>

          <div class="lp-preview-pane lp-preview-right">
            <div class="lp-pane-bar">
              <span class="lp-mono-dim">SHARE · sprint-board</span>
              <span class="lp-mono-dim">__Host-easier_sess</span>
            </div>
            <div class="lp-share-demo">
              <div class="lp-share-row">
                <span>alice@acme.com</span>
                <span class="lp-tag">Owner</span>
              </div>
              <div class="lp-share-row">
                <span>bob@acme.com</span>
                <span class="lp-tag">Editor</span>
              </div>
              <div class="lp-share-seg">
                <button
                  class={`lp-seg-btn ${demoAccess() === "restricted" ? "active" : ""}`}
                  onClick={() => setDemoAccess("restricted")}
                >
                  Restricted
                </button>
                <button
                  class={`lp-seg-btn ${demoAccess() === "org" ? "active" : ""}`}
                  onClick={() => setDemoAccess("org")}
                >
                  Anyone at acme.com
                </button>
                <button
                  class={`lp-seg-btn ${demoAccess() === "public" ? "active" : ""}`}
                  onClick={() => setDemoAccess("public")}
                >
                  Public
                </button>
              </div>
              <div class="lp-share-note">
                {demoAccess() === "restricted"
                  ? "Only invited people can open. Unauthenticated traffic is blocked at the Go IAP before compute wakes."
                  : demoAccess() === "org"
                    ? "Anyone signed in with @acme.com passes SSO automatically. Zero login code in your app."
                    : "Open link access. Still isolated on its own subdomain with Varlock log redaction."}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Hairline Bento Grid (Vercel / Polar style) */}
      <section id="how" class="lp-container lp-block">
        <div class="lp-bento">
          <div class="lp-cell">
            <div class="lp-num">01 / IDENTITY-AWARE PROXY</div>
            <h3>Zero login code.</h3>
            <p>
              A stateless Go proxy sits in front of every app on its own <code>*.apps.easier.sh</code> origin.
              Your code just reads <code>X-Easier-User-Email</code>.
            </p>
          </div>
          <div class="lp-cell">
            <div class="lp-num">02 / UNTRUSTED &amp; AGENT CODE</div>
            <h3>Safe by structure.</h3>
            <p>
              Varlock scans every deploy for leaked keys, redacts <code>@sensitive</code> secrets from stdout,
              and requires human click-to-approve before an agent can widen sharing.
            </p>
          </div>
          <div class="lp-cell">
            <div class="lp-num">03 / HOSTED OR BYOC AWS</div>
            <h3>Your AWS, minus the noise.</h3>
            <p>
              S3, KMS, Fargate, Aurora 0-ACU, and a zero-NAT egress proxy. Start hosted in seconds,
              or drop our open-source CloudFormation into your own AWS account.
            </p>
          </div>
        </div>
      </section>

      {/* MCP Guide */}
      <section id="mcp" class="lp-container lp-block">
        <div class="lp-split">
          <div>
            <div class="lp-num">AGENT-NATIVE WORKFLOW</div>
            <h2 class="lp-h2">Built for OpenCode &amp; Claude Code.</h2>
            <p class="lp-p">
              Connect <code>easier-mcp</code> once. Your agent can deploy directories, read{" "}
              <code>.env.schema</code> without ever seeing secret values, tail redacted logs,
              roll back releases, and hand you a 1-click approval link to share with colleagues.
            </p>
            <div class="lp-prompt-box">
              <div class="lp-mono-dim" style={{ "margin-bottom": "0.35rem" }}>EXAMPLE PROMPT</div>
              "Build a PR turnaround tracker with SQLite, deploy it to Easier, and ask me to approve sharing it with @acme.com."
            </div>
          </div>

          <div class="lp-code-panel">
            <div class="lp-pane-bar">
              <div class="lp-tabs">
                <button class={`lp-tab ${mcpTab() === "opencode" ? "active" : ""}`} onClick={() => setMcpTab("opencode")}>
                  OpenCode
                </button>
                <button class={`lp-tab ${mcpTab() === "claude" ? "active" : ""}`} onClick={() => setMcpTab("claude")}>
                  Claude Code
                </button>
                <button class={`lp-tab ${mcpTab() === "cli" ? "active" : ""}`} onClick={() => setMcpTab("cli")}>
                  CLI
                </button>
              </div>
              <button class="lp-copy-btn" onClick={copySnippet}>
                {copied() ? "Copied" : "Copy"}
              </button>
            </div>
            <pre class="lp-pre">{activeSnippet()}</pre>
          </div>
        </div>
      </section>

      {/* Pricing */}
      <section id="pricing" class="lp-container lp-block">
        <div class="lp-pricing-head">
          <div class="lp-num">PRICING</div>
          <h2 class="lp-h2">Viewers are always free.</h2>
          <p class="lp-p" style={{ margin: "0.4rem 0 0" }}>
            Open-source Data Plane &amp; CLI. Pay per builder—never tax sharing a link with teammates.
          </p>
        </div>

        <div class="lp-bento">
          <div class="lp-cell lp-tier">
            <div>
              <div class="lp-num">HOBBY</div>
              <div class="lp-tier-price">$0 <span>/ month</span></div>
              <p class="lp-p">Personal tools and weekend builds.</p>
              <ul class="lp-ul">
                <li>Up to 5 hosted apps</li>
                <li>Magic Link auth &amp; Go IAP</li>
                <li>MCP server &amp; CLI</li>
                <li>Varlock secret scanning</li>
              </ul>
            </div>
            <button class="lp-btn-outline" style={{ width: "100%" }} onClick={() => setShowAuthModal(true)}>
              Start free
            </button>
          </div>

          <div class="lp-cell lp-tier lp-tier-pro">
            <div>
              <div class="lp-num">PRO</div>
              <div class="lp-tier-price">$15 <span>/ builder / mo</span></div>
              <p class="lp-p">For builders sharing tools across a team.</p>
              <ul class="lp-ul">
                <li>Unlimited hosted apps</li>
                <li>Unlimited free viewers</li>
                <li>Full-stack SQLite + backups</li>
                <li>Webhooks, Crons &amp; custom domains</li>
              </ul>
            </div>
            <button class="lp-btn-white" style={{ width: "100%" }} onClick={() => setShowAuthModal(true)}>
              Start Pro
            </button>
          </div>

          <div class="lp-cell lp-tier">
            <div>
              <div class="lp-num">TEAM BYOC</div>
              <div class="lp-tier-price">$25 <span>/ builder / mo</span></div>
              <p class="lp-p">Runs inside your company's AWS account.</p>
              <ul class="lp-ul">
                <li>Zero-NAT CloudFormation bootstrap</li>
                <li>Managed HTTP &amp; DB Connectors</li>
                <li>Okta / Google / Entra SAML + SCIM</li>
                <li>Admin Kill Switch &amp; Audit Logs</li>
              </ul>
            </div>
            <button class="lp-btn-outline" style={{ width: "100%" }} onClick={() => setShowAuthModal(true)}>
              Connect AWS
            </button>
          </div>
        </div>
      </section>

      <footer class="lp-container lp-foot">
        <span>easier.sh — Open-source Small Software Cloud on AWS</span>
        <a href="https://github.com/Siemko/easier" target="_blank" rel="noreferrer">github.com/Siemko/easier</a>
      </footer>

      {/* Clean Magic Link Sign-In Modal */}
      <Show when={showAuthModal()}>
        <div class="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) setShowAuthModal(false); }}>
          <div class="lp-modal">
            <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center", "margin-bottom": "1.25rem" }}>
              <span class="lp-logo"><span class="lp-dot" /> easier.sh</span>
              <button class="lp-copy-btn" onClick={() => setShowAuthModal(false)}>Esc</button>
            </div>
            <h2 style={{ margin: "0 0 0.35rem", "font-size": "1.2rem", "letter-spacing": "-0.02em" }}>Sign in with Magic Link</h2>
            <p style={{ margin: "0 0 1.25rem", color: "#888", "font-size": "0.88rem" }}>
              No passwords. We'll email you a single-use sign-in link.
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
                class="lp-input"
                type="email"
                value={props.loginEmail}
                onInput={(e) => props.onEmailInput(e.currentTarget.value)}
                placeholder="you@company.com"
                autofocus
              />
              <button class="lp-btn-white" onClick={() => void props.onRequestMagicLink(props.loginEmail)}>
                Continue
              </button>
            </div>
          </div>
        </div>
      </Show>
    </div>
  );
}
