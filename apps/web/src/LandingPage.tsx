import { createMemo, createSignal, For, Show } from "solid-js";
import { writeClipboard } from "./clipboard.ts";
import { SETUP_GUIDE_URL } from "./design-partner.ts";
import { DesignPartnerDialog } from "./DesignPartnerDialog.tsx";
import { FAQ } from "./faq.ts";
import { buildHarnesses, isHarnessId, type HarnessId } from "./mcp-install.ts";
import { closeOnEscape } from "./modal.ts";

const INSTALL_COMMANDS = {
  unix: "curl -fsSL https://easier.sh/install.sh | sh",
  win: "irm https://easier.sh/install.ps1 | iex",
} as const;

const AGENT_TOOLS = [
  "Deploy a directory",
  "Read .env.schema (never secret values)",
  "Tail redacted logs",
  "Roll back a release",
  "Request a share approval",
];

/** `?client=` selects a harness, like a shareable deep link to its install steps. */
function initialHarness(): HarnessId {
  if (typeof window === "undefined") return "claude-code";
  const fromUrl = new URLSearchParams(window.location.search).get("client");
  return isHarnessId(fromUrl) ? fromUrl : "claude-code";
}

function rememberHarness(id: HarnessId): void {
  try {
    const url = new URL(window.location.href);
    url.searchParams.set("client", id);
    window.history.replaceState(window.history.state, "", url);
  } catch {
    // Non-browser environments (tests) have nothing to remember.
  }
}

export function LandingPage(props: {
  readonly loginEmail: string;
  readonly onEmailInput: (v: string) => void;
  readonly onRequestMagicLink: (email: string) => Promise<void>;
  readonly statusMsg: string;
  readonly errorMsg: string;
  readonly magicLinkPreview: string;
  /** The API's "Continue with Google" form action, when it offers Google sign-in ('' otherwise). */
  readonly googleSignInUrl: string;
}) {
  const [showAuthModal, setShowAuthModal] = createSignal(false);
  closeOnEscape(showAuthModal, () => setShowAuthModal(false));
  const [installOs, setInstallOs] = createSignal<keyof typeof INSTALL_COMMANDS>("unix");
  const [demoAccess, setDemoAccess] = createSignal<"restricted" | "org" | "public">("restricted");
  // The last copy button used, and whether the browser let it copy.
  const [copied, setCopied] = createSignal<{ readonly key: string; readonly ok: boolean } | null>(null);

  const harnesses = buildHarnesses();
  const [harnessId, setHarnessId] = createSignal<HarnessId>(initialHarness());
  const harness = createMemo(() => harnesses.find((h) => h.id === harnessId()) ?? harnesses[0]!);
  const selectHarness = (id: HarnessId) => {
    setHarnessId(id);
    rememberHarness(id);
  };

  const copy = (key: string, text: string) => {
    const done = (ok: boolean) => {
      const result = { key, ok };
      setCopied(result);
      setTimeout(() => setCopied((c) => (c === result ? null : c)), ok ? 1800 : 4000);
    };
    writeClipboard(text).then(() => done(true), () => done(false));
  };
  const copyLabel = (key: string) => (copied()?.key === key ? (copied()!.ok ? "Copied" : "Copy failed") : "Copy");
  const openAuth = () => setShowAuthModal(true);

  return (
    <div class="lp">
      <header class="lp-header">
        <div class="lp-container lp-header-row">
          <a href="#" class="lp-logo">
            <span class="lp-dot" />
            <span>easier.sh</span>
          </a>
          <nav class="lp-links">
            <a href="#how">How it works</a>
            <a href="#mcp">Agents</a>
            <a href="#pricing">Pricing</a>
            <a href="#faq">FAQ</a>
            <a href="https://github.com/Siemko/easier" target="_blank" rel="noreferrer">GitHub</a>
          </nav>
          <div class="lp-header-actions">
            <button class="lp-btn-text" onClick={openAuth}>Sign in</button>
            <button class="lp-btn-white" onClick={openAuth}>Start free</button>
          </div>
        </div>
      </header>

      <main>
        <section class="lp-hero" aria-labelledby="lp-hero-title">
          <div class="lp-glow" aria-hidden="true" />
          <div class="lp-container">
            <div class="lp-badge">
              <span class="lp-badge-dot" />
              Internal tools · deployed to AWS
            </div>
            <h1 id="lp-hero-title" class="lp-title">
              Deploy on AWS.
              <br />
              <span class="lp-grad">Share like a Google Doc.</span>
            </h1>
            <p class="lp-lead">
              AI agents made building internal tools trivial. Shipping them still means a VPC, three IAM roles and an
              OAuth callback. Easier deploys your app to AWS in one command, puts sign-in in front of it, and lets you
              share it by email or company domain.
            </p>
            <div class="lp-cta-row">
              <button class="lp-btn-primary lp-btn-md" onClick={openAuth}>
                Deploy your first app
              </button>
              <a href="#mcp" class="lp-btn-outline lp-btn-md">
                Connect your agent <span aria-hidden="true">→</span>
              </a>
            </div>

            <div class="lp-install-bar">
              <div class="lp-tabs" role="tablist" aria-label="Operating system">
                <button
                  role="tab"
                  aria-selected={installOs() === "unix"}
                  class={`lp-tab ${installOs() === "unix" ? "active" : ""}`}
                  onClick={() => setInstallOs("unix")}
                >
                  macOS / Linux
                </button>
                <button
                  role="tab"
                  aria-selected={installOs() === "win"}
                  class={`lp-tab ${installOs() === "win" ? "active" : ""}`}
                  onClick={() => setInstallOs("win")}
                >
                  Windows
                </button>
              </div>
              <code class="lp-install-cmd">
                <span class="lp-prompt">{installOs() === "unix" ? "$" : ">"}</span> {INSTALL_COMMANDS[installOs()]}
              </code>
              <button class="lp-copy-btn" onClick={() => copy("install", INSTALL_COMMANDS[installOs()])}>
                {copyLabel("install")}
              </button>
            </div>

            <div class="lp-preview">
              <div class="lp-preview-pane">
                <div class="lp-pane-bar">
                  <span class="lp-traffic" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span class="lp-mono-dim">TERMINAL · eu-west-1</span>
                </div>
                <div class="lp-term">
                  <div>
                    <span class="lp-prompt">$</span> easier deploy ./sprint-board
                  </div>
                  <div class="lp-dim">  varlock scan ........... 0 secrets leaked</div>
                  <div class="lp-dim">  build (vite + sqlite) .. 1.8s</div>
                  <div class="lp-dim">  origin ................. sprint-board.easierapps.online</div>
                  <div class="lp-term-live">
                    <span class="lp-ok">✓ Live</span> <span class="lp-dim">({demoAccess()})</span>{" "}
                    <span class="lp-link">https://sprint-board.easierapps.online</span>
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
                    <span class="lp-avatar">A</span>
                    <span class="lp-share-email">alice@acme.com</span>
                    <span class="lp-tag">Owner</span>
                  </div>
                  <div class="lp-share-row">
                    <span class="lp-avatar lp-avatar-alt">B</span>
                    <span class="lp-share-email">bob@acme.com</span>
                    <span class="lp-tag">Editor</span>
                  </div>
                  <div class="lp-share-seg" role="radiogroup" aria-label="General access">
                    <button
                      role="radio"
                      aria-checked={demoAccess() === "restricted"}
                      class={`lp-seg-btn ${demoAccess() === "restricted" ? "active" : ""}`}
                      onClick={() => setDemoAccess("restricted")}
                    >
                      Restricted
                    </button>
                    <button
                      role="radio"
                      aria-checked={demoAccess() === "org"}
                      class={`lp-seg-btn ${demoAccess() === "org" ? "active" : ""}`}
                      onClick={() => setDemoAccess("org")}
                    >
                      Anyone at acme.com
                    </button>
                    <button
                      role="radio"
                      aria-checked={demoAccess() === "public"}
                      class={`lp-seg-btn ${demoAccess() === "public" ? "active" : ""}`}
                      onClick={() => setDemoAccess("public")}
                    >
                      Public
                    </button>
                  </div>
                  <div class="lp-share-note">
                    {demoAccess() === "restricted"
                      ? "Only people you invite can open it. Everyone else is stopped at the proxy before your app even wakes up."
                      : demoAccess() === "org"
                        ? "Anyone signed in with an @acme.com account gets in automatically. No login code in your app."
                        : "Anyone with the link can open it. It still runs on its own isolated subdomain, with secrets kept out of logs."}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <section id="how" class="lp-container lp-block">
          <div class="lp-section-head">
            <div class="lp-num">HOW IT WORKS</div>
            <h2 class="lp-h2">Everything between “it works on my machine” and “here’s the link”.</h2>
          </div>
          <div class="lp-bento">
            <div class="lp-cell">
              <div class="lp-icon" aria-hidden="true">01</div>
              <div class="lp-num">IDENTITY-AWARE PROXY</div>
              <h3>Zero login code.</h3>
              <p>
                Every app gets its own <code>*.easierapps.online</code> subdomain, on a domain apart from easier.sh, behind
                an identity-aware proxy. Your code just reads the <code>X-Easier-User-Email</code> header.
              </p>
            </div>
            <div class="lp-cell">
              <div class="lp-icon" aria-hidden="true">02</div>
              <div class="lp-num">UNTRUSTED &amp; AGENT CODE</div>
              <h3>Safe by structure.</h3>
              <p>
                Every deploy is scanned for leaked keys, secrets marked <code>@sensitive</code> are redacted from logs,
                and an agent can't widen sharing until a human approves it.
              </p>
            </div>
            <div class="lp-cell">
              <div class="lp-icon" aria-hidden="true">03</div>
              <div class="lp-num">HOSTED OR BYOC AWS</div>
              <h3>Your AWS, minus the noise.</h3>
              <p>
                Built on S3, KMS, Fargate and Aurora Serverless, with no NAT gateway bill. Start on our hosted cloud in
                seconds, or run the open-source CloudFormation stack in your own AWS account.
              </p>
            </div>
          </div>
        </section>

        <section id="mcp" class="lp-container lp-block">
          <div class="lp-section-head">
            <div class="lp-num">MCP SERVER</div>
            <h2 class="lp-h2">
              Built for <span class="lp-grad">your agents.</span>
            </h2>
            <p class="lp-p lp-section-lead">
              Connect the <code>easier-sh-mcp</code> server once and your agent can deploy, debug and roll back on its
              own, in Claude Code, Codex, Cursor, VS Code or any MCP client. Widening access always comes back to you as
              a one-click approval.
            </p>
          </div>

          <div class="lp-agents">
            <div class="lp-harness-list" role="tablist" aria-label="Agent harness">
              <For each={harnesses}>
                {(h) => (
                  <button
                    role="tab"
                    aria-selected={harnessId() === h.id}
                    class={`lp-harness ${harnessId() === h.id ? "active" : ""}`}
                    onClick={() => selectHarness(h.id)}
                  >
                    <span class="lp-harness-mark" aria-hidden="true">
                      {h.mark}
                    </span>
                    <span class="lp-harness-name">{h.name}</span>
                    <span class="lp-harness-kind">{h.kind === "any" ? "stdio" : h.kind}</span>
                  </button>
                )}
              </For>
            </div>

            <div class="lp-install-panel" role="tabpanel">
              <div class="lp-install-head">
                <div>
                  <div class="lp-num">INSTALL IN</div>
                  <h3 class="lp-install-title">{harness().name}</h3>
                </div>
                <Show when={harness().deepLink}>
                  {(link) => (
                    <a class="lp-btn-white lp-btn-sm" href={link().href}>
                      {link().label}
                    </a>
                  )}
                </Show>
              </div>

              <ol class="lp-steps">
                <li class="lp-step">
                  <span class="lp-step-num">1</span>
                  <div class="lp-step-body">
                    <div class="lp-step-title">Create an agent token</div>
                    <p class="lp-step-note">
                      Sign in and click <strong>Agent token</strong> in the dashboard. Agent tokens can deploy, but can
                      never widen sharing without you.
                    </p>
                    <button class="lp-btn-outline lp-btn-sm" onClick={openAuth}>
                      Get a token
                    </button>
                  </div>
                </li>
                <For each={harness().steps}>
                  {(step, i) => (
                    <li class="lp-step">
                      <span class="lp-step-num">{i() + 2}</span>
                      <div class="lp-step-body">
                        <div class="lp-step-title">{step.title}</div>
                        <div class="lp-code">
                          <div class="lp-code-bar">
                            <span class="lp-mono-dim">{step.file ?? "terminal"}</span>
                            <button
                              class="lp-copy-btn"
                              onClick={() => copy(`${harness().id}:${i()}`, step.code)}
                            >
                              {copyLabel(`${harness().id}:${i()}`)}
                            </button>
                          </div>
                          <pre class="lp-pre">{step.code}</pre>
                        </div>
                      </div>
                    </li>
                  )}
                </For>
              </ol>
            </div>
          </div>

          <div class="lp-agent-foot">
            <div class="lp-chips">
              <For each={AGENT_TOOLS}>{(t) => <span class="lp-chip">{t}</span>}</For>
            </div>
            <div class="lp-prompt-box">
              <div class="lp-mono-dim">TRY ASKING</div>
              “Build a PR turnaround tracker with SQLite, deploy it to Easier, and ask me to approve sharing it with
              @acme.com.”
            </div>
          </div>
        </section>

        <section id="pricing" class="lp-container lp-block">
          <div class="lp-section-head">
            <div class="lp-num">PRICING</div>
            <h2 class="lp-h2">Viewers are always free.</h2>
            <p class="lp-p lp-section-lead">
              Share with as many people as you like on every plan. You pay only when the tools you share start to
              matter. The data plane and CLI are open source.
            </p>
          </div>

          {/* Limits match apps/control-plane/src/plans.ts. List only what ships today; upcoming features go in a
              note (the Company tier's, or the plan-neutral one below the tiers) until they're live. */}
          <div class="lp-tiers">
            <div class="lp-tier">
              <div>
                <h3 class="lp-num lp-tier-name">Free</h3>
                <div class="lp-tier-price">
                  $0 <span>/ month</span>
                </div>
                <p class="lp-p">Make tools and share them with your team.</p>
                <ul class="lp-ul">
                  <li>10 apps, shared with unlimited people</li>
                  <li>Share by email or company domain; public links after a quick review (3 public apps)</li>
                  <li>SQLite apps that sleep when idle, backed up daily</li>
                  <li>Deploy from any agent (MCP), the CLI or the browser</li>
                  <li>Google and magic-link sign-in, secret and phishing scan on every deploy</li>
                </ul>
              </div>
              <button class="lp-btn-outline lp-btn-block" onClick={openAuth}>
                Start free
              </button>
            </div>

            <div class="lp-tier lp-tier-pro">
              <div>
                <div class="lp-tier-top">
                  <h3 class="lp-num lp-tier-name">Pro</h3>
                  <span class="lp-pill">For tools people rely on</span>
                </div>
                <div class="lp-tier-price">
                  $12 <span>/ month</span>
                </div>
                <p class="lp-tier-alt">or $120 / year</p>
                <p class="lp-p">Everything in Free, with room for tools your team uses every day.</p>
                <ul class="lp-ul">
                  <li>100 apps, every one can be public</li>
                  <li>10 database apps awake at once, 1 always on</li>
                  <li>3,000 build minutes a month and 20 GB of storage</li>
                  <li>Viewers still free, however many</li>
                </ul>
              </div>
              <button class="lp-btn-primary lp-btn-block" onClick={openAuth}>
                Start with Free, upgrade anytime
              </button>
            </div>

            <div class="lp-tier">
              <div>
                <h3 class="lp-num lp-tier-name">Company</h3>
                <div class="lp-tier-price">
                  Your AWS <span>/ design partners</span>
                </div>
                <p class="lp-p">Easier inside your company's own AWS account.</p>
                <ul class="lp-ul">
                  <li>One CloudFormation stack, no NAT gateway</li>
                  <li>Apps and their data stay in your AWS account; our hosted control plane runs deploys and sign-in</li>
                  <li>Any agent your teams already use</li>
                  <li>Open source, no lock-in</li>
                </ul>
                <p class="lp-tier-note">On the roadmap with design partners: SSO + SCIM, custom domains, managed connectors.</p>
              </div>
              <div class="lp-tier-actions">
                <DesignPartnerDialog />
                <a class="lp-tier-link" href={SETUP_GUIDE_URL} target="_blank" rel="noreferrer">
                  Read the setup guide
                </a>
              </div>
            </div>
          </div>
          {/* Built but off in production, and not decided per plan: so under no plan. */}
          <p class="lp-tiers-note">Coming soon: scheduled cron jobs, deploys from GitHub with PR previews.</p>
        </section>

        <section id="faq" class="lp-container lp-block" aria-labelledby="lp-faq-title">
          <div class="lp-section-head">
            <div class="lp-num">FAQ</div>
            <h2 id="lp-faq-title" class="lp-h2">
              Questions, answered.
            </h2>
          </div>
          <div class="lp-faq">
            <For each={FAQ}>
              {(entry) => (
                <details class="lp-faq-item">
                  <summary>
                    <h3>{entry.question}</h3>
                  </summary>
                  <p>{entry.answer}</p>
                </details>
              )}
            </For>
          </div>
        </section>

        <section class="lp-container lp-block">
          <div class="lp-final">
            <h2 class="lp-h2">Ship the tool. Send the link. Go home.</h2>
            <p class="lp-p">Free for personal projects. No VPC, no IAM roles, no OAuth callback.</p>
            <div class="lp-cta-row lp-cta-center">
              <button class="lp-btn-primary lp-btn-md" onClick={openAuth}>
                Deploy your first app
              </button>
              <a href="#mcp" class="lp-btn-outline lp-btn-md">
                Connect your agent
              </a>
            </div>
          </div>
        </section>
      </main>

      <footer class="lp-container lp-foot">
        <span class="lp-logo lp-logo-sm">
          <span class="lp-dot" /> easier.sh
        </span>
        <span>The open-source cloud for internal tools on AWS</span>
        <span class="lp-foot-links">
          <a href="/terms">Terms</a>
          <a href="/privacy">Privacy</a>
          <a href="https://github.com/Siemko/easier" target="_blank" rel="noreferrer">
            github.com/Siemko/easier
          </a>
        </span>
      </footer>

      <Show when={showAuthModal()}>
        <div
          class="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowAuthModal(false);
          }}
        >
          <div class="lp-modal" role="dialog" aria-modal="true" aria-labelledby="lp-auth-title">
            <div class="lp-modal-top">
              <span class="lp-logo">
                <span class="lp-dot" /> easier.sh
              </span>
              <button class="lp-copy-btn" onClick={() => setShowAuthModal(false)}>
                Esc
              </button>
            </div>
            <h2 id="lp-auth-title" class="lp-modal-title">
              Sign in to Easier
            </h2>
            <p class="lp-modal-sub">
              {props.googleSignInUrl
                ? "No passwords. Continue with Google, or we'll email you a single-use sign-in link."
                : "No passwords. We'll email you a single-use sign-in link."}
            </p>
            <Show when={props.errorMsg}>
              <div class="banner banner-err">{props.errorMsg}</div>
            </Show>
            <Show when={props.statusMsg}>
              <div class="banner banner-ok">
                <div>{props.statusMsg}</div>
                <Show when={props.magicLinkPreview}>
                  <div style={{ "margin-top": "0.45rem" }}>
                    <a href={props.magicLinkPreview} class="lp-dev-link">
                      Open Magic Link (Local Dev) →
                    </a>
                  </div>
                </Show>
              </div>
            </Show>
            <Show when={props.googleSignInUrl}>
              {/* A top-level form post to the API, which sends the browser on to Google and back to the dashboard. */}
              <form method="post" action={props.googleSignInUrl}>
                <button type="submit" class="lp-btn-google">
                  <svg aria-hidden="true" width="18" height="18" viewBox="0 0 48 48">
                    <path
                      fill="#EA4335"
                      d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                    />
                    <path
                      fill="#4285F4"
                      d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                    />
                    <path
                      fill="#FBBC05"
                      d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                    />
                    <path
                      fill="#34A853"
                      d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                    />
                  </svg>
                  Continue with Google
                </button>
              </form>
              <div class="lp-or">or</div>
            </Show>
            <form
              class="lp-modal-form"
              onSubmit={(e) => {
                e.preventDefault();
                void props.onRequestMagicLink(props.loginEmail);
              }}
            >
              <input
                class="lp-input"
                type="email"
                aria-label="Email"
                autocomplete="email"
                value={props.loginEmail}
                onInput={(e) => props.onEmailInput(e.currentTarget.value)}
                placeholder="you@company.com"
                autofocus
              />
              <button type="submit" class="lp-btn-primary">
                Continue
              </button>
            </form>
            <p class="lp-modal-legal">
              By continuing, you agree to the <a href="/terms">Terms of Service</a> and acknowledge the{" "}
              <a href="/privacy">Privacy Policy</a>.
            </p>
          </div>
        </div>
      </Show>
    </div>
  );
}
