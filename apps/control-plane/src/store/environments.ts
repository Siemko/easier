import { randomBytes } from "node:crypto";
import type { DbAdapter } from "../db/adapter.ts";
import { makeId, slugify, type EnvironmentRecord } from "./records.ts";

export class Environments {
  constructor(private readonly db: DbAdapter) {}

  async listForOwner(ownerUserId: string): Promise<EnvironmentRecord[]> {
    return this.db.all<EnvironmentRecord>(
      "SELECT * FROM environments WHERE owner_user_id = ? ORDER BY created_at DESC",
      ownerUserId,
    );
  }

  async get(id: string): Promise<EnvironmentRecord | null> {
    return this.db.get<EnvironmentRecord>("SELECT * FROM environments WHERE id = ?", id);
  }

  async createByoc(
    ownerUserId: string,
    input: { readonly slug: string; readonly aws_region: string; readonly app_domain: string; readonly default_runtime: string },
  ): Promise<EnvironmentRecord> {
    const id = makeId("env");
    const slug = slugify(input.slug);
    const externalId = `ext_${randomBytes(24).toString("hex")}`;
    const now = new Date().toISOString();
    await this.db.run(
      `INSERT INTO environments (id, owner_user_id, slug, ownership, aws_region, external_id, app_domain, default_runtime, status, created_at)
       VALUES (?, ?, ?, 'byoc', ?, ?, ?, ?, 'pending_bootstrap', ?)`,
      id,
      ownerUserId,
      slug,
      input.aws_region,
      externalId,
      input.app_domain.trim(),
      input.default_runtime === "container" ? "container" : "auto",
      now,
    );
    return (await this.get(id))!;
  }

  async markVerified(
    id: string,
    details: { readonly role_arn: string; readonly data_bucket: string; readonly aws_account_id: string },
  ): Promise<EnvironmentRecord> {
    const now = new Date().toISOString();
    await this.db.run(
      `UPDATE environments
       SET role_arn = ?, data_bucket = ?, aws_account_id = ?, status = 'healthy', last_verified_at = ?
       WHERE id = ?`,
      details.role_arn,
      details.data_bucket,
      details.aws_account_id,
      now,
      id,
    );
    return (await this.get(id))!;
  }

  async delete(id: string, ownerUserId: string): Promise<void> {
    await this.db.run("DELETE FROM environments WHERE id = ? AND owner_user_id = ?", id, ownerUserId);
  }
}
