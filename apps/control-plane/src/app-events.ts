import type { DbQueries } from "./db/adapter.ts";
import type { IapSseHub } from "./sse.ts";
import type { ControlPlaneStore } from "./store/index.ts";

/**
 * Appends the IAP sync events for a change to `appId`'s route (optionally its ACL, then the route, and a secrets/config
 * refresh unless `secrets` is false) through `tx`, so they are committed with the change and can't be lost to a crash
 * after it. The ACL comes first: an IAP never serves a (restored) route with an ACL older than it. Call it after the
 * change wrote the app's row (whose lock orders it with every other write of the app), or use `republishAppInTx`.
 */
export async function publishAppChangeInTx(
  store: ControlPlaneStore,
  sse: Pick<IapSseHub, "publishInTx">,
  tx: DbQueries,
  appId: string,
  options: { readonly acl: boolean; readonly secrets?: boolean },
): Promise<void> {
  const app = (await store.apps.getById(appId, tx))!;
  if (options.acl) {
    await sse.publishInTx(tx, { type: "acl.upsert", acl: await store.dataplane.aclRecord(app, tx) }, app.env_id);
  }
  await sse.publishInTx(tx, { type: "route.upsert", route: store.dataplane.routeRecord(app) }, app.env_id);
  if (options.secrets !== false) await sse.publishInTx(tx, { type: "app.secrets", app_id: app.id }, app.env_id);
}

/**
 * Republishes `appId`'s route and ACL as they are, without changing them: the app's row is locked first (as every
 * write of the app locks it) and read under that lock, so a change committing meanwhile (a quarantine, a delete) is
 * either seen here or published after this, never overtaken by a state read before it.
 */
export async function republishAppInTx(
  store: ControlPlaneStore,
  sse: Pick<IapSseHub, "publishInTx">,
  tx: DbQueries,
  appId: string,
  options: { readonly acl: boolean } = { acl: true },
): Promise<void> {
  const app = await store.apps.lockRow(tx, appId);
  if (!app || app.state === "deleted") return;
  await publishAppChangeInTx(store, sse, tx, appId, { acl: options.acl, secrets: false });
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
