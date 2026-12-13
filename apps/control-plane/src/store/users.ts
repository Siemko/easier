import type { DbAdapter } from "../db/adapter.ts";
import { makeId, mapUserRow, type UserRecord } from "./records.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The activation funnel's day-7 window after a sign-up: [sign-up + 7 days, sign-up + 14 days), in milliseconds
 * (docs/operations/funnel.md).
 */
export const DAY7_WINDOW = { startMs: 7 * DAY_MS, endMs: 14 * DAY_MS } as const;

export function inDay7Window(signedUpAt: number, at: number): boolean {
  return at >= signedUpAt + DAY7_WINDOW.startMs && at < signedUpAt + DAY7_WINDOW.endMs;
}

export class Users {
  constructor(private readonly db: DbAdapter) {}

  async upsert(emailRaw: string, displayName?: string): Promise<UserRecord> {
    const email = emailRaw.trim().toLowerCase();
    const atIdx = email.indexOf("@");
    const orgDomain = atIdx > 0 ? email.slice(atIdx + 1) : "local";
    const name = displayName?.trim() || (atIdx > 0 ? email.slice(0, atIdx) : email);
    await this.db.run(
      `INSERT INTO users (id, email, display_name, org_domain, session_ver, created_at) VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT (email) DO NOTHING`,
      makeId("usr"),
      email,
      name,
      orgDomain,
      new Date().toISOString(),
    );
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM users WHERE email = ?", email);
    return mapUserRow(row!);
  }

  async getByEmail(emailRaw: string): Promise<UserRecord | null> {
    const row = await this.db.get<Record<string, unknown>>(
      "SELECT * FROM users WHERE email = ?",
      emailRaw.trim().toLowerCase(),
    );
    return row ? mapUserRow(row) : null;
  }

  async getById(id: string): Promise<UserRecord | null> {
    const row = await this.db.get<Record<string, unknown>>("SELECT * FROM users WHERE id = ?", id);
    return row ? mapUserRow(row) : null;
  }

  /**
   * Records the user's first activity in their day-7 window (`active_d7_at`), if `now` is in it and none was recorded:
   * the activation funnel's only per-user activity record (one timestamp, written at most once).
   */
  /** `noteActive` for callers without the user's row: reads it first, so it writes only inside the window, once. */
  async noteActiveIfInWindow(userId: string, now: number): Promise<void> {
    const row = await this.db.get<{ created_at: string; active_d7_at: number | string }>(
      "SELECT created_at, active_d7_at FROM users WHERE id = ?",
      userId,
    );
    if (!row || Number(row.active_d7_at) !== 0 || !inDay7Window(Date.parse(row.created_at), now)) return;
    await this.noteActive(userId, now);
  }

  async noteActive(userId: string, now: number): Promise<void> {
    await this.db.run(
      "UPDATE users SET active_d7_at = ? WHERE id = ? AND active_d7_at = 0 AND created_at <= ? AND created_at > ?",
      now,
      userId,
      new Date(now - DAY7_WINDOW.startMs).toISOString(),
      new Date(now - DAY7_WINDOW.endMs).toISOString(),
    );
  }
}
