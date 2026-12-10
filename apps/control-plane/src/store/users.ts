import type { DbAdapter } from "../db/adapter.ts";
import { makeId, mapUserRow, type UserRecord } from "./records.ts";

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
}
