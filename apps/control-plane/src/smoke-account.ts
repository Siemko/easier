import type { IapSseHub } from "./sse.ts";
import type { AppRecord, ControlPlaneStore } from "./store/index.ts";

/**
 * The production smoke test's service account. `.invalid` can't receive mail (no magic-link sign-in) and gives the
 * account an org of its own, so it sees no one else's org-visible apps.
 */
export const SMOKE_EMAIL = "smoke@smoke.invalid";
export const SMOKE_APP_SLUG = "easier-smoke";

/**
 * Reconciles the smoke account with the configured credential (`EASIER_SMOKE_TOKEN` + `EASIER_SMOKE_TOKEN_GENERATION`,
 * both from one Secrets Manager secret; bump the generation on every rotation):
 * - set: the token becomes the account's ONLY credential, as an agent (can create/deploy its own apps; can't mint
 *   tokens, write secrets, delete apps or widen sharing). The public smoke app is provisioned here, so the agent
 *   never needs approval and nobody else can claim the slug first.
 * - unset: every token of the account is revoked.
 */
export async function syncSmokeAccount(
  store: ControlPlaneStore,
  sse: IapSseHub,
  credential: { readonly token: string; readonly generation: number } | undefined,
): Promise<{ readonly enabled: boolean; readonly appReady: boolean }> {
  if (!credential) {
    const existing = await store.users.getByEmail(SMOKE_EMAIL);
    if (existing) await store.sessions.revokeAllForUser(existing.id);
    return { enabled: false, appReady: false };
  }

  const user = await store.sessions.ensureServiceToken(SMOKE_EMAIL, credential.token, "agent", credential.generation);
  let app: AppRecord;
  try {
    app = (await store.apps.createOrGet(user, SMOKE_APP_SLUG)).app;
  } catch (err) {
    // Another task created it at the same moment (unique slug/hostname): use the winner's row.
    const existing = await store.apps.getBySlug(SMOKE_APP_SLUG);
    if (!existing) throw err;
    app = existing;
  }
  if (app.owner_user_id !== user.id) {
    // Never block startup on tenant-controlled state: the smoke test fails (and alerts) instead.
    console.warn(`[smoke] app slug '${SMOKE_APP_SLUG}' is owned by another user; smoke deploys will fail`);
    return { enabled: true, appReady: false };
  }
  let changed = false;
  if (app.visibility !== "public") {
    app = await store.apps.updateSharing(app.id, user, { visibility: "public" }, "human");
    changed = true;
  }
  if (changed || !app.active_release_id) await broadcastApp(store, sse, app);
  return { enabled: true, appReady: true };
}

async function broadcastApp(store: ControlPlaneStore, sse: IapSseHub, app: AppRecord): Promise<void> {
  await sse.broadcast({ type: "route.upsert", route: store.dataplane.routeRecord(app) }, app.env_id);
  await sse.broadcast({ type: "acl.upsert", acl: await store.dataplane.aclRecord(app) }, app.env_id);
}
