import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ParsedEnvSchema } from "@easier/varlock-bridge";
import type { DbAdapter } from "../db/adapter.ts";
import { DomainError } from "../errors.ts";
import type { Apps } from "./apps.ts";
import type { AuditLog } from "./audit.ts";
import { parseJsonOr, type AppRecord, type UserRecord } from "./records.ts";

export class AppConfig {
  constructor(
    private readonly db: DbAdapter,
    private readonly apps: Apps,
    private readonly audit: AuditLog,
    private readonly storageDir: string,
  ) {}

  envSchemaSummary(app: AppRecord) {
    const configMap = parseJsonOr<Record<string, string>>(app.env_config_json, {});
    const keysSet = new Set<string>([...parseJsonOr<string[]>(app.env_keys_set_json, []), ...Object.keys(configMap)]);
    const parsed = parseJsonOr<ParsedEnvSchema | null>(app.env_schema_json, null);

    if (!parsed) {
      return {
        has_schema: false,
        entries: Object.entries(configMap).map(([key, value]) => ({
          key,
          type: "string",
          sensitive: false,
          required: false,
          buildArg: false,
          is_set: true,
          value,
        })),
        missing_required: [] as string[],
      };
    }

    const entries = parsed.entries.map((entry) => {
      const hasDefault = !entry.sensitive && entry.defaultValue !== undefined;
      const isSet = keysSet.has(entry.key) || hasDefault || Boolean(entry.connector);
      return {
        key: entry.key,
        type: entry.type,
        sensitive: entry.sensitive,
        required: entry.required,
        buildArg: entry.buildArg,
        connector: entry.connector,
        description: entry.description,
        is_set: isSet,
        value: !entry.sensitive ? (configMap[entry.key] ?? entry.defaultValue) : undefined,
      };
    });

    return {
      has_schema: true,
      entries,
      missing_required: entries.filter((e) => e.required && !e.is_set).map((e) => e.key),
    };
  }

  async setNonSensitive(
    app: AppRecord,
    actor: UserRecord,
    actorType: "human" | "agent",
    vars: Record<string, string>,
  ): Promise<{ readonly updatedKeys: readonly string[] }> {
    const parsed = parseJsonOr<ParsedEnvSchema | null>(app.env_schema_json, null);
    const schemaByKey = new Map(parsed?.entries.map((e) => [e.key, e]) ?? []);

    const blockedSensitive: string[] = [];
    for (const key of Object.keys(vars)) {
      const decl = schemaByKey.get(key);
      const isSensitive = decl ? decl.sensitive : (parsed?.defaultSensitive ?? true);
      if (isSensitive) blockedSensitive.push(key);
    }

    if (blockedSensitive.length > 0) {
      throw new DomainError(
        "sensitive_keys_require_human_channel",
        403,
        `Refused to accept @sensitive variables (${blockedSensitive.join(", ")}) over config API. Humans must set secrets directly via \`easier env set\` or the Dashboard.`,
        { blocked_keys: blockedSensitive },
      );
    }

    const configMap = parseJsonOr<Record<string, string>>(app.env_config_json, {});
    for (const [k, v] of Object.entries(vars)) configMap[k] = String(v);
    const keysSet = new Set<string>([...parseJsonOr<string[]>(app.env_keys_set_json, []), ...Object.keys(vars)]);

    await this.db.run(
      "UPDATE apps SET env_config_json = ?, env_keys_set_json = ? WHERE id = ?",
      JSON.stringify(configMap),
      JSON.stringify([...keysSet]),
      app.id,
    );
    this.writeRuntimeConfig((await this.apps.getById(app.id))!);

    const updatedKeys = Object.keys(vars);
    await this.audit.record(
      app.id,
      actor.email,
      actorType,
      "app.config.updated",
      `Updated non-sensitive config keys: ${updatedKeys.join(", ")}`,
      { keys: updatedKeys },
    );
    return { updatedKeys };
  }

  async setSecrets(app: AppRecord, actor: UserRecord, secrets: Record<string, string>): Promise<readonly string[]> {
    const secretsPath = join(this.storageDir, "apps", app.id, "secrets.json");
    mkdirSync(dirname(secretsPath), { recursive: true });
    let existing: Record<string, string> = {};
    if (existsSync(secretsPath)) {
      try {
        existing = JSON.parse(readFileSync(secretsPath, "utf8")) as Record<string, string>;
      } catch {
        existing = {};
      }
    }
    writeFileSync(secretsPath, JSON.stringify({ ...existing, ...secrets }, null, 2), { mode: 0o600 });

    const keysSet = new Set<string>([...parseJsonOr<string[]>(app.env_keys_set_json, []), ...Object.keys(secrets)]);
    await this.db.run("UPDATE apps SET env_keys_set_json = ? WHERE id = ?", JSON.stringify([...keysSet]), app.id);

    const updatedKeys = Object.keys(secrets);
    await this.audit.record(
      app.id,
      actor.email,
      "human",
      "app.secrets.updated",
      `Updated secret keys in Data Plane storage: ${updatedKeys.join(", ")}`,
      { keys: updatedKeys },
    );
    return updatedKeys;
  }

  /** Best-effort: a failed write is logged, never thrown. */
  writeRuntimeConfig(app: AppRecord): void {
    try {
      this.writeRuntimeConfigOrThrow(app);
    } catch (err) {
      console.error(`[store] failed writing runtime config for ${app.id}:`, err);
    }
  }

  /** Effective non-sensitive config (schema defaults + overrides) for the local runtime, read by the IAP. */
  private writeRuntimeConfigOrThrow(app: AppRecord): void {
    const config: Record<string, string> = {};
    for (const entry of this.envSchemaSummary(app).entries) {
      if (!entry.sensitive && entry.value !== undefined) config[entry.key] = String(entry.value);
    }
    const path = join(this.storageDir, "apps", app.id, "config.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(config, null, 2), { mode: 0o600 });
  }
}
