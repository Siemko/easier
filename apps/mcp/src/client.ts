import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

const IGNORED_NAMES = new Set([".git", "node_modules", ".turbo", ".easier-dev", ".DS_Store"]);

export interface EasierMcpClientOptions {
  readonly apiUrl: string;
  readonly agentEmail: string;
  readonly agentToken?: string;
  readonly fetchImpl?: typeof fetch;
}

export class EasierMcpClient {
  private readonly apiUrl: string;
  private readonly agentEmail: string;
  private readonly doFetch: typeof fetch;
  private token: string | null;

  constructor(options: EasierMcpClientOptions) {
    this.apiUrl = options.apiUrl.replace(/\/$/, "");
    this.agentEmail = options.agentEmail;
    this.token = options.agentToken ?? null;
    this.doFetch = options.fetchImpl ?? fetch;
  }

  private async ensureAgentToken(): Promise<string> {
    if (this.token) return this.token;
    const res = await this.doFetch(`${this.apiUrl}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: this.agentEmail,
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
  readonly files: Record<string, string>;
} {
  const abs = resolve(targetPath);
  if (!existsSync(abs)) {
    throw new Error(`Path not found: ${abs}`);
  }
  const stat = statSync(abs);
  if (stat.isFile()) {
    return {
      defaultName: basename(abs).replace(/\.[^.]+$/, ""),
      files: { "index.html": readFileSync(abs, "utf8") },
    };
  }

  const files: Record<string, string> = {};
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
        files[rel] = readFileSync(full, "utf8");
      }
    }
  };
  walk(abs);
  return { defaultName: basename(abs), files };
}
