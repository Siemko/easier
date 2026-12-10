import type { DbQueries } from "./db/adapter.ts";
import type { IapSseHub } from "./sse.ts";
import type { ControlPlaneStore } from "./store/index.ts";

/**
 * Appends the IAP sync events for a change to `appId`'s route (route, optionally ACL, and a secrets/config refresh)
 * through `tx`, so they are committed with the change and can't be lost to a crash after it.
 */
export async function publishAppChangeInTx(
  store: ControlPlaneStore,
  sse: IapSseHub,
  tx: DbQueries,
  appId: string,
  options: { readonly acl: boolean },
): Promise<void> {
  const app = (await store.apps.getById(appId, tx))!;
  await sse.publishInTx(tx, { type: "route.upsert", route: store.dataplane.routeRecord(app) }, app.env_id);
  if (options.acl) {
    await sse.publishInTx(tx, { type: "acl.upsert", acl: await store.dataplane.aclRecord(app, tx) }, app.env_id);
  }
  await sse.publishInTx(tx, { type: "app.secrets", app_id: app.id }, app.env_id);
}
