import { join, resolve } from "node:path";
import { LIMITS } from "./limits.ts";
import { createControlPlaneHandler } from "./server.ts";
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
  const sse = new IapSseHub();
  const handler = createControlPlaneHandler(store, sse, { iapPort, webOrigin });

  Bun.serve({
    port,
    fetch: handler,
    idleTimeout: 255,
    maxRequestBodySize: LIMITS.serverRequestBytes,
  });
  console.log(
    `easier control-plane listening on http://localhost:${port} (db=${store.db.kind}, storage=${store.storageDir}, control_docs=${s3Bucket ? `s3://${s3Bucket}/control` : "fs"})`,
  );
}
