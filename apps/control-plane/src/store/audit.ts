import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { makeId, type AuditEventRecord } from "./records.ts";

export class AuditLog {
  constructor(
    private readonly db: DbAdapter,
    private readonly storageDir: string,
  ) {}

  async record(
    appId: string,
    actorEmail: string,
    actorType: string,
    eventType: string,
    message: string,
    metadata: Record<string, unknown> = {},
    q: DbQueries = this.db,
  ): Promise<void> {
    await q.run(
      `INSERT INTO audit_events (id, app_id, actor_email, actor_type, event_type, message, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      makeId("aud"),
      appId,
      actorEmail,
      actorType,
      eventType,
      message,
      JSON.stringify(metadata),
      new Date().toISOString(),
    );
  }

  async listAppLogs(appId: string, limit = 50): Promise<readonly AuditEventRecord[]> {
    const audits = await this.db.all<AuditEventRecord>(
      "SELECT * FROM audit_events WHERE app_id = ? ORDER BY created_at DESC LIMIT ?",
      appId,
      Math.max(1, Math.min(200, limit)),
    );

    const runtimeLogPath = join(this.storageDir, "apps", appId, "logs", "runtime.log");
    const runtimeEvents: AuditEventRecord[] = [];
    if (existsSync(runtimeLogPath)) {
      const lines = readFileSync(runtimeLogPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
      const tail = lines.slice(-limit);
      for (let i = 0; i < tail.length; i++) {
        try {
          const parsed = JSON.parse(tail[i]!) as { ts?: string; stream?: string; message?: string };
          runtimeEvents.push({
            id: `rt_${i}`,
            app_id: appId,
            actor_email: "runtime",
            actor_type: parsed.stream ?? "stdout",
            event_type: `runtime.${parsed.stream ?? "stdout"}`,
            message: parsed.message ?? "",
            metadata_json: "{}",
            created_at: parsed.ts ?? new Date().toISOString(),
          });
        } catch {
          // ignore
        }
      }
    }

    return [...runtimeEvents, ...audits]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit);
  }
}
