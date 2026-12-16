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

/** The `.env.schema` lines that declare `keys` as non-sensitive config (Varlock format; `KEY=value` sets a default). */
export function nonSensitiveSchemaSnippet(keys: readonly string[]): string {
  return keys.map((key) => `# @sensitive=false\n${key}=`).join("\n\n");
}

/** Words (between `_`, `-` or `.`) that name a credential: `SMTP_PASS`, `JWT`, `SORT_KEY` (erring towards secret). */
const SECRET_WORD = new Set([
  "KEY", "KEYS", "TOKEN", "TOKENS", "SECRET", "SECRETS", "PASSWORD", "PASSWD", "PASS", "PWD", "CREDENTIAL",
  "CREDENTIALS", "CREDS", "PRIVATE", "AUTH", "AUTHORIZATION", "BEARER", "PASSPHRASE", "HMAC", "DSN", "SALT", "CERT", "PEM", "JWT", "SK", "SIGNING", "COOKIE",
]);
/** The same inside a joined word: `APIKEY`, `GITHUBTOKEN`, `DBPASSWORD`. */
const SECRET_INFIX = /(?:API|ACCESS|SECRET|PRIVATE|SIGNING|MASTER|ENCRYPTION)KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/;
/** Connection strings usually carry credentials too: `DATABASE_URL`, `POSTGRES_URL`, `CELERY_BROKER_URL`, `MONGO_URI`. */
const SERVICE_WORD = new Set([
  "DATABASE", "DB", "POSTGRES", "POSTGRESQL", "PG", "MYSQL", "MARIADB", "REDIS", "MONGO", "MONGODB", "AMQP",
  "RABBITMQ", "BROKER", "CELERY", "SMTP", "KAFKA", "NATS", "ELASTICSEARCH", "SUPABASE",
]);
const LOCATOR_WORD = new Set(["URL", "URI", "URLS", "DSN"]);

/** Whether a config key's name suggests a secret, so nobody is told to declare it non-sensitive. */
export function looksLikeSecret(key: string): boolean {
  const upper = key.toUpperCase();
  const words = upper.split(/[_.\-]+/).filter(Boolean);
  if (words.some((w) => SECRET_WORD.has(w)) || words.some((w) => SECRET_INFIX.test(w))) return true;
  if (upper.includes("CONNECTION_STRING") || upper.includes("CONNECTIONSTRING")) return true;
  return words.some((w) => LOCATOR_WORD.has(w)) && words.some((w) => SERVICE_WORD.has(w));
}

const list = (keys: readonly string[]): string => keys.join(", ");
const be = (keys: readonly string[]): string => (keys.length === 1 ? "is" : "are");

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
    // Blocked only because `.env.schema` doesn't say they're safe: no schema, or the key isn't declared in it.
    const undeclared: string[] = [];
    for (const key of Object.keys(vars)) {
      const decl = schemaByKey.get(key);
      const isSensitive = decl ? decl.sensitive : (parsed?.defaultSensitive ?? true);
      if (!isSensitive) continue;
      blockedSensitive.push(key);
      if (!decl) undeclared.push(key);
    }

    if (blockedSensitive.length > 0) {
      const declared = blockedSensitive.filter((key) => !undeclared.includes(key));
      const secretLooking = undeclared.filter(looksLikeSecret);
      const declarable = undeclared.filter((key) => !looksLikeSecret(key));
      const humanChannel = (keys: readonly string[]): string =>
        `a human sets ${keys.length === 1 ? "it" : "them"} with \`easier env set\` or in the Dashboard (secrets_url)`;
      const parts: string[] = [];
      if (declarable.length > 0) {
        const one = declarable.length === 1;
        parts.push(
          `${list(declarable)} ${one ? "isn't" : "aren't"} declared in the app's live .env.schema, and undeclared keys count as secrets. ` +
            `If you already added ${one ? "it" : "them"} and deployed: don't deploy again, wait until get_app_status shows the build succeeded (a server app's new .env.schema takes effect only then; if the build failed, fix that first), then set ${one ? "it" : "them"} again. ` +
            `Otherwise, if ${one ? "it isn't a secret" : "they aren't secrets"}: add these lines to the app's .env.schema:\n${nonSensitiveSchemaSnippet(declarable)}\n` +
            `then deploy the whole app again (deploy_app with dir: every file, not only .env.schema, since a deploy replaces the app's files), wait for the build, and set ${one ? "it" : "them"} again. ` +
            `If ${one ? "it IS a secret" : "they ARE secrets"}, ${humanChannel(declarable)}.`,
        );
      }
      if (secretLooking.length > 0) {
        const one = secretLooking.length === 1;
        parts.push(
          `${list(secretLooking)} ${be(secretLooking)} not declared in .env.schema, and ${one ? "its name looks" : "their names look"} like ${one ? "a secret" : "secrets"}, so don't declare ${one ? "it" : "them"} non-sensitive: ` +
            `${humanChannel(secretLooking)}. Agents can't set secrets.`,
        );
      }
      if (declared.length > 0) {
        parts.push(
          `${list(declared)} ${be(declared)} declared @sensitive=true in .env.schema. Refused to accept @sensitive variables over the config API: ${humanChannel(declared)}.`,
        );
      }
      throw new DomainError(
        "sensitive_keys_require_human_channel",
        403,
        `Refused to set ${list(blockedSensitive)} over the config API. ${parts.join(" ")}`,
        {
          blocked_keys: blockedSensitive,
          ...(undeclared.length > 0 ? { undeclared_keys: undeclared } : {}),
          ...(secretLooking.length > 0 ? { secret_looking_keys: secretLooking } : {}),
          ...(declarable.length > 0
            ? {
                schema_snippet: nonSensitiveSchemaSnippet(declarable),
                fix: "If you just deployed a .env.schema declaring them, don't deploy again: wait until get_app_status shows the build succeeded, then call set_app_config again. Otherwise, if they aren't secrets: add schema_snippet to the app's .env.schema, deploy the whole app again (deploy_app with dir, every file: a deploy replaces the app's files), wait until the build succeeded, then call set_app_config again.",
              }
            : {}),
        },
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
