import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore } from "./index.ts";
import {
  agentTokenDays,
  CLI_TOKEN_TTL_MS,
  EXPIRED_TOKEN_RETENTION_MS,
  hashSecret,
  secretsEqual,
  SESSION_TTL_MS,
  TOKEN_TOUCH_INTERVAL_MS,
} from "./tokens.ts";

const DAY = 24 * 60 * 60 * 1000;

let dir: string;
let store: ControlPlaneStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-tokens-test-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const dump = () => store.db.all<Record<string, unknown>>("SELECT * FROM tokens");

describe("tokens at rest", () => {
  test("only the SHA-256 and a short display prefix are stored", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const issued = await store.sessions.createToken(alice.id, "cli");
    expect(issued.token).toMatch(/^eas_[0-9a-f]{48}$/);
    expect(issued.prefix).toBe(issued.token.slice(0, 12));
    const rows = await dump();
    expect(rows).toHaveLength(1);
    expect(rows[0]!["token_hash"]).toBe(hashSecret(issued.token));
    expect(rows[0]!["token_prefix"]).toBe(issued.prefix);
    expect(JSON.stringify(rows)).not.toContain(issued.token);
    expect((await store.sessions.resolveToken(issued.token))?.user.id).toBe(alice.id);
    // The stored hash is not a credential.
    expect(await store.sessions.resolveToken(hashSecret(issued.token))).toBeNull();
  });

  test("IAP auth codes are stored hashed and stay single-use", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "codes");
    const code = await store.sessions.createAuthCode(app.id, alice.id, alice.session_ver);
    const rows = await store.db.all<Record<string, unknown>>("SELECT * FROM auth_codes");
    expect(rows.map((r) => r["code_hash"])).toEqual([hashSecret(code)]);
    expect(JSON.stringify(rows)).not.toContain(code);
    expect((await store.sessions.consumeAuthCode(code, app.id))?.id).toBe(alice.id);
    expect(await store.sessions.consumeAuthCode(code, app.id)).toBeNull();
  });

  test("service tokens are hashed too and never expire", async () => {
    const raw = `eas_${"ab".repeat(24)}`;
    const { user } = await store.sessions.ensureServiceToken("svc@svc.invalid", raw, "agent", 1);
    const rows = await dump();
    expect(rows.map((r) => [r["token_hash"], r["kind"], Number(r["expires_at"])])).toEqual([
      [hashSecret(raw), "service", 0],
    ]);
    const later = await store.sessions.authenticate(raw, Date.now() + 10 * 365 * DAY);
    expect(later.ok && later.token.user.id).toBe(user.id);
  });

  test("secretsEqual compares in constant time and rejects length differences", () => {
    expect(secretsEqual("abc", "abc")).toBe(true);
    expect(secretsEqual("abc", "abd")).toBe(false);
    expect(secretsEqual("abc", "abcd")).toBe(false);
  });
});

describe("expiry", () => {
  test("browser sessions and CLI tokens slide on use; expired ones are rejected as expired", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const t0 = Date.now();
    const session = await store.sessions.createToken(alice.id, "session", { now: t0 });
    const cli = await store.sessions.createToken(alice.id, "cli", { now: t0 });
    expect(session.expires_at).toBe(t0 + SESSION_TTL_MS);
    expect(cli.expires_at).toBe(t0 + CLI_TOKEN_TTL_MS);

    // Within the touch interval nothing is written; after it, the expiry slides forward.
    const soon = await store.sessions.authenticate(session.token, t0 + 60_000);
    expect(soon.ok && soon.token.renewed).toBe(false);
    const t1 = t0 + 20 * DAY;
    const used = await store.sessions.authenticate(session.token, t1);
    expect(used.ok && used.token.renewed).toBe(true);
    expect(used.ok && used.token.expiresAt).toBe(t1 + SESSION_TTL_MS);
    // Still valid past the original 30 days thanks to the renewal…
    expect((await store.sessions.authenticate(session.token, t0 + 40 * DAY)).ok).toBe(true);
    // …but not past 30 days of inactivity.
    const expired = await store.sessions.authenticate(session.token, t0 + 40 * DAY + SESSION_TTL_MS + 1);
    expect(expired).toMatchObject({ ok: false, error: "token_expired", kind: "session" });

    expect(await store.sessions.authenticate(cli.token, t0 + CLI_TOKEN_TTL_MS + 1)).toMatchObject({
      ok: false,
      error: "token_expired",
      kind: "cli",
    });
  });

  test("agent tokens expire at the time chosen at creation and don't slide", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const t0 = Date.now();
    const agent = await store.sessions.createToken(alice.id, "agent", { agentDays: 7, now: t0 });
    expect(agent.expires_at).toBe(t0 + 7 * DAY);
    expect(agent.actor_type).toBe("agent");
    const used = await store.sessions.authenticate(agent.token, t0 + 6 * DAY);
    expect(used.ok && used.token.renewed).toBe(false);
    expect(used.ok && used.token.expiresAt).toBe(t0 + 7 * DAY);
    expect(await store.sessions.authenticate(agent.token, t0 + 7 * DAY + 1)).toMatchObject({
      error: "token_expired",
      kind: "agent",
    });
    const defaulted = await store.sessions.createToken(alice.id, "agent", { now: t0 });
    expect(defaulted.expires_at).toBe(t0 + 90 * DAY);
  });

  test("agent token lifetimes: default 90 days, between 1 and 365", () => {
    expect(agentTokenDays(undefined)).toBe(90);
    expect(agentTokenDays(1)).toBe(1);
    expect(agentTokenDays(365)).toBe(365);
    for (const bad of [0, 366, 1.5, -3, "30", Number.NaN]) expect(agentTokenDays(bad)).toBeNull();
  });

  test("concurrent requests renew a token once", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const t0 = Date.now();
    const cli = await store.sessions.createToken(alice.id, "cli", { now: t0 });
    const at = t0 + TOKEN_TOUCH_INTERVAL_MS;
    const results = await Promise.all([1, 2, 3].map(() => store.sessions.authenticate(cli.token, at)));
    expect(results.filter((r) => r.ok && r.token.renewed)).toHaveLength(1);
  });

  test("cleanup deletes long-expired tokens, old magic links and expired auth codes only", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "cleanup");
    const t0 = Date.now();
    const old = await store.sessions.createToken(alice.id, "agent", { agentDays: 1, now: t0 });
    const fresh = await store.sessions.createToken(alice.id, "cli", { now: t0 });
    await store.sessions.ensureServiceToken("svc@svc.invalid", `eas_${"cd".repeat(24)}`, "agent", 1);

    // Expired, but within the retention window: kept (clients still get "expired").
    expect((await store.sessions.cleanupExpired(t0 + 2 * DAY)).tokens).toBe(0);
    await store.sessions.createAuthCode(app.id, alice.id, alice.session_ver);
    await store.sessions.createMagicLink("alice@acme.com");
    // Live codes and links are kept.
    expect(await store.sessions.cleanupExpired(t0)).toEqual({ tokens: 0, magicLinks: 0, authCodes: 0 });
    const later = t0 + 1 * DAY + EXPIRED_TOKEN_RETENTION_MS + 1;
    expect(await store.sessions.cleanupExpired(later)).toEqual({ tokens: 1, magicLinks: 1, authCodes: 1 });
    const left = (await dump()).map((r) => r["token_hash"]);
    expect(left).toContain(hashSecret(fresh.token));
    expect(left).not.toContain(hashSecret(old.token));
    expect(left).toHaveLength(2); // the CLI token and the service token
  });
});

describe("sign out", () => {
  test("an authenticated request can't mint after the user signed out everywhere", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const cli = await store.sessions.createToken(alice.id, "cli");
    // The request authenticated with `cli` before the sign-out…
    const authed = await store.sessions.authenticate(cli.token);
    expect(authed.ok).toBe(true);
    await store.sessions.signOutEverywhere(alice.id);
    // …and mints after it commits: refused for every kind, the legacy exchange included.
    for (const kind of ["cli", "agent", "session"] as const) {
      expect(await store.sessions.mintFrom(hashSecret(cli.token), alice.id, kind)).toBeNull();
    }
    expect(
      await store.sessions.mintFrom(hashSecret(cli.token), alice.id, "session", { consumeSource: true }),
    ).toBeNull();
    expect(await store.sessions.listTokens(alice.id)).toEqual([]);

    // A valid source mints, bound to the current version.
    const fresh = await store.sessions.createToken(alice.id, "session");
    const minted = await store.sessions.mintFrom(hashSecret(fresh.token), alice.id, "cli");
    expect(minted?.session_ver).toBe(2);
    expect(await store.sessions.resolveToken(minted!.token)).not.toBeNull();
    // Expired sources can't mint either.
    const old = await store.sessions.createToken(alice.id, "agent", { agentDays: 1, now: Date.now() - 2 * DAY });
    expect(await store.sessions.mintFrom(hashSecret(old.token), alice.id, "agent")).toBeNull();
  });

  test("a mint racing a sign-out everywhere waits for it and is refused", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const cli = await store.sessions.createToken(alice.id, "cli");
    let release!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const gate = new Promise<void>((r) => (release = r));
    const signOut = store.sessions.signOutEverywhere(alice.id, {
      agentTokens: true,
      inTx: async () => {
        entered();
        await gate;
      },
    });
    await inside;
    const mint = store.sessions.mintFrom(hashSecret(cli.token), alice.id, "agent");
    release();
    await signOut;
    expect(await mint).toBeNull();
    expect(await store.sessions.listTokens(alice.id)).toEqual([]);
  });

  test("the legacy-token exchange is single-use", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const legacy = await store.sessions.createToken(alice.id, "cli");
    const results = await Promise.all(
      [1, 2, 3].map(() =>
        store.sessions.mintFrom(hashSecret(legacy.token), alice.id, "session", { consumeSource: true }),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await store.sessions.resolveToken(legacy.token)).toBeNull();
    expect(await store.sessions.resolveToken(results.find(Boolean)!.token)).toMatchObject({ kind: "session" });
  });

  test("an IAP auth code issued before a sign-out everywhere can't be redeemed after it", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const { app } = await store.apps.createOrGet(alice, "codes-after-signout");
    const code = await store.sessions.createAuthCode(app.id, alice.id, alice.session_ver);
    const kept = await store.sessions.createAuthCode(app.id, alice.id, alice.session_ver);
    expect((await store.sessions.consumeAuthCode(kept, app.id))?.id).toBe(alice.id);
    await store.sessions.signOutEverywhere(alice.id);
    expect(await store.sessions.consumeAuthCode(code, app.id)).toBeNull();
    const after = await store.sessions.createAuthCode(app.id, alice.id, 2);
    expect((await store.sessions.consumeAuthCode(after, app.id))?.session_ver).toBe(2);
  });

  test("sign out everywhere revokes sessions and CLI tokens, bumps session_ver, keeps agent tokens", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const bob = await store.users.upsert("bob@acme.com");
    const session = await store.sessions.createToken(alice.id, "session");
    const cli = await store.sessions.createToken(alice.id, "cli");
    const agent = await store.sessions.createToken(alice.id, "agent");
    const bobs = await store.sessions.createToken(bob.id, "session");

    const { sessionVer, revoked } = await store.sessions.signOutEverywhere(alice.id);
    expect(sessionVer).toBe(2);
    expect(revoked).toBe(2);
    expect((await store.users.getById(alice.id))?.session_ver).toBe(2);
    expect(await store.sessions.resolveToken(session.token)).toBeNull();
    expect(await store.sessions.resolveToken(cli.token)).toBeNull();
    expect(await store.sessions.resolveToken(agent.token)).not.toBeNull();
    expect(await store.sessions.resolveToken(bobs.token)).not.toBeNull();
    // New sign-ins work and are bound to the new version.
    const again = await store.sessions.createToken(alice.id, "session");
    expect(await store.sessions.resolveToken(again.token)).not.toBeNull();

    await store.sessions.signOutEverywhere(alice.id, { agentTokens: true });
    expect(await store.sessions.resolveToken(agent.token)).toBeNull();
    expect(await store.sessions.resolveToken(again.token)).toBeNull();
  });

  test("a session row bound to an older session_ver is rejected (minted concurrently with a sign-out)", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const cli = await store.sessions.createToken(alice.id, "cli");
    await store.db.run("UPDATE users SET session_ver = session_ver + 1 WHERE id = ?", alice.id);
    expect(await store.sessions.authenticate(cli.token)).toEqual({ ok: false, error: "invalid_token" });
  });

  test("revoking agent tokens, one token, or a token by prefix", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const a1 = await store.sessions.createToken(alice.id, "agent");
    const a2 = await store.sessions.createToken(alice.id, "agent");
    const cli = await store.sessions.createToken(alice.id, "cli");
    const listed = await store.sessions.listTokens(alice.id);
    expect(listed.map((t) => [t.prefix, t.kind])).toEqual([
      [a1.prefix, "agent"],
      [a2.prefix, "agent"],
      [cli.prefix, "cli"],
    ]);
    expect(JSON.stringify(listed)).not.toContain(a1.token);

    expect(await store.sessions.revokeByPrefix(alice.id, a1.prefix)).toBe(1);
    expect(await store.sessions.resolveToken(a1.token)).toBeNull();
    expect(await store.sessions.revokeAgentTokens(alice.id)).toBe(1);
    expect(await store.sessions.resolveToken(a2.token)).toBeNull();
    expect(await store.sessions.revokeToken(hashSecret(cli.token))).toBe(true);
    expect(await store.sessions.listTokens(alice.id)).toEqual([]);
  });
});

describe("migration of plaintext tokens", () => {
  test("hashes existing tokens and auth codes in place; existing clients stay signed in", async () => {
    const dbPath = join(dir, "legacy.db");
    const legacy = new Database(dbPath);
    const now = new Date().toISOString();
    legacy.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
        org_domain TEXT NOT NULL, session_ver BIGINT NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
      CREATE TABLE tokens (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        actor_type TEXT NOT NULL DEFAULT 'human', created_at TEXT NOT NULL,
        service INTEGER NOT NULL DEFAULT 0, service_generation BIGINT NOT NULL DEFAULT 0);
      CREATE TABLE auth_codes (code TEXT PRIMARY KEY, app_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at BIGINT NOT NULL);
    `);
    const human = `eas_${"11".repeat(24)}`;
    const agent = `eas_${"22".repeat(24)}`;
    const service = `eas_${"33".repeat(24)}`;
    legacy.run("INSERT INTO users VALUES ('usr_a', 'alice@acme.com', 'alice', 'acme.com', 3, ?)", [now]);
    legacy.run("INSERT INTO users VALUES ('usr_s', 'smoke@smoke.invalid', 'smoke', 'smoke.invalid', 1, ?)", [now]);
    legacy.run("INSERT INTO tokens (token, user_id, actor_type, created_at) VALUES (?, 'usr_a', 'human', ?)", [
      human,
      now,
    ]);
    legacy.run("INSERT INTO tokens (token, user_id, actor_type, created_at) VALUES (?, 'usr_a', 'agent', ?)", [
      agent,
      now,
    ]);
    legacy.run(
      "INSERT INTO tokens (token, user_id, actor_type, created_at, service, service_generation) VALUES (?, 'usr_s', 'agent', ?, 1, 4)",
      [service, now],
    );
    legacy.run("INSERT INTO auth_codes VALUES ('code_legacy', 'app_x', 'usr_a', ?)", [Date.now() + 30_000]);
    legacy.close();

    const t0 = Date.now();
    const migrated = await ControlPlaneStore.open({ dbPath, storageDir: join(dir, "storage2") });
    const rows = await migrated.db.all<Record<string, unknown>>(
      "SELECT token_hash, token_prefix, kind, expires_at, session_ver FROM tokens ORDER BY token_prefix",
    );
    expect(JSON.stringify(rows)).not.toContain(human);
    expect(JSON.stringify(rows)).not.toContain(agent);
    expect(JSON.stringify(rows)).not.toContain(service);
    expect(rows.map((r) => [r["token_hash"], r["token_prefix"], r["kind"], Number(r["session_ver"])])).toEqual([
      [hashSecret(human), human.slice(0, 12), "cli", 3],
      [hashSecret(agent), agent.slice(0, 12), "agent", 3],
      [hashSecret(service), service.slice(0, 12), "service", 1],
    ]);
    // Expiries start at the migration, so nobody is signed out by it.
    expect(Number(rows[0]!["expires_at"])).toBeGreaterThanOrEqual(t0 + CLI_TOKEN_TTL_MS);
    // Migrated agent tokens get the 1-year maximum (no shared 90-day cliff).
    expect(Number(rows[1]!["expires_at"])).toBeGreaterThanOrEqual(t0 + 365 * DAY);
    expect(Number(rows[2]!["expires_at"])).toBe(0);

    expect(await migrated.sessions.resolveToken(human)).toMatchObject({ actorType: "human", kind: "cli" });
    expect(await migrated.sessions.resolveToken(agent)).toMatchObject({ actorType: "agent", kind: "agent" });
    expect(await migrated.sessions.resolveToken(service)).toMatchObject({ kind: "service" });
    expect((await migrated.sessions.consumeAuthCode("code_legacy", "app_x"))?.id).toBe("usr_a");

    // Re-running the migration is a no-op (the hashes aren't hashed again).
    const reopened = await ControlPlaneStore.open({ dbPath, storageDir: join(dir, "storage2") });
    expect(await reopened.sessions.resolveToken(human)).not.toBeNull();
  });
});
