import { randomBytes } from "node:crypto";
import type { DbAdapter } from "../db/adapter.ts";
import { mapUserRow, type UserRecord } from "./records.ts";
import { hashSecret, secretsEqual } from "./tokens.ts";
import type { Users } from "./users.ts";

/** How long a sign-in at an identity provider may take, from our redirect to its callback. */
export const OAUTH_FLOW_TTL_MS = 10 * 60 * 1000;

export type IdentityProvider = "google";

/** What a sign-in started here remembers until its callback (single use). */
export interface OAuthFlow {
  readonly provider: IdentityProvider;
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  /** The app the sign-in is for ('' for the dashboard), where in it to return, and the app IAP's sign-in state. */
  readonly appId: string;
  readonly returnTo: string;
  readonly iapState: string;
}

/** The claims of a validated Google ID token this needs. */
export interface GoogleClaims {
  readonly sub: string;
  readonly email?: unknown;
  readonly email_verified?: unknown;
  /** The Google Workspace domain of the account; absent for consumer accounts. */
  readonly hd?: unknown;
  readonly name?: unknown;
}

export type GoogleSignIn =
  | { readonly ok: true; readonly user: UserRecord; readonly linked: boolean }
  | { readonly ok: false; readonly reason: "no_email" | "email_not_verified" | "email_not_authoritative" };

/**
 * Whether Google vouches for the account's email: a verified Gmail address, or a verified address of a Google Workspace
 * account (`hd` set). Anyone can register a Google account with an address elsewhere (alice@acme.com without Acme's
 * Workspace); Google then verified the mailbox once but isn't authoritative for it, so it can't link to (or create)
 * the account of that address. Google's guidance: developers.google.com/identity/openid-connect/openid-connect.
 * `hd` is the Workspace's primary domain, which may differ from the address's (a secondary domain): not compared.
 */
export function googleEmailIsAuthoritative(claims: GoogleClaims): boolean {
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  if (!email.includes("@") || claims.email_verified !== true) return false;
  const gmail = email.endsWith("@gmail.com") || email.endsWith("@googlemail.com");
  return gmail || (typeof claims.hd === "string" && claims.hd.trim() !== "");
}

/** Linked identity-provider accounts and the sign-ins in progress with them. */
export class Identities {
  constructor(
    private readonly db: DbAdapter,
    private readonly users: Users,
  ) {}

  /** Records a sign-in in progress; returns the raw handle for the browser's flow cookie (only its hash is kept). */
  async createFlow(flow: OAuthFlow, now = Date.now()): Promise<string> {
    const handle = randomBytes(32).toString("base64url");
    await this.db.run(
      `INSERT INTO oauth_flows (handle_hash, provider, state, nonce, code_verifier, app_id, return_to, iap_state,
         expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      hashSecret(handle),
      flow.provider,
      flow.state,
      flow.nonce,
      flow.codeVerifier,
      flow.appId,
      flow.returnTo,
      flow.iapState,
      now + OAUTH_FLOW_TTL_MS,
      now,
    );
    return handle;
  }

  /**
   * Takes the sign-in started by the browser holding `handle`, if it is still live and the callback's `state` is its
   * own. One atomic DELETE ... RETURNING on both: of concurrent callbacks exactly one gets it, and a callback with
   * another state (one crafted by another site) leaves it alone, so it can't cancel a sign-in in progress.
   */
  async consumeFlow(handle: string, state: string, now = Date.now()): Promise<OAuthFlow | null> {
    if (!handle || !state) return null;
    const row = await this.db.get<Record<string, unknown>>(
      "DELETE FROM oauth_flows WHERE handle_hash = ? AND state = ? RETURNING *",
      hashSecret(handle),
      state,
    );
    if (!row || Number(row["expires_at"]) <= now) return null;
    if (!secretsEqual(state, String(row["state"]))) return null;
    return {
      provider: String(row["provider"]) as IdentityProvider,
      state: String(row["state"]),
      nonce: String(row["nonce"]),
      codeVerifier: String(row["code_verifier"]),
      appId: String(row["app_id"]),
      returnTo: String(row["return_to"]),
      iapState: String(row["iap_state"]),
    };
  }

  /**
   * The user a validated Google sign-in is. A Google account already linked (by its immutable `sub`) signs in as its
   * user, whatever its email says now. Otherwise the account is linked to the user of its email (created if new), but
   * only when Google is authoritative for that email (`googleEmailIsAuthoritative`).
   */
  async signInWithGoogle(claims: GoogleClaims, now = Date.now()): Promise<GoogleSignIn> {
    const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
    const hd = typeof claims.hd === "string" ? claims.hd.trim().toLowerCase() : "";
    const linked = await this.db.get<Record<string, unknown>>(
      `SELECT u.* FROM user_identities i JOIN users u ON u.id = i.user_id WHERE i.provider = 'google' AND i.subject = ?`,
      claims.sub,
    );
    if (linked) {
      await this.db.run(
        `UPDATE user_identities SET email = ?, hosted_domain = ?, last_login_at = ?
         WHERE provider = 'google' AND subject = ?`,
        email,
        hd,
        now,
        claims.sub,
      );
      return { ok: true, user: mapUserRow(linked), linked: false };
    }
    if (!email.includes("@")) return { ok: false, reason: "no_email" };
    if (claims.email_verified !== true) return { ok: false, reason: "email_not_verified" };
    if (!googleEmailIsAuthoritative(claims)) return { ok: false, reason: "email_not_authoritative" };

    const name = typeof claims.name === "string" ? claims.name : undefined;
    const user = await this.users.upsert(email, name);
    const inserted = await this.db.run(
      `INSERT INTO user_identities (provider, subject, user_id, email, hosted_domain, created_at, last_login_at)
       VALUES ('google', ?, ?, ?, ?, ?, ?) ON CONFLICT (provider, subject) DO NOTHING`,
      claims.sub,
      user.id,
      email,
      hd,
      now,
      now,
    );
    // A concurrent first sign-in of the same account linked it first: whoever won, it is linked to one user.
    const owner = await this.db.get<Record<string, unknown>>(
      `SELECT u.* FROM user_identities i JOIN users u ON u.id = i.user_id WHERE i.provider = 'google' AND i.subject = ?`,
      claims.sub,
    );
    return { ok: true, user: owner ? mapUserRow(owner) : user, linked: inserted.changes === 1 };
  }

  /** The Google Workspace domain the user last signed in with (verified by Google), or '' if none. */
  async workspaceDomain(userId: string): Promise<string> {
    const row = await this.db.get<{ hosted_domain: string }>(
      `SELECT hosted_domain FROM user_identities WHERE user_id = ? AND provider = 'google' AND hosted_domain <> ''
       ORDER BY last_login_at DESC LIMIT 1`,
      userId,
    );
    return row?.hosted_domain ?? "";
  }

  /** Deletes sign-ins that can no longer complete. */
  async cleanupExpired(now = Date.now()): Promise<number> {
    return (await this.db.run("DELETE FROM oauth_flows WHERE expires_at < ?", now)).changes;
  }
}
