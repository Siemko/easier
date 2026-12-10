import { join, resolve } from "node:path";
import { LIMITS } from "./limits.ts";
import { createControlPlaneHandler } from "./server.ts";
import { SMOKE_EMAIL, syncSmokeAccount } from "./smoke-account.ts";
import { IapSseHub } from "./sse.ts";
import { ControlPlaneStore } from "./store/index.ts";

export { createControlPlaneHandler } from "./server.ts";
export { IapSseHub } from "./sse.ts";
export { ControlPlaneStore } from "./store/index.ts";

if (import.meta.main) {
  const port = Number(process.env["CONTROL_PLANE_PORT"] ?? 4000);
  const iapPort = Number(process.env["IAP_PORT"] ?? 8080);
  const webOrigin = process.env["WEB_ORIGIN"] ?? "http://localhost:3000";
  const devDir = resolve(process.env["EASIER_DEV_DIR"] ?? join(process.cwd(), "../../.easier-dev"));
  const appDomain = process.env["EASIER_APP_DOMAIN"] ?? "localhost";
  const s3Bucket = process.env["EASIER_S3_BUCKET"] || undefined;

  const store = await ControlPlaneStore.open({
    dbPath: join(devDir, "control-plane.db"),
    databaseUrl: process.env["DATABASE_URL"],
    storageDir: join(devDir, "storage"),
    appDomain,
    defaultEnvId: process.env["EASIER_DEFAULT_ENV_ID"] ?? "local",
    s3Bucket,
  });
  const sse = new IapSseHub(store.db);
  await sse.start();
  try {
    const smokeToken = process.env["EASIER_SMOKE_TOKEN"] || undefined;
    const smokeGeneration = Number(process.env["EASIER_SMOKE_TOKEN_GENERATION"] ?? NaN);
    const smoke = await syncSmokeAccount(
      store,
      sse,
      smokeToken ? { token: smokeToken, generation: smokeGeneration } : undefined,
    );
    if (smoke.appReady) console.log(`smoke service account ready (${SMOKE_EMAIL})`);
  } catch (err) {
    console.error(`refusing to start: EASIER_SMOKE_TOKEN: ${(err as Error).message}`);
    process.exit(1);
  }
  const handler = createControlPlaneHandler(store, sse, { iapPort, webOrigin });

  const server = Bun.serve({
    port,
    fetch: handler,
    idleTimeout: 255,
    maxRequestBodySize: LIMITS.serverRequestBytes,
  });
  console.log(
    `easier control-plane listening on http://localhost:${port} (db=${store.db.kind}, storage=${store.storageDir}, control_docs=${s3Bucket ? `s3://${s3Bucket}/control` : "fs"})`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`easier control-plane received ${signal}, shutting down`);
    try {
      // Every step is time-bounded so the task exits well within ECS's stop timeout (30s by default).
      // 1. Close IAP streams first so they reconnect right away, to a task that is not draining.
      await sse.stop(2_000);
      // 2. Let in-flight requests finish.
      const drained = await Promise.race([server.stop().then(() => true), Bun.sleep(10_000).then(() => false)]);
      if (!drained) await server.stop(true);
      // 3. Requests that finished during the drain may still have sync events queued.
      await sse.flush(5_000);
    } catch (err) {
      console.error("[shutdown] error while stopping:", err);
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}
