import type { IapAclRecord, IapRouteRecord, IapSnapshot } from "@easier/schema";
import type { DbAdapter, DbQueries } from "../db/adapter.ts";
import { groupGrantsByApp, type AppGrantRow, type Apps } from "./apps.ts";
import type { Connectors } from "./connectors.ts";
import { mapAppRow, type AppRecord, type ConnectorRecord } from "./records.ts";

/** Where the IAP reaches a container app: its proxy sidecar, through the environment's Cloud Map namespace. */
export function containerHost(app: Pick<AppRecord, "short_id" | "env_id">): string {
  return `app-${app.short_id}.easier-${app.env_id}.internal:8088`;
}

/** How long a deleted app's route version stays in snapshots (the IAPs' tombstones). */
export const TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;

const ROUTE_CONTAINER_STATES = new Set(["running", "updating", "restarting", "failed", "asleep", "waking"]);

/** A container app not served by a task (e.g. under a maintenance hold) shows the "updating" page. */
function routeContainerState(state: string): NonNullable<IapRouteRecord["container_state"]> {
  return (ROUTE_CONTAINER_STATES.has(state) ? state : "updating") as NonNullable<IapRouteRecord["container_state"]>;
}

/** Every environment IAPs may stream (any with apps, and every registered one). */
export async function listEnvIds(q: DbQueries): Promise<string[]> {
  const rows = await q.all<{ env_id: string }>(
    "SELECT DISTINCT env_id FROM apps UNION SELECT id AS env_id FROM environments",
  );
  return rows.map((r) => r.env_id);
}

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
      route_version: app.route_version,
      host_claim: app.host_claim || undefined,
      runtime_tier: app.runtime_tier,
      active_release_id: app.active_release_id,
      db_engine: app.db_engine,
      spa_fallback: app.spa_fallback,
      state: app.state,
      owner_email: app.owner_email,
      // The IAP invokes the function whenever an ARN is present; any other release must be served by its own tier.
      lambda_arn: app.runtime_tier === "serverless" && app.lambda_arn ? app.lambda_arn : undefined,
      ...(app.runtime_tier === "container"
        ? {
            container_host: containerHost(app),
            container_state: routeContainerState(app.container_state),
            serving_token: app.container_token || undefined,
          }
        : {}),
      webhooks: manifest.webhooks ?? [],
      crons: manifest.crons ?? [],
      ...(manifest.security?.allow_cross_site_requests ? { allow_cross_site_requests: true } : {}),
    };
  }

  async aclRecord(app: AppRecord, q: DbQueries = this.db): Promise<IapAclRecord> {
    return this.toAclRecord(app, await this.apps.grants(app.id, q));
  }

  /**
   * Everything is read in one transaction, so the snapshot is one moment of the database: an app's route, its ACL
   * (visibility, epoch and grants) and the tombstones can't come from either side of a change committing meanwhile.
   * On Postgres it is a read-only REPEATABLE READ transaction (one MVCC snapshot for every statement); SQLite's
   * transaction holds the database lock, so nothing commits between its statements.
   */
  async snapshot(envId: string): Promise<IapSnapshot & { readonly connectors: readonly ConnectorRecord[] }> {
    return this.db.transaction(async (tx) => {
      if (this.db.kind === "postgres") await tx.exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      return this.readSnapshot(tx, envId);
    });
  }

  private async readSnapshot(
    q: DbQueries,
    envId: string,
  ): Promise<IapSnapshot & { readonly connectors: readonly ConnectorRecord[] }> {
    // Tombstones are of apps deleted within TOMBSTONE_TTL_MS: a late event doesn't outlive that (events are delivered
    // within seconds, and the outbox keeps them an hour), so older deletes needn't grow every snapshot forever.
    const rows = (
      await q.all<Record<string, unknown>>(
        "SELECT * FROM apps WHERE env_id = ? AND (state != 'deleted' OR deleted_at > ?)",
        envId,
        Date.now() - TOMBSTONE_TTL_MS,
      )
    ).map(mapAppRow);
    const appRows = rows.filter((app) => app.state !== "deleted");
    const deleted = rows.filter((app) => app.state === "deleted");
    const grantRows = await q.all<AppGrantRow>(
      `SELECT g.app_id, g.principal_type, g.principal_id, g.role FROM app_acl_grants g
       JOIN apps a ON a.id = g.app_id
       WHERE a.env_id = ?
       ORDER BY g.created_at ASC, g.principal_type ASC, g.principal_id ASC`,
      envId,
    );
    const grantsByApp = groupGrantsByApp(grantRows);

    const routes: IapRouteRecord[] = [];
    const acls: IapAclRecord[] = [];
    for (const app of appRows) {
      routes.push(this.routeRecord(app));
      acls.push(this.toAclRecord(app, grantsByApp.get(app.id) ?? []));
    }

    const users = await q.all<{ id: string; session_ver: number | string }>(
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
      connectors: await this.connectors.listForEnv(envId, q),
      revoked_users: revoked,
      deleted_routes: Object.fromEntries(deleted.map((d) => [d.id, d.route_version])),
    };
  }

  /** Every environment IAPs may stream (any with apps, and every registered one). */
  envIds(q: DbQueries = this.db): Promise<string[]> {
    return listEnvIds(q);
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
