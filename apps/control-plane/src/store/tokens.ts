import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * What a bearer/cookie token is for. Each kind has its own lifetime:
 * - `session`: a browser session (the dashboard's cookie), 30 days, renewed on use
 * - `cli`: a CLI token minted in the dashboard, 90 days, renewed on use
 * - `agent`: an agent (MCP) token, an explicit expiry chosen at creation (default 90 days, at most 1 year)
 * - `service`: a service account's configured credential (the smoke account): no expiry, rotated by generation
 *
 * `session` and `cli` tokens are bound to the user's `session_ver` ("sign out everywhere" bumps it).
 */
export type TokenKind = "session" | "cli" | "agent" | "service";

const DAY_MS = 24 * 60 * 60 * 1000;

export const SESSION_TTL_MS = 30 * DAY_MS;
export const CLI_TOKEN_TTL_MS = 90 * DAY_MS;
export const AGENT_TOKEN_DEFAULT_DAYS = 90;
export const AGENT_TOKEN_MAX_DAYS = 365;
/** Sliding renewal (and `last_used_at`) is written at most this often per token. */
export const TOKEN_TOUCH_INTERVAL_MS = 60 * 60 * 1000;
/** Expired tokens are kept this long (so a client gets "expired" rather than "invalid"), then deleted. */
export const EXPIRED_TOKEN_RETENTION_MS = 30 * DAY_MS;
export const MAGIC_LINK_TTL_MS = 10 * 60 * 1000;
export const AUTH_CODE_TTL_MS = 30_000;

/** Kinds whose expiry slides forward on use, and which "sign out everywhere" revokes. */
export const SLIDING_KINDS: ReadonlySet<TokenKind> = new Set(["session", "cli"]);

export function slidingTtlMs(kind: TokenKind): number {
  return kind === "session" ? SESSION_TTL_MS : CLI_TOKEN_TTL_MS;
}

/** Length of the non-secret prefix kept for display (`eas_` + 8 hex characters: 32 of the token's 192 bits). */
export const TOKEN_PREFIX_LENGTH = 12;

/** A new high-entropy token: `eas_` + 48 hex characters (192 bits). */
export function newToken(): string {
  return `eas_${randomBytes(24).toString("hex")}`;
}

/**
 * A new data-plane token (one environment's IAP credential): `edp_` + 48 hex characters (192 bits). Its own prefix,
 * so it can't be mistaken for a user token (and secret scanners can tell them apart); same display prefix length.
 */
export function newDataPlaneToken(): string {
  return `edp_${randomBytes(24).toString("hex")}`;
}

/** What is stored for a token (or one-time code): its SHA-256, hex. The raw value never reaches the database. */
export function hashSecret(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

export function tokenPrefix(raw: string): string {
  return raw.slice(0, TOKEN_PREFIX_LENGTH);
}

/** Constant-time comparison of two secrets (different lengths compare unequal without leaking where). */
export function secretsEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

/** Validates an agent token lifetime in days (default 90, between 1 and 365). Returns null when invalid. */
export function agentTokenDays(raw: unknown): number | null {
  if (raw === undefined || raw === null) return AGENT_TOKEN_DEFAULT_DAYS;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > AGENT_TOKEN_MAX_DAYS) return null;
  return raw;
}
