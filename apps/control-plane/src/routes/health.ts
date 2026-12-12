import pkg from "../../package.json" with { type: "json" };
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";

export function registerHealthRoutes(router: AppRouter, { store, sse, config }: AppContext): void {
  router.get("/healthz", "public", () =>
    jsonResponse({
      ok: true,
      service: "easier-control-plane",
      version: pkg.version,
      db: store.db.kind,
      iap_subscribers: sse.subscriberCount(),
    }),
  );

  router.get("/v1/meta", "public", async () =>
    jsonResponse({
      service: "easier-control-plane",
      version: pkg.version,
      app_domain: await store.apps.appDomainFor(store.defaultEnvId),
      iap_port: config.iapPort,
    }),
  );
}
