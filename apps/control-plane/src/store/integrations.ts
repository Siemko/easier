import type { DbAdapter } from "../db/adapter.ts";
import { makeId, type IntegrationRequestRecord } from "./records.ts";

export class IntegrationRequests {
  constructor(private readonly db: DbAdapter) {}

  async list(): Promise<IntegrationRequestRecord[]> {
    return this.db.all<IntegrationRequestRecord>(
      "SELECT * FROM integration_requests ORDER BY votes DESC, created_at DESC LIMIT 50",
    );
  }

  async create(email: string, name: string, category = "connector", notes = ""): Promise<IntegrationRequestRecord> {
    const id = makeId("ireq");
    const now = new Date().toISOString();
    await this.db.run(
      "INSERT INTO integration_requests (id, requested_by_email, name, category, notes, votes, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
      id,
      email,
      name.trim(),
      category,
      notes.trim(),
      now,
    );
    return { id, requested_by_email: email, name: name.trim(), category, notes: notes.trim(), votes: 1, created_at: now };
  }
}
