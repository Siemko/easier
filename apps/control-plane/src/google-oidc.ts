import * as oidc from "openid-client";
import type { GoogleClaims } from "./store/identities.ts";

/** Google sign-in's OAuth client (docs/operations/google-sign-in.md). */
export interface GoogleSignInConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  /** Another OpenID Provider and fetch (tests); Google and the global fetch otherwise. */
  readonly issuer?: string;
  readonly fetch?: typeof fetch;
}

export const GOOGLE_ISSUER = "https://accounts.google.com";

/**
 * `EASIER_GOOGLE_OAUTH`: the whole Secrets Manager secret, either `{"client_id":"…","client_secret":"…"}` or the JSON
 * file Google's console downloads for a Web application client (`{"web":{"client_id":…,"client_secret":…,…}}`, the
 * rest of it ignored). Unset or empty: Google sign-in is off. Throws when it is set but malformed (the control plane
 * refuses to start).
 */
export function parseGoogleOAuthConfig(raw: string | undefined): GoogleSignInConfig | null {
  if (!raw || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('must be JSON: {"client_id":"…","client_secret":"…"} or the client file Google downloads');
  }
  const top = (parsed ?? {}) as Record<string, unknown>;
  if (top["installed"] !== undefined) {
    throw new Error("is a desktop OAuth client; Google sign-in needs a Web application client");
  }
  const client = (typeof top["web"] === "object" && top["web"] !== null ? top["web"] : top) as Record<string, unknown>;
  const clientId = typeof client["client_id"] === "string" ? client["client_id"].trim() : "";
  const clientSecret = typeof client["client_secret"] === "string" ? client["client_secret"].trim() : "";
  if (!clientId.endsWith(".apps.googleusercontent.com")) {
    throw new Error("client_id must be a Google OAuth web client id (…apps.googleusercontent.com)");
  }
  if (clientSecret.length < 10) throw new Error("client_secret is missing");
  return { clientId, clientSecret };
}

/** The values a sign-in must remember until its callback (kept server-side, in `oauth_flows`). */
export interface AuthorizationStart {
  readonly url: URL;
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
}

export interface GoogleOidc {
  /** Google's authorization URL for a new sign-in: authorization code flow with PKCE (S256), `state` and `nonce`. */
  start(redirectUri: string): Promise<AuthorizationStart>;
  /**
   * Redeems the callback's code and validates the ID token (issuer, audience, expiry, nonce; it comes straight from
   * Google's token endpoint over TLS). `callbackUrl` must be built from our public origin (it is also the
   * `redirect_uri`), never from the request's Host.
   */
  finish(
    callbackUrl: URL,
    checks: { readonly state: string; readonly nonce: string; readonly codeVerifier: string },
  ): Promise<GoogleClaims>;
}

export function createGoogleOidc(config: GoogleSignInConfig): GoogleOidc {
  // Discovered once, on first use (a failed discovery is retried by the next sign-in, not cached).
  let discovered: Promise<oidc.Configuration> | null = null;
  const configuration = () => {
    discovered ??= oidc
      .discovery(
        new URL(config.issuer ?? GOOGLE_ISSUER),
        config.clientId,
        undefined,
        oidc.ClientSecretPost(config.clientSecret),
        config.fetch ? { [oidc.customFetch]: config.fetch } : undefined,
      )
      .catch((err: unknown) => {
        discovered = null;
        throw err;
      });
    return discovered;
  };

  return {
    async start(redirectUri) {
      const server = await configuration();
      const codeVerifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const url = oidc.buildAuthorizationUrl(server, {
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "openid email profile",
        code_challenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
        code_challenge_method: "S256",
        state,
        nonce,
        // Always let people pick the account (several Google accounts in one browser are common).
        prompt: "select_account",
      });
      return { url, state, nonce, codeVerifier };
    },

    async finish(callbackUrl, checks) {
      const server = await configuration();
      const tokens = await oidc.authorizationCodeGrant(server, callbackUrl, {
        pkceCodeVerifier: checks.codeVerifier,
        expectedState: checks.state,
        expectedNonce: checks.nonce,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims || typeof claims.sub !== "string" || !claims.sub) throw new Error("ID token without a subject");
      return claims as GoogleClaims;
    },
  };
}
