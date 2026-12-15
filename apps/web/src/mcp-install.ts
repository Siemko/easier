/**
 * Install instructions for the `easier-sh-mcp` stdio server, one per agent harness. The server defaults to
 * https://api.easier.sh, so the only thing a harness has to pass is the agent token.
 */

export const MCP_PACKAGE = "easier-sh-mcp";
export const TOKEN_PLACEHOLDER = "<your-agent-token>";
/** The Claude Code plugin marketplace in this repository (`.claude-plugin/marketplace.json`). */
export const PLUGIN_MARKETPLACE = "Siemko/easier";
/** VS Code prompts for the token (a password input) instead of a link or a committed file holding it. */
const VSCODE_TOKEN_INPUT = "easier_agent_token";
const VSCODE_INPUTS = [
  {
    type: "promptString",
    id: VSCODE_TOKEN_INPUT,
    description: "Easier agent token (www.easier.sh → Settings)",
    password: true,
  },
];

export type HarnessId =
  | "claude-code"
  | "codex"
  | "cursor"
  | "vscode"
  | "gemini"
  | "opencode"
  | "windsurf"
  | "zed"
  | "claude-desktop"
  | "other";

export interface InstallStep {
  /** What to do, in one sentence. */
  readonly title: string;
  /** Config file the snippet goes into, when there is one. */
  readonly file?: string;
  readonly code: string;
}

export interface Harness {
  readonly id: HarnessId;
  readonly name: string;
  /** Two-letter monogram shown in the picker. */
  readonly mark: string;
  readonly kind: "cli" | "ide" | "app" | "any";
  readonly steps: readonly InstallStep[];
  /** One-click install link, for harnesses that support one. */
  readonly deepLink?: { readonly label: string; readonly href: string };
}

const env = (token: string) => ({ EASIER_AGENT_TOKEN: token });
const stdio = (token: string) => ({ command: "npx", args: ["-y", MCP_PACKAGE], env: env(token) });
const json = (value: unknown) => JSON.stringify(value, null, 2);

/** Base64 of UTF-8 JSON (Cursor's deep-link `config` parameter). */
function base64Json(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function buildHarnesses(token: string = TOKEN_PLACEHOLDER): readonly Harness[] {
  return [
    {
      id: "claude-code",
      name: "Claude Code",
      mark: "CC",
      kind: "cli",
      steps: [
        {
          title: "Add the server from your terminal",
          code: `claude mcp add easier --scope user \\\n  -e EASIER_AGENT_TOKEN=${token} \\\n  -- npx -y ${MCP_PACKAGE}`,
        },
        { title: "Check it's connected", code: "claude mcp list" },
        {
          title: "Or install the Easier plugin: the server plus a deploy-and-share skill (it asks for the token)",
          code: `/plugin marketplace add ${PLUGIN_MARKETPLACE}\n/plugin install easier@easier`,
        },
      ],
    },
    {
      id: "codex",
      name: "Codex",
      mark: "CX",
      kind: "cli",
      steps: [
        {
          title: "Add the server from your terminal",
          code: `codex mcp add easier \\\n  --env EASIER_AGENT_TOKEN=${token} \\\n  -- npx -y ${MCP_PACKAGE}`,
        },
        {
          title: "Or add it to your Codex config",
          file: "~/.codex/config.toml",
          code: `[mcp_servers.easier]\ncommand = "npx"\nargs = ["-y", "${MCP_PACKAGE}"]\nenv = { EASIER_AGENT_TOKEN = "${token}" }`,
        },
      ],
    },
    {
      id: "cursor",
      name: "Cursor",
      mark: "CU",
      kind: "ide",
      deepLink: {
        label: "Add to Cursor",
        href: `cursor://anysphere.cursor-deeplink/mcp/install?name=easier&config=${encodeURIComponent(base64Json(stdio(token)))}`,
      },
      steps: [
        {
          title: "Or add it to your Cursor MCP config",
          file: "~/.cursor/mcp.json",
          code: json({ mcpServers: { easier: stdio(token) } }),
        },
      ],
    },
    {
      id: "vscode",
      name: "VS Code",
      mark: "VS",
      kind: "ide",
      deepLink: {
        label: "Install in VS Code",
        // The form the README and docs/agents.md use: VS Code asks for the token when it installs the server.
        href:
          "https://vscode.dev/redirect/mcp/install?name=easier" +
          `&inputs=${encodeURIComponent(JSON.stringify(VSCODE_INPUTS))}` +
          `&config=${encodeURIComponent(JSON.stringify(stdio(`\${input:${VSCODE_TOKEN_INPUT}}`)))}`,
      },
      steps: [
        {
          title: "Or add it from your terminal",
          code: `code --add-mcp '${JSON.stringify({ name: "easier", ...stdio(token) })}'`,
        },
        {
          title: "Or commit it to your workspace: each person is asked for their own token",
          file: ".vscode/mcp.json",
          code: json({
            inputs: VSCODE_INPUTS,
            servers: { easier: { type: "stdio", ...stdio(`\${input:${VSCODE_TOKEN_INPUT}}`) } },
          }),
        },
      ],
    },
    {
      id: "gemini",
      name: "Gemini CLI",
      mark: "GE",
      kind: "cli",
      steps: [
        {
          title: "Add the server to your Gemini settings",
          file: "~/.gemini/settings.json",
          code: json({ mcpServers: { easier: stdio(token) } }),
        },
        { title: "Check it's connected (run inside Gemini CLI)", code: "/mcp" },
      ],
    },
    {
      id: "opencode",
      name: "OpenCode",
      mark: "OC",
      kind: "cli",
      steps: [
        {
          title: "Add the server to your OpenCode config",
          file: "~/.config/opencode/opencode.json",
          code: json({
            $schema: "https://opencode.ai/config.json",
            mcp: {
              easier: { type: "local", command: ["npx", "-y", MCP_PACKAGE], environment: env(token), enabled: true },
            },
          }),
        },
      ],
    },
    {
      id: "windsurf",
      name: "Windsurf",
      mark: "WS",
      kind: "ide",
      steps: [
        {
          title: "Add the server to your Windsurf MCP config",
          file: "~/.codeium/windsurf/mcp_config.json",
          code: json({ mcpServers: { easier: stdio(token) } }),
        },
      ],
    },
    {
      id: "zed",
      name: "Zed",
      mark: "ZD",
      kind: "ide",
      steps: [
        {
          title: "Add a context server to your Zed settings",
          file: "~/.config/zed/settings.json",
          code: json({ context_servers: { easier: stdio(token) } }),
        },
      ],
    },
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      mark: "CD",
      kind: "app",
      steps: [
        {
          title: "Settings → Developer → Edit Config, then add",
          file: "claude_desktop_config.json",
          code: json({ mcpServers: { easier: stdio(token) } }),
        },
      ],
    },
    {
      id: "other",
      name: "Any MCP client",
      mark: "··",
      kind: "any",
      steps: [
        {
          title: "Run the stdio server with your agent token",
          code: `EASIER_AGENT_TOKEN=${token} npx -y ${MCP_PACKAGE}`,
        },
        {
          title: "Most clients accept this shape",
          code: json({ mcpServers: { easier: stdio(token) } }),
        },
      ],
    },
  ];
}

export const HARNESS_IDS: readonly HarnessId[] = buildHarnesses().map((h) => h.id);

export function isHarnessId(value: string | null | undefined): value is HarnessId {
  return !!value && (HARNESS_IDS as readonly string[]).includes(value);
}
