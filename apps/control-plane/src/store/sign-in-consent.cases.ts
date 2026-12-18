/**
 * What a person agreed to share with a public or organization-wide app (`app_sign_in_consents`, routes/auth.ts):
 * remembered per (user, app), and taken back by "sign out everywhere". Cases shared by the SQLite
 * (sign-in-consent.test.ts) and Postgres (sign-in-consent.pg.test.ts) suites.
 */
import { expect, test } from "bun:test";
import type { ControlPlaneStore, UserRecord } from "./index.ts";

export interface SignInConsentBackend {
  readonly store: ControlPlaneStore;
}

export function signInConsentCases(label: string, backend: () => SignInConsentBackend): void {
  let n = 0;
  const unique = (name: string) => `${name}-${label}-${++n}-${Math.random().toString(36).slice(2, 6)}`;
  const user = (store: ControlPlaneStore, name: string): Promise<UserRecord> => store.users.upsert(`${unique(name)}@acme.com`);

  test("a consent is remembered for that user and that app only, and recording it again changes nothing", async () => {
    const { store } = backend();
    const owner = await user(store, "owner");
    const alice = await user(store, "alice");
    const bob = await user(store, "bob");
    const { app } = await store.apps.createOrGet(owner, unique("site"));
    const { app: other } = await store.apps.createOrGet(owner, unique("other"));

    expect(await store.sessions.hasSignInConsent(alice.id, app.id)).toBe(false);
    await store.sessions.recordSignInConsent(alice.id, app.id);
    await store.sessions.recordSignInConsent(alice.id, app.id);
    expect(await store.sessions.hasSignInConsent(alice.id, app.id)).toBe(true);
    expect(await store.sessions.hasSignInConsent(alice.id, other.id)).toBe(false);
    expect(await store.sessions.hasSignInConsent(bob.id, app.id)).toBe(false);
    const rows = await store.db.all("SELECT * FROM app_sign_in_consents WHERE user_id = ?", alice.id);
    expect(rows).toHaveLength(1);
  });

  test("signing out everywhere takes back that user's consents, and no one else's", async () => {
    const { store } = backend();
    const owner = await user(store, "owner");
    const alice = await user(store, "alice");
    const bob = await user(store, "bob");
    const { app } = await store.apps.createOrGet(owner, unique("site"));
    const { app: other } = await store.apps.createOrGet(owner, unique("other"));
    for (const who of [alice, bob]) for (const a of [app, other]) await store.sessions.recordSignInConsent(who.id, a.id);

    await store.sessions.signOutEverywhere(alice.id);
    expect(await store.sessions.hasSignInConsent(alice.id, app.id)).toBe(false);
    expect(await store.sessions.hasSignInConsent(alice.id, other.id)).toBe(false);
    expect(await store.sessions.hasSignInConsent(bob.id, app.id)).toBe(true);
    expect(await store.sessions.hasSignInConsent(bob.id, other.id)).toBe(true);
  });

  test("a consent for an app that is gone from the database goes with it", async () => {
    const { store } = backend();
    const owner = await user(store, "owner");
    const alice = await user(store, "alice");
    const { app } = await store.apps.createOrGet(owner, unique("site"));
    await store.sessions.recordSignInConsent(alice.id, app.id);
    await store.db.run("DELETE FROM apps WHERE id = ?", app.id);
    expect(await store.sessions.hasSignInConsent(alice.id, app.id)).toBe(false);
  });
}
