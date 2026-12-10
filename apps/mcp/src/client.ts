import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

const IGNORED_NAMES = new Set([".git", "node_modules", ".turbo", ".easier-dev", ".DS_Store"]);

export const DEFAULT_API_URL = "https://api.easier.sh";
const DEFAULT_DEV_EMAIL = "alice@acme.com";

export type DeployFileContent = string | { readonly encoding: "base64"; readonly content: string };

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function encodeFileContent(bytes: Uint8Array): DeployFileContent {
  if (!bytes.includes(0)) {
    try {
      return utf8Decoder.decode(bytes);
    } catch {}
  }
  return { encoding: "base64", content: Buffer.from(bytes).toString("base64") };
}

export function isLocalApiUrl(apiUrl: string): boolean {
  try {
    const host = new URL(apiUrl).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

export interface EasierMcpClientOptions {
  readonly apiUrl: string;
  readonly agentToken?: string;
  /** Email used for dev-only login when no token is given; only allowed against a local Control Plane. */
  readonly devEmail?: string;
  readonly fetchImpl?: typeof fetch;
}

export function mcpClientOptionsFromEnv(env: Record<string, string | undefined> = process.env): EasierMcpClientOptions {
  return {
    apiUrl: env["EASIER_API_URL"] || DEFAULT_API_URL,
    agentToken: env["EASIER_AGENT_TOKEN"] || env["EASIER_TOKEN"] || undefined,
    devEmail: env["EASIER_DEV_EMAIL"] || env["EASIER_AGENT_EMAIL"] || DEFAULT_DEV_EMAIL,
  };
}

export class EasierMcpClient {
  private readonly apiUrl: string;
  private readonly devEmail: string;
  private readonly doFetch: typeof fetch;
  private token: string | null;

  constructor(options: EasierMcpClientOptions) {
    this.apiUrl = options.apiUrl.replace(/\/$/, "");
    this.devEmail = options.devEmail ?? DEFAULT_DEV_EMAIL;
    this.token = options.agentToken ?? null;
    this.doFetch = options.fetchImpl ?? fetch;
    if (!this.token && !isLocalApiUrl(this.apiUrl)) {
      throw new Error(
        `EASIER_AGENT_TOKEN is required for ${this.apiUrl}. Sign in at https://www.easier.sh, create a CLI / agent token in the dashboard, and set EASIER_AGENT_TOKEN in your MCP server config.`,
      );
    }
  }

  private async ensureAgentToken(): Promise<string> {
    if (this.token) return this.token;
    const res = await this.doFetch(`${this.apiUrl}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: this.devEmail,
        actor_type: "agent",
      }),
    });
    if (!res.ok) {
      throw new Error(`Agent authentication failed (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as { token: string };
    this.token = data.token;
    return this.token;
  }

  async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ readonly status: number; readonly ok: boolean; readonly data: T }> {
    const token = await this.ensureAgentToken();
    const res = await this.doFetch(`${this.apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    return { status: res.status, ok: res.ok, data: parsed as T };
  }
}

export function collectDeployableFiles(targetPath: string): {
  readonly defaultName: string;
  readonly files: Record<string, DeployFileContent>;
} {
  const abs = resolve(targetPath);
  if (!existsSync(abs)) {
    throw new Error(`Path not found: ${abs}`);
  }
  const stat = statSync(abs);
  if (stat.isFile()) {
    return {
      defaultName: basename(abs).replace(/\.[^.]+$/, ""),
      files: { "index.html": encodeFileContent(readFileSync(abs)) },
    };
  }

  const files: Record<string, DeployFileContent> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_NAMES.has(entry.name)) continue;
      if (entry.name === ".env" || entry.name.startsWith(".env.local") || entry.name.endsWith(".local")) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(abs, full).replaceAll("\\", "/");
        files[rel] = encodeFileContent(readFileSync(full));
      }
    }
  };
  walk(abs);
  return { defaultName: basename(abs), files };
}
