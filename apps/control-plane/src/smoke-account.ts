import { republishAppInTx } from "./app-events.ts";
import type { IapSseHub } from "./sse.ts";
import type { AppRecord, ControlPlaneStore } from "./store/index.ts";

/**
 * The production smoke test's service account. `.invalid` can't receive mail (no magic-link sign-in) and gives the
 * account an org of its own, so it sees no one else's org-visible apps.
 */
export const SMOKE_EMAIL = "smoke@smoke.invalid";
export const SMOKE_APP_SLUG = "easier-smoke";

export interface SmokeCredential {
  readonly token: string;
  readonly generation: number;
}

/**
 * Parses `EASIER_SMOKE_CREDENTIAL` (and `EASIER_EVAL_CREDENTIAL`, same shape): the whole Secrets Manager secret
 * (`{"token":"eas_…","generation":N}`), injected as ONE value so the token and its generation always come from the
 * same secret version.
 */
export function parseSmokeCredential(raw: string | undefined): SmokeCredential | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('expected JSON {"token":"eas_…","generation":N}');
  }
  const { token, generation } = (parsed ?? {}) as { token?: unknown; generation?: unknown };
  if (typeof token !== "string") throw new Error("missing token");
  return { token, generation: Number(generation) };
}

/**
 * Reconciles the smoke account with the configured credential (bump `generation` on every rotation):
 * - set: the token becomes the account's ONLY credential, as an agent (can create/deploy its own apps; can't mint
 *   tokens, write secrets, delete or rename apps, or widen sharing). The public smoke app is provisioned here, so the
 *   agent never needs approval and nobody else can claim the slug first.
 * - unset: the account is disabled and every token revoked; re-enabling needs a higher generation.
 */
export async function syncSmokeAccount(
  store: ControlPlaneStore,
  sse: IapSseHub,
  credential: SmokeCredential | undefined,
): Promise<{ readonly enabled: boolean; readonly appReady: boolean }> {
  if (!credential) {
    await store.sessions.disableServiceAccount(SMOKE_EMAIL);
    return { enabled: false, appReady: false };
  }

  const { user, active } = await store.sessions.ensureServiceToken(
    SMOKE_EMAIL,
    credential.token,
    "agent",
    credential.generation,
  );
  if (!active) {
    console.warn(
      "[smoke] the configured smoke token is not active: a newer generation is installed (stale configuration), or " +
        "the account was disabled / rotated without bumping the generation",
    );
    return { enabled: true, appReady: false };
  }
  // It deploys every 30 minutes and at every Deploy run: more than the free plan's daily deploys.
  if ((await store.quotas.account(user.id)).plan !== "internal") {
    await store.quotas.setPlan(user.id, "internal", "system", "the production smoke test's service account");
  }
  // The app, its public sharing and the IAPs' events commit together: a failure leaves nothing half-provisioned (a
  // public app the IAPs never heard of).
  const provision = () =>
    store.db.transaction(async (tx): Promise<AppRecord> => {
      const { app, created } = await store.apps.createOrGet(user, SMOKE_APP_SLUG, tx);
      if (app.owner_user_id !== user.id) return app;
      // Under the owner's account lock, then the app's row lock (the order every sharing change takes them in).
      const shared =
        app.visibility === "public" ? null : await store.apps.updateSharing(app.id, user, { visibility: "public" }, "human", tx);
      // Republished until it's deployed (its route then comes with the deploy), read under the app's row lock: never
      // a state from before a change committing meanwhile (e.g. a quarantine).
      if (created || shared || !app.active_release_id) {
        await republishAppInTx(store, sse, tx, app.id, { acl: !shared });
      }
      return (await store.apps.getById(app.id, tx))!;
    });
  let app: AppRecord;
  try {
    app = await provision();
  } catch (err) {
    // Another task created it at the same moment (unique slug/hostname): provision the winner's row.
    if (!(await store.apps.getBySlug(SMOKE_APP_SLUG))) throw err;
    app = await provision();
  }
  if (app.owner_user_id !== user.id) {
    // Never block startup on tenant-controlled state: the smoke test fails (and alerts) instead.
    console.warn(`[smoke] app slug '${SMOKE_APP_SLUG}' is owned by another user; smoke deploys will fail`);
    return { enabled: true, appReady: false };
  }
  return { enabled: true, appReady: true };
}
