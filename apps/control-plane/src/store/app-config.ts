import type { ParsedEnvSchema } from "@easier/varlock-bridge";
import type { DbAdapter } from "../db/adapter.ts";
import { DomainError } from "../errors.ts";
import { lambdaEnvironment } from "../lambda-env.ts";
import type { Apps } from "./apps.ts";
import type { AuditLog } from "./audit.ts";
import type { ContainerServices } from "./container-services.ts";
import { ControlDocs, type ControlDocuments } from "./documents.ts";
import type { LambdaFunctions } from "./lambda-functions.ts";
import { parseJsonOr, type AppRecord, type UserRecord } from "./records.ts";

export class AppConfig {
  constructor(
    private readonly db: DbAdapter,
    private readonly apps: Apps,
    private readonly audit: AuditLog,
    private readonly documents: ControlDocuments,
    private readonly lambdaFunctions: LambdaFunctions,
    private readonly containerServices: ContainerServices,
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

    const envConfigJson = JSON.stringify(configMap);
    const envKeysSetJson = JSON.stringify([...keysSet]);
    const next = { ...app, env_config_json: envConfigJson, env_keys_set_json: envKeysSetJson };
    if (await this.runsOnServerRuntime(app.id)) {
      lambdaEnvironment(app.id, this.runtimeConfig(next), await this.documents.read(ControlDocs.appSecrets(app.id)));
    }
    // Runtime document first: if it can't be written (e.g. 413) the database keeps the old config, and an explicit
    // change never reports success the runtime won't see (deploys stay best-effort).
    await this.writeRuntimeConfigOrThrow(next);
    await this.db.run(
      "UPDATE apps SET env_config_json = ?, env_keys_set_json = ? WHERE id = ?",
      envConfigJson,
      envKeysSetJson,
      app.id,
    );
    await this.lambdaFunctions.bumpEnvGeneration(app.id);
    await this.containerServices.bumpEnvGeneration(app.id);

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
    const lambdaConfig = (await this.runsOnServerRuntime(app.id)) ? this.runtimeConfig(app) : null;
    await this.documents.update(ControlDocs.appSecrets(app.id), (current) => {
      const next = { ...current, ...secrets };
      // Refused before anything is stored: the function's environment couldn't hold it.
      if (lambdaConfig) lambdaEnvironment(app.id, lambdaConfig, next);
      return next;
    });

    const keysSet = new Set<string>([...parseJsonOr<string[]>(app.env_keys_set_json, []), ...Object.keys(secrets)]);
    await this.db.run("UPDATE apps SET env_keys_set_json = ? WHERE id = ?", JSON.stringify([...keysSet]), app.id);
    await this.lambdaFunctions.bumpEnvGeneration(app.id);
    await this.containerServices.bumpEnvGeneration(app.id);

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

  /**
   * Apps with a Lambda function or an ECS service get config and secrets as its environment, held to Lambda's 4 KB
   * limit on both runtimes.
   */
  private async runsOnServerRuntime(appId: string): Promise<boolean> {
    return (await this.lambdaFunctions.get(appId)) !== null || (await this.containerServices.get(appId)) !== null;
  }

  /** Best-effort: a failed write is logged, never thrown. */
  async writeRuntimeConfig(app: AppRecord): Promise<void> {
    try {
      await this.writeRuntimeConfigOrThrow(app);
    } catch (err) {
      console.error(`[store] failed writing runtime config for ${app.id}:`, err);
    }
  }

  /** Effective non-sensitive config (schema defaults + overrides) for the app runtime. */
  runtimeConfig(app: AppRecord): Record<string, string> {
    const config: Record<string, string> = {};
    for (const entry of this.envSchemaSummary(app).entries) {
      if (!entry.sensitive && entry.value !== undefined) config[entry.key] = String(entry.value);
    }
    return config;
  }

  /** The runtime config document, read by the IAP. */
  private async writeRuntimeConfigOrThrow(app: AppRecord): Promise<void> {
    await this.documents.write(ControlDocs.appConfig(app.id), this.runtimeConfig(app));
  }
}
