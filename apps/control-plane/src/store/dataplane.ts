import type { IapAclRecord, IapRouteRecord, IapSnapshot } from "@easier/schema";
import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { groupGrantsByApp, type AppGrantRow, type Apps } from "./apps.ts";
import type { Connectors } from "./connectors.ts";
import { mapAppRow, type AppRecord, type ConnectorRecord } from "./records.ts";

/** Builds the route/ACL records the IAP consumes, individually and as an environment snapshot. */
export class DataPlane {
  constructor(
    private readonly db: DbAdapter,
    private readonly apps: Apps,
    private readonly connectors: Connectors,
  ) {}

  routeRecord(app: AppRecord): IapRouteRecord {
    const manifest = this.apps.manifest(app);
    return {
      app_id: app.id,
      slug: app.slug,
      hostname: app.hostname,
      runtime_tier: app.runtime_tier,
      active_release_id: app.active_release_id,
      db_engine: app.db_engine,
      spa_fallback: app.spa_fallback,
      state: app.state,
      owner_email: app.owner_email,
      // The IAP invokes the function whenever an ARN is present; a static release must be served from S3 instead.
      lambda_arn: app.runtime_tier !== "static" && app.lambda_arn ? app.lambda_arn : undefined,
      webhooks: manifest.webhooks ?? [],
      crons: manifest.crons ?? [],
    };
  }

  async aclRecord(app: AppRecord, q: DbQueries = this.db): Promise<IapAclRecord> {
    return this.toAclRecord(app, await this.apps.grants(app.id, q));
  }

  async snapshot(envId: string): Promise<IapSnapshot & { readonly connectors: readonly ConnectorRecord[] }> {
    const appRows = await this.db.all<Record<string, unknown>>(
      "SELECT * FROM apps WHERE state != 'deleted' AND env_id = ?",
      envId,
    );
    const grantRows = await this.db.all<AppGrantRow>(
      `SELECT g.app_id, g.principal_type, g.principal_id, g.role FROM app_acl_grants g
       JOIN apps a ON a.id = g.app_id
       WHERE a.env_id = ? AND a.state != 'deleted'
       ORDER BY g.created_at ASC, g.principal_type ASC, g.principal_id ASC`,
      envId,
    );
    const grantsByApp = groupGrantsByApp(grantRows);

    const routes: IapRouteRecord[] = [];
    const acls: IapAclRecord[] = [];
    for (const raw of appRows) {
      const app = mapAppRow(raw);
      routes.push(this.routeRecord(app));
      acls.push(this.toAclRecord(app, grantsByApp.get(app.id) ?? []));
    }

    const users = await this.db.all<{ id: string; session_ver: number | string }>(
      "SELECT id, session_ver FROM users WHERE session_ver > 1",
    );
    const revoked: Record<string, number> = {};
    for (const u of users) {
      revoked[u.id] = Number(u.session_ver);
    }

    return {
      env_id: envId,
      routes,
      acls,
      connectors: await this.connectors.listForEnv(envId),
      revoked_users: revoked,
    };
  }

  private toAclRecord(app: AppRecord, grants: IapAclRecord["grants"]): IapAclRecord {
    return {
      app_id: app.id,
      visibility: app.visibility,
      org_domain: app.org_domain,
      acl_epoch: app.acl_epoch,
      grants: [...grants],
    };
  }
}
