import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DbAdapter } from "../db/adapter.ts";
import { DomainError } from "../errors.ts";
import { parseJsonOr, slugify, type ConnectorRecord } from "./records.ts";

function mapConnectorRow(r: Record<string, unknown>): ConnectorRecord {
  return {
    name: String(r["name"]),
    owner_user_id: String(r["owner_user_id"] ?? ""),
    env_id: String(r["env_id"] ?? "local"),
    kind: "http-proxy",
    target_base_url: String(r["target_base_url"]),
    allowed_methods: parseJsonOr<string[]>(String(r["allowed_methods_json"] ?? ""), ["GET"]),
    allowed_path_prefixes: parseJsonOr<string[]>(String(r["allowed_path_prefixes_json"] ?? ""), ["/"]),
    auth_header_name: String(r["auth_header_name"] ?? "Authorization"),
    auth_header_prefix: String(r["auth_header_prefix"] ?? "Bearer "),
    docs: String(r["docs"] ?? ""),
    revoked: Boolean(Number(r["revoked"])),
    created_at: String(r["created_at"]),
  };
}

export class Connectors {
  constructor(
    private readonly db: DbAdapter,
    private readonly options: { readonly storageDir: string; readonly defaultEnvId: string },
  ) {}

  async list(ownerUserId?: string): Promise<readonly ConnectorRecord[]> {
    const rows = ownerUserId
      ? await this.db.all<Record<string, unknown>>(
          "SELECT * FROM connectors WHERE owner_user_id = ? ORDER BY name ASC",
          ownerUserId,
        )
      : await this.db.all<Record<string, unknown>>("SELECT * FROM connectors ORDER BY name ASC");
    return rows.map(mapConnectorRow);
  }

  async listForEnv(envId: string): Promise<readonly ConnectorRecord[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      "SELECT * FROM connectors WHERE env_id = ? ORDER BY name ASC",
      envId,
    );
    return rows.map(mapConnectorRow);
  }

  async get(name: string): Promise<ConnectorRecord | null> {
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM connectors WHERE name = ?", name);
    return row ? mapConnectorRow(row) : null;
  }

  async upsert(input: {
    readonly name: string;
    readonly owner_user_id: string;
    readonly env_id?: string;
    readonly target_base_url: string;
    readonly allowed_methods?: readonly string[];
    readonly allowed_path_prefixes?: readonly string[];
    readonly auth_header_name?: string;
    readonly auth_header_prefix?: string;
    readonly docs?: string;
    readonly secret_value?: string;
  }): Promise<ConnectorRecord> {
    const name = slugify(input.name);
    const existingRow = await this.get(name);
    if (existingRow && existingRow.owner_user_id !== input.owner_user_id) {
      throw new DomainError("forbidden_connector_owner", 403);
    }
    if (existingRow && existingRow.target_base_url !== input.target_base_url) {
      throw new DomainError("connector_target_immutable", 409, "A connector's target URL cannot be changed; create a new connector instead.");
    }
    const envId = input.env_id ?? existingRow?.env_id ?? this.options.defaultEnvId;
    const now = new Date().toISOString();
    await this.db.run(
      `INSERT INTO connectors (name, owner_user_id, env_id, kind, target_base_url, allowed_methods_json, allowed_path_prefixes_json, auth_header_name, auth_header_prefix, docs, revoked, created_at)
       VALUES (?, ?, ?, 'http-proxy', ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT (name) DO UPDATE SET
         allowed_methods_json = excluded.allowed_methods_json,
         allowed_path_prefixes_json = excluded.allowed_path_prefixes_json,
         auth_header_name = excluded.auth_header_name,
         auth_header_prefix = excluded.auth_header_prefix,
         docs = excluded.docs`,
      name,
      input.owner_user_id,
      envId,
      input.target_base_url,
      JSON.stringify(input.allowed_methods ?? ["GET"]),
      JSON.stringify(input.allowed_path_prefixes ?? ["/"]),
      input.auth_header_name ?? "Authorization",
      input.auth_header_prefix ?? "Bearer ",
      input.docs ?? "",
      now,
    );

    if (input.secret_value) {
      const secretsPath = join(this.options.storageDir, "_control", "connector-secrets.json");
      mkdirSync(dirname(secretsPath), { recursive: true });
      let existing: Record<string, string> = {};
      if (existsSync(secretsPath)) {
        try {
          existing = JSON.parse(readFileSync(secretsPath, "utf8")) as Record<string, string>;
        } catch {
          existing = {};
        }
      }
      existing[name] = input.secret_value;
      writeFileSync(secretsPath, JSON.stringify(existing, null, 2), { mode: 0o600 });
    }

    return (await this.get(name))!;
  }

  async setRevoked(name: string, revoked: boolean, actorUserId: string): Promise<ConnectorRecord | null> {
    const cleaned = slugify(name);
    const existing = await this.get(cleaned);
    if (!existing) return null;
    if (existing.owner_user_id !== actorUserId) {
      throw new DomainError("forbidden_connector_owner", 403);
    }
    await this.db.run("UPDATE connectors SET revoked = ? WHERE name = ?", revoked ? 1 : 0, cleaned);
    return this.get(cleaned);
  }
}
