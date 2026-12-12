import { randomBytes } from "node:crypto";
import { DATAPLANE_ENV_ID, type DataPlaneTokenRecord, type EnvLock } from "../store/dataplane-tokens.ts";
import type { ControlPlaneStore } from "../store/index.ts";

export type DataPlaneTokenAction =
  | { readonly kind: "list" }
  | { readonly kind: "rotate"; readonly secretId: string; readonly print: boolean }
  | { readonly kind: "finish"; readonly force: boolean }
  | { readonly kind: "revoke"; readonly prefix: string };

export interface DataPlaneTokenArgs {
  readonly env: string;
  readonly action: DataPlaneTokenAction;
  /** Who is doing this, and why (recorded in the environment's audit log). */
  readonly operator: string;
  readonly reason: string;
}

export interface DataPlaneTokenResult {
  readonly ok: boolean;
  /** For the operator (stderr): never contains a token, only display prefixes. */
  readonly message: string;
  /** The raw token, only with `--print` (development): the script writes it alone to stdout. */
  readonly token?: string;
}

/**
 * Stores `value` as the new current version of the secret; resolves to that version's id. Once `abortSignal` fires it
 * must not send the write anymore (the AWS SDK: `send(…, { abortSignal })`).
 */
export type SecretWriter = (secretId: string, value: string, abortSignal: AbortSignal) => Promise<string>;

export interface DataPlaneTokenDeps {
  /** Production refuses `--print` (a one-off task's output goes to its logs). */
  readonly production: boolean;
  /** Absent: `--rotate` without `--print` fails before issuing anything. */
  readonly writeSecret?: SecretWriter;
  readonly now?: () => number;
  /** Who holds the environment's lifecycle lock during the operation (default: operator, pid and a nonce). */
  readonly holder?: string;
  /** The lock's lease (default DATAPLANE_TOKEN_LOCK_MS, 10 minutes). */
  readonly leaseMs?: number;
  /** How often the lease is renewed while the secret write is in flight (default 30 s). */
  readonly heartbeatMs?: number;
  /** Hard deadline of the whole secret write, credential resolution included (default 60 s). */
  readonly writeTimeoutMs?: number;
}

export const SECRET_WRITE_TIMEOUT_MS = 60_000;
export const LEASE_HEARTBEAT_MS = 30_000;

/** An older token used this recently still serves an IAP: `--finish` won't revoke it (without `--force`). */
export const RECENTLY_USED_MS = 3 * 60_000;

export const defaultSecretId = (env: string) => `easier/${env}/dataplane-token`;

const USAGE =
  "Usage: bun scripts/ops/dataplane-token.ts --env <env id> --list\n" +
  "       bun scripts/ops/dataplane-token.ts --env <env id> --rotate [--secret-id <id>] --operator <email> --reason <text>\n" +
  "       bun scripts/ops/dataplane-token.ts --env <env id> --finish [--force] --operator <email> --reason <text>\n" +
  "       bun scripts/ops/dataplane-token.ts --env <env id> --revoke <edp_ prefix> --operator <email> --reason <text>\n" +
  "  --rotate issues the environment's next token (or its first) and writes it to its secret (default\n" +
  "  easier/<env>/dataplane-token); --print writes it to stdout instead (development only).\n" +
  "Env: DATABASE_URL (the control plane's database), or EASIER_DEV_DIR for a local SQLite control plane.";

export function parseDataPlaneTokenArgs(argv: readonly string[]): DataPlaneTokenArgs | string {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length && !argv[i + 1]!.startsWith("--") ? argv[i + 1] : undefined;
  };
  const env = value("--env") ?? "";
  if (!DATAPLANE_ENV_ID.test(env)) return `--env <env id> is required (letters, digits, - and _)\n${USAGE}`;
  const kinds = (["list", "rotate", "finish", "revoke"] as const).filter((k) => argv.includes(`--${k}`));
  if (kinds.length !== 1) return `exactly one of --list, --rotate, --finish or --revoke\n${USAGE}`;
  const kind = kinds[0]!;
  let action: DataPlaneTokenAction;
  if (kind === "list") {
    action = { kind };
  } else if (kind === "rotate") {
    const secretId = value("--secret-id") ?? defaultSecretId(env);
    if (!/^[A-Za-z0-9/_+=.@:-]{1,2048}$/.test(secretId)) return `invalid --secret-id\n${USAGE}`;
    action = { kind, secretId, print: argv.includes("--print") };
  } else if (kind === "finish") {
    action = { kind, force: argv.includes("--force") };
  } else {
    const prefix = value("--revoke") ?? "";
    if (!/^edp_[0-9a-f]{8}$/.test(prefix)) return `--revoke takes a token's display prefix (edp_ + 8 hex)\n${USAGE}`;
    action = { kind, prefix };
  }
  const operator = value("--operator") ?? "";
  const reason = (value("--reason") ?? "").trim();
  if (kind !== "list") {
    if (!/^[^@\s]+@[^@\s]+$/.test(operator)) return `--operator <email> is required\n${USAGE}`;
    if (reason.length < 3) return `--reason <text> is required (it goes to the audit log)\n${USAGE}`;
  }
  return { env, action, operator, reason };
}

function describeToken(t: DataPlaneTokenRecord, now: number): string {
  const ago = (at: number) => (at ? `${Math.round((now - at) / 1000)} s ago` : "never");
  const state = t.revoked_at
    ? `revoked ${new Date(t.revoked_at).toISOString()} by ${t.revoked_by} (${t.revoke_reason})`
    : "active";
  return `#${t.issue_seq} ${t.token_prefix}  created ${new Date(t.created_at).toISOString()} by ${t.created_by}, last used ${ago(t.last_used_at)}, ${state}`;
}

/**
 * Operator tool for an environment's data-plane tokens (docs/operations/dataplane-tokens.md): list them; rotate (issue
 * the next token and write it to the environment's secret, which the IAP task reads at start); finish a rotation
 * (revoke the older token once the IAPs use the new one); revoke one. Every change is audited; no token is ever printed except
 * with `--print` outside production.
 */
export async function dataPlaneToken(
  store: ControlPlaneStore,
  args: DataPlaneTokenArgs,
  deps: DataPlaneTokenDeps,
): Promise<DataPlaneTokenResult> {
  const now = deps.now?.() ?? Date.now();
  const tokens = store.dataplaneTokens;
  const action = args.action;

  if (action.kind === "list") {
    const list = await tokens.list(args.env);
    if (list.length === 0) return { ok: true, message: `Environment ${args.env} has no data-plane tokens.` };
    return {
      ok: true,
      message: [
        `Data-plane tokens of ${args.env} (oldest first):`,
        ...list.map((t) => describeToken(t, now)),
        ...(await secretExpectation(store, args.env, list)),
      ].join("\n"),
    };
  }

  if (action.kind === "rotate" && action.print && deps.production) {
    return { ok: false, message: "--print is refused in production: the token would end up in this task's logs." };
  }
  if (action.kind === "rotate" && !action.print && !deps.writeSecret) {
    return { ok: false, message: `No way to write ${action.secretId}: see the environment role requirements.` };
  }

  // Every change holds the environment's lifecycle lock, the secret write included: two operators can't interleave
  // a rotation with another rotation, a finish or a revocation.
  const holder = deps.holder ?? `${args.operator} (pid ${process.pid}, ${randomBytes(4).toString("hex")})`;
  const locked = await tokens.withEnvLock(
    args.env,
    holder,
    (lock) => change(store, lock, args, deps, now),
    deps.leaseMs,
  );
  if (!locked.ok) {
    return {
      ok: false,
      message:
        `Another data-plane token operation on ${args.env} is in progress (${locked.holder}; its lock expires ` +
        `${new Date(locked.until).toISOString()} at the latest). Try again once it is done.`,
    };
  }
  return locked.value;
}

const LOCK_LOST = "The environment's lock expired during the operation: nothing more was changed; check --list.";

type LeasedWrite =
  | { readonly outcome: "lease_lost_before" }
  | { readonly outcome: "written"; readonly versionId: string; readonly leaseLost: boolean }
  | { readonly outcome: "failed"; readonly error: string; readonly leaseLost: boolean };

/**
 * The secret write, under the environment's lease: renewed right before (not held: nothing is written), every
 * `heartbeatMs` while the write is in flight (a failed renewal aborts the write if it isn't sent yet), and checked
 * after. The write, credential resolution included, has a hard deadline far below the lease (60 s vs 10 min), after
 * which it is aborted and never sent; so the lease can't lapse during a write unless the database or the clocks fail,
 * and then `leaseLost` says so.
 */
async function writeUnderLease(
  tokens: ControlPlaneStore["dataplaneTokens"],
  lock: EnvLock,
  deps: DataPlaneTokenDeps,
  write: (signal: AbortSignal) => Promise<string>,
): Promise<LeasedWrite> {
  if (!(await tokens.renew(lock).catch(() => false))) return { outcome: "lease_lost_before" };
  const controller = new AbortController();
  let lost = false;
  const heartbeat = setInterval(() => {
    void tokens
      .renew(lock)
      .catch(() => false)
      .then((held) => {
        if (held || lost) return;
        lost = true;
        controller.abort(new Error("the environment's lock was lost"));
      });
  }, deps.heartbeatMs ?? LEASE_HEARTBEAT_MS);
  const timeoutMs = deps.writeTimeoutMs ?? SECRET_WRITE_TIMEOUT_MS;
  const deadline = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
  const aborted = new Promise<never>((_, reject) =>
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason as Error), { once: true }),
  );
  aborted.catch(() => undefined);
  let result: { ok: true; versionId: string } | { ok: false; error: string };
  try {
    result = { ok: true, versionId: await Promise.race([write(controller.signal), aborted]) };
  } catch (err) {
    result = { ok: false, error: (err as Error).message };
  } finally {
    clearInterval(heartbeat);
    clearTimeout(deadline);
    controller.abort(new Error("done"));
  }
  const leaseLost = lost || !(await tokens.holds(lock).catch(() => false));
  return result.ok
    ? { outcome: "written", versionId: result.versionId, leaseLost }
    : { outcome: "failed", error: result.error, leaseLost };
}

/**
 * What `--list` (and the pre-check) needs about the secret: the prefix it should hold (the newest active token), and
 * the last recorded write, with a warning when they differ.
 */
async function secretExpectation(
  store: ControlPlaneStore,
  env: string,
  list: readonly DataPlaneTokenRecord[],
): Promise<string[]> {
  const active = list.filter((t) => !t.revoked_at);
  const newest = active[active.length - 1];
  const lines = [
    newest
      ? `The secret ${defaultSecretId(env)} should hold ${newest.token_prefix} (the newest active token; the ` +
        "pre-check compares the secret's first 12 characters with it)."
      : `No active token: the environment's IAPs can't authenticate (--rotate).`,
  ];
  // The last write is the one of the latest-issued token (each rotation writes the token it just issued): ordered by
  // issue order, not by timestamps (writes can share a millisecond).
  const writes = (
    await store.db.all<{ event_type: string; metadata_json: string; created_at: string }>(
      `SELECT event_type, metadata_json, created_at FROM audit_events
       WHERE app_id = ? AND event_type IN ('dataplane_token.secret_written', 'dataplane_token.secret_write_failed')`,
      `env:${env}`,
    )
  ).map((row) => ({
    ...row,
    meta: JSON.parse(row.metadata_json) as { prefix?: string; issue_seq?: number; lease_lost?: boolean },
  }));
  const last = writes.reduce<(typeof writes)[number] | null>((best, w) => {
    if (!best) return w;
    const [a, b] = [w.meta.issue_seq ?? 0, best.meta.issue_seq ?? 0];
    return a > b || (a === b && w.created_at > best.created_at) ? w : best;
  }, null);
  if (!last) return lines;
  const meta = last.meta;
  const failed = last.event_type === "dataplane_token.secret_write_failed";
  lines.push(
    `Last recorded secret write: ${meta.prefix ?? "?"} at ${last.created_at}` +
      (failed ? " (FAILED: it may or may not have landed)" : "") +
      (meta.lease_lost ? " (LEASE LOST during the write)" : ""),
  );
  if (newest && (meta.prefix !== newest.token_prefix || failed || meta.lease_lost)) {
    lines.push(
      `WARNING: the secret may not hold ${newest.token_prefix}. Pre-check it; if it differs, --rotate again before ` +
        "any IAP deployment.",
    );
  }
  return lines;
}

async function change(
  store: ControlPlaneStore,
  lock: EnvLock,
  args: DataPlaneTokenArgs,
  deps: DataPlaneTokenDeps,
  now: number,
): Promise<DataPlaneTokenResult> {
  const actor = { operator: args.operator, reason: args.reason };
  const tokens = store.dataplaneTokens;
  const action = args.action;

  if (action.kind === "rotate") {
    const issued = await tokens.issue(lock, actor, now);
    if (!issued.ok) {
      return {
        ok: false,
        message:
          issued.error === "too_many_active_tokens"
            ? `${args.env} already has ${issued.active} active tokens: finish the previous rotation first (--finish), ` +
              "or --revoke one."
            : issued.error === "lock_lost"
              ? LOCK_LOST
              : `Invalid environment ${args.env}.`,
      };
    }
    if (action.print) {
      return {
        ok: true,
        token: issued.token,
        message: `Issued ${issued.prefix} for ${args.env} (${issued.active} active); the token is on stdout.`,
      };
    }
    const write = await writeUnderLease(tokens, lock, deps, (signal) =>
      deps.writeSecret!(action.secretId, issued.token, signal),
    );
    const audit = (event: string, message: string, extra: Record<string, unknown>) =>
      store.audit.record(`env:${args.env}`, args.operator, "operator", event, message, {
        env_id: args.env,
        prefix: issued.prefix,
        issue_seq: issued.seq,
        secret_id: action.secretId,
        ...extra,
      });
    if (write.outcome === "lease_lost_before") {
      return {
        ok: false,
        message: `${LOCK_LOST} ${issued.prefix} is active but was NOT written to ${action.secretId}.`,
      };
    }
    if (write.leaseLost) {
      // Another operator may have revoked or replaced tokens meanwhile: the secret may now hold one that isn't the
      // environment's newest active token (or a revoked one). Loud: IAPs started from it might not authenticate.
      const landed = write.outcome === "written" ? "now holds" : "may now hold (the write's outcome is unknown)";
      const warning =
        `LEASE LOST during the write to ${action.secretId}: it ${landed} ${issued.prefix}, which may not be ` +
        `${args.env}'s newest active token. Do NOT roll the IAPs. Run --list (it shows which prefix the secret should ` +
        "hold and the last recorded write), then --rotate again (after revoking an unused token if two are active), " +
        "so the secret holds the newest active token, and pre-check it before any force-deploy.";
      console.error(`[dataplane-token] ERROR: ${warning}`);
      await audit(
        write.outcome === "written" ? "dataplane_token.secret_written" : "dataplane_token.secret_write_failed",
        `Operator wrote data-plane token ${issued.prefix} to ${action.secretId} after losing the environment's lock`,
        write.outcome === "written"
          ? { version_id: write.versionId, lease_lost: true }
          : { error: write.error, lease_lost: true },
      );
      return { ok: false, message: warning };
    }
    if (write.outcome === "failed") {
      await audit(
        "dataplane_token.secret_write_failed",
        `Writing data-plane token ${issued.prefix} to ${action.secretId} failed`,
        { error: write.error },
      );
      // Not revoked: the write may have landed (a lost response or a deadline after sending), and then the next IAP
      // start would use a revoked token. An unused active token is harmless.
      return {
        ok: false,
        message:
          `Issued ${issued.prefix} for ${args.env}, but writing it to ${action.secretId} failed: ${write.error}\n` +
          `It stays active (harmless while unused). If the secret has no new AWSCURRENT version ` +
          `(aws secretsmanager list-secret-version-ids --secret-id ${action.secretId}), revoke it ` +
          `(--revoke ${issued.prefix}) and rotate again; otherwise go on with the rollout (pre-check first).`,
      };
    }
    const versionId = write.versionId;
    await audit(
      "dataplane_token.secret_written",
      `Operator wrote data-plane token ${issued.prefix} to ${action.secretId}`,
      {
        version_id: versionId,
      },
    );
    return {
      ok: true,
      message: [
        `Issued ${issued.prefix} for ${args.env} (${issued.active} active) and wrote it to ${action.secretId} (version ${versionId}).`,
        "Next: roll the environment's IAPs so they read it, e.g.",
        `  aws ecs update-service --cluster easier-${args.env} --service easier-${args.env}-iap --force-new-deployment`,
        `then, once the deployment completed and --list shows ${issued.prefix} used and the older token idle, --finish.`,
      ].join("\n"),
    };
  }

  if (action.kind === "finish") {
    // Decided and applied under the lock; the revocation is pinned to exactly the tokens validated here.
    // (`last_used_at` lags real use by up to ~2 minutes: written at most once a minute per control-plane task.)
    const active = (await tokens.list(args.env)).filter((t) => !t.revoked_at);
    if (active.length < 2)
      return { ok: false, message: `${args.env} has ${active.length} active token(s): no rotation to finish.` };
    const newest = active[active.length - 1]!;
    const older = active.slice(0, -1);
    if (!action.force) {
      if (!newest.last_used_at) {
        return {
          ok: false,
          message: `The new token ${newest.token_prefix} hasn't been used yet: roll the IAPs first (or --force).`,
        };
      }
      const busy = older.filter((t) => now - t.last_used_at < RECENTLY_USED_MS);
      if (busy.length > 0) {
        return {
          ok: false,
          message:
            `${busy.map((t) => t.token_prefix).join(", ")} used in the last ${RECENTLY_USED_MS / 60_000} minutes: an IAP ` +
            "may still run with it. Wait for the IAP deployment to finish (or --force).",
        };
      }
    }
    const result = await tokens.finishRotation(
      lock,
      newest.token_prefix,
      older.map((t) => t.token_prefix),
      actor,
      now,
    );
    if (!result.ok) {
      return { ok: false, message: result.error === "lock_lost" ? LOCK_LOST : `Nothing revoked (${result.error}).` };
    }
    return {
      ok: true,
      message: `Revoked ${result.revoked.join(", ")} of ${args.env}; ${newest.token_prefix} is its only token. Its IAP streams reconnect.`,
    };
  }

  if (action.kind !== "revoke") return { ok: false, message: `Unexpected action ${action.kind}.` };
  const result = await tokens.revoke(lock, action.prefix, actor, now);
  if (!result.ok) {
    return {
      ok: false,
      message:
        result.error === "lock_lost"
          ? LOCK_LOST
          : result.error === "not_found"
            ? `${args.env} has no active token ${action.prefix}.`
            : `Several active tokens of ${args.env} start with ${action.prefix}: use --finish (or --list).`,
    };
  }
  const left = (await tokens.list(args.env)).filter((t) => !t.revoked_at).length;
  return {
    ok: true,
    message:
      `Revoked ${action.prefix} of ${args.env} (${left} active left); its IAP streams reconnect.` +
      (left === 0 ? " WARNING: the environment's IAPs can't authenticate until a new token is issued (--rotate)." : ""),
  };
}

export interface EnvRole {
  readonly accountId: string;
  readonly region: string;
  readonly roleArn: string;
  readonly externalId: string;
}

/**
 * The role the token's secret is written with: a registered (BYOC) environment's control-plane role, or, for this
 * deployment's own environment, the role its runtime uses (`EASIER_ENV_ROLE_ARN` + `EASIER_ENV_EXTERNAL_ID`, set on the
 * control plane's task definition). That role may put the secret's value, never read it.
 */
export async function resolveEnvRole(
  store: ControlPlaneStore,
  envId: string,
  vars: Readonly<Record<string, string | undefined>>,
): Promise<EnvRole | string> {
  const accountOf = (arn: string) => /^arn:aws[a-z-]*:iam::(\d{12}):role\//.exec(arn)?.[1] ?? "";
  const record = await store.environments.get(envId);
  if (record?.role_arn && record.external_id && accountOf(record.role_arn)) {
    return {
      accountId: record.aws_account_id || accountOf(record.role_arn),
      region: record.aws_region,
      roleArn: record.role_arn,
      externalId: record.external_id,
    };
  }
  const roleArn = vars["EASIER_ENV_ROLE_ARN"] ?? "";
  const externalId = vars["EASIER_ENV_EXTERNAL_ID"] ?? "";
  if (envId === (vars["EASIER_DEFAULT_ENV_ID"] || "local") && accountOf(roleArn) && externalId) {
    return { accountId: accountOf(roleArn), region: vars["AWS_REGION"] || "eu-west-1", roleArn, externalId };
  }
  return (
    `No role to write ${envId}'s secret with: run this as a one-off task of the control plane's task definition ` +
    "(EASIER_ENV_ROLE_ARN and EASIER_ENV_EXTERNAL_ID, DynamicRuntime=lambda) for its own environment, or register the " +
    "environment's role. Locally: --print."
  );
}
