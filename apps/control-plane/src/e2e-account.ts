import type { ControlPlaneStore } from "./store/index.ts";

/**
 * The end-to-end journey's service accounts (scripts/eval/journey.ts, docs/operations/e2e-journey.md).
 *
 * The journey does what a person does (secrets, deleting apps, sharing with someone, making an app public), so its
 * owner account gets a **human** service token, unlike the smoke and eval accounts' agent tokens. The viewer only opens
 * apps shared with it, so it gets an **agent** token. Both are on `.invalid` domains, which can't receive mail (no
 * magic-link sign-in), and on different ones, so each is an org of its own: the viewer is an outsider to the owner's
 * apps, and neither sees anyone else's org-visible apps.
 */
export const E2E_EMAIL = "e2e@e2e.invalid";
export const E2E_VIEWER_EMAIL = "viewer@e2e-viewer.invalid";

export interface E2eCredential {
  readonly token: string;
  readonly viewerToken: string;
  readonly generation: number;
}

/**
 * Parses `EASIER_E2E_CREDENTIAL`: the whole Secrets Manager secret (`{"token":"eas_…","viewer_token":"eas_…",
 * "generation":N}`), injected as ONE value so both tokens and their generation always come from the same secret version.
 * The tokens' shape and the generation are checked by `ensureServiceToken`.
 */
export function parseE2eCredential(raw: string | undefined): E2eCredential | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('expected JSON {"token":"eas_…","viewer_token":"eas_…","generation":N}');
  }
  const { token, viewer_token: viewerToken, generation } = (parsed ?? {}) as {
    token?: unknown;
    viewer_token?: unknown;
    generation?: unknown;
  };
  if (typeof token !== "string") throw new Error("missing token");
  if (typeof viewerToken !== "string") throw new Error("missing viewer_token");
  if (token === viewerToken) throw new Error("token and viewer_token must differ");
  return { token, viewerToken, generation: Number(generation) };
}

async function disable(store: ControlPlaneStore): Promise<void> {
  await store.sessions.disableServiceAccount(E2E_EMAIL);
  await store.sessions.disableServiceAccount(E2E_VIEWER_EMAIL);
}

/**
 * Reconciles both accounts with the configured credential (bump `generation` on every rotation):
 * - set: each token becomes its account's ONLY credential (a service token that never expires; tokens minted from it
 *   are refused, and any other token of the account is deleted at every start). The owner is on the `internal` plan:
 *   the journey creates several apps and deploys a run, and the internal plan may share publicly without a review.
 * - unset: both accounts are disabled and every token revoked; re-enabling needs a higher generation.
 */
export async function syncE2eAccounts(
  store: ControlPlaneStore,
  credential: E2eCredential | undefined,
): Promise<{ readonly enabled: boolean; readonly active: boolean }> {
  if (!credential) {
    await disable(store);
    return { enabled: false, active: false };
  }
  const owner = await store.sessions.ensureServiceToken(E2E_EMAIL, credential.token, "human", credential.generation);
  const viewer = await store.sessions.ensureServiceToken(
    E2E_VIEWER_EMAIL,
    credential.viewerToken,
    "agent",
    credential.generation,
  );
  if (!owner.active || !viewer.active) {
    console.warn(
      "[e2e] a configured e2e token is not active: a newer generation is installed (stale configuration), or the " +
        "accounts were disabled / rotated without bumping the generation",
    );
    return { enabled: true, active: false };
  }
  if ((await store.quotas.account(owner.user.id)).plan !== "internal") {
    await store.quotas.setPlan(owner.user.id, "internal", "system", "the end-to-end journey's service account");
  }
  return { enabled: true, active: true };
}

/**
 * Startup: `EASIER_E2E_CREDENTIAL` as configured. The journey is optional, so a malformed credential doesn't stop the
 * control plane: it logs a warning and disables both accounts (every token revoked) until the credential is fixed.
 */
export async function syncE2eAccountsFromEnv(
  store: ControlPlaneStore,
  raw: string | undefined,
  warn: (message: string) => void = console.warn,
): Promise<{ readonly enabled: boolean; readonly active: boolean }> {
  try {
    return await syncE2eAccounts(store, parseE2eCredential(raw));
  } catch (err) {
    warn(`[e2e] EASIER_E2E_CREDENTIAL ignored, the e2e accounts are disabled: ${(err as Error).message}`);
    await disable(store);
    return { enabled: false, active: false };
  }
}
