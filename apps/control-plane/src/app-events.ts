import type { DbQueries } from "./db/adapter.ts";
import type { IapSseHub } from "./sse.ts";
import type { ControlPlaneStore } from "./store/index.ts";

/**
 * Appends the IAP sync events for a change to `appId`'s route (route, optionally ACL, and a secrets/config refresh
 * unless `secrets` is false) through `tx`, so they are committed with the change and can't be lost to a crash after it.
 */
export async function publishAppChangeInTx(
  store: ControlPlaneStore,
  sse: Pick<IapSseHub, "publishInTx">,
  tx: DbQueries,
  appId: string,
  options: { readonly acl: boolean; readonly secrets?: boolean },
): Promise<void> {
  const app = (await store.apps.getById(appId, tx))!;
  await sse.publishInTx(tx, { type: "route.upsert", route: store.dataplane.routeRecord(app) }, app.env_id);
  if (options.acl) {
    await sse.publishInTx(tx, { type: "acl.upsert", acl: await store.dataplane.aclRecord(app, tx) }, app.env_id);
  }
  if (options.secrets !== false) await sse.publishInTx(tx, { type: "app.secrets", app_id: app.id }, app.env_id);
}

/**
 * Appends `appId`'s `route.delete` (with the route version its delete committed: the IAPs' tombstone) through `tx`, in
 * the delete's transaction: a crash after the commit can't leave IAPs serving the deleted app.
 */
export async function publishRouteDeleteInTx(
  store: ControlPlaneStore,
  sse: Pick<IapSseHub, "publishInTx">,
  tx: DbQueries,
  appId: string,
): Promise<void> {
  const app = await store.apps.getById(appId, tx);
  if (!app) return;
  await sse.publishInTx(tx, { type: "route.delete", app_id: app.id, route_version: app.route_version }, app.env_id);
}
