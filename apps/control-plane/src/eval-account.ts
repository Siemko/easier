import type { Session } from "./http/context.ts";
import { parseSmokeCredential, type SmokeCredential } from "./smoke-account.ts";
import type { ControlPlaneStore } from "./store/index.ts";

/**
 * The nightly agent evaluation's service account (scripts/eval, docs/operations/agent-eval.md). Like the smoke
 * account, `.invalid` can't receive mail (no magic-link sign-in) and gives the account an org of its own, so the
 * agents under test see no one else's org-visible apps.
 */
export const EVAL_EMAIL = "eval@eval.invalid";

/**
 * Reconciles the eval account with the configured credential (`EASIER_EVAL_CREDENTIAL`, the same
 * `{"token":"eas_…","generation":N}` shape as the smoke credential; bump `generation` on every rotation):
 * - set: the token becomes the account's ONLY credential, as an **agent**, so the agents under test get exactly the
 *   permissions a user's agent token has (sharing wider than private needs a human's approval, and so on). Its plan
 *   is `internal`: a night's prompts create and deploy more apps than the free plan allows.
 * - unset: the account is disabled and every token revoked; re-enabling needs a higher generation.
 *
 * Unlike the smoke account it provisions no app: each prompt's agent creates its own, and the harness deletes them
 * (`mayDeleteApps`).
 */
export async function syncEvalAccount(
  store: ControlPlaneStore,
  credential: SmokeCredential | undefined,
): Promise<{ readonly enabled: boolean; readonly active: boolean }> {
  if (!credential) {
    await store.sessions.disableServiceAccount(EVAL_EMAIL);
    return { enabled: false, active: false };
  }
  const { user, active } = await store.sessions.ensureServiceToken(
    EVAL_EMAIL,
    credential.token,
    "agent",
    credential.generation,
  );
  if (!active) {
    console.warn(
      "[eval] the configured eval token is not active: a newer generation is installed (stale configuration), or " +
        "the account was disabled / rotated without bumping the generation",
    );
    return { enabled: true, active: false };
  }
  if ((await store.quotas.account(user.id)).plan !== "internal") {
    await store.quotas.setPlan(user.id, "internal", "system", "the nightly agent evaluation's service account");
  }
  return { enabled: true, active: true };
}

/**
 * Startup: `EASIER_EVAL_CREDENTIAL` as configured. The evaluation is optional, so a malformed credential (not JSON, a
 * token that isn't `eas_` + hex, a bad generation) doesn't stop the control plane: it logs a warning and disables the
 * eval account (every token revoked) until the credential is fixed.
 */
export async function syncEvalAccountFromEnv(
  store: ControlPlaneStore,
  raw: string | undefined,
  warn: (message: string) => void = console.warn,
): Promise<{ readonly enabled: boolean; readonly active: boolean }> {
  try {
    return await syncEvalAccount(store, parseSmokeCredential(raw));
  } catch (err) {
    warn(`[eval] EASIER_EVAL_CREDENTIAL ignored, the eval account is disabled: ${(err as Error).message}`);
    await store.sessions.disableServiceAccount(EVAL_EMAIL);
    return { enabled: false, active: false };
  }
}

/**
 * Whether `session` may delete (its own) apps. Agents can't: a deleted app's hostname is free for anyone to claim,
 * so that takes a human. The one exception is the eval account's own service token, whose harness must clean up the
 * apps its agents created every night; the route still checks it owns the app.
 */
export function mayDeleteApps(session: Session): boolean {
  if (session.actorType !== "agent") return true;
  return session.tokenKind === "service" && session.user.email === EVAL_EMAIL;
}
