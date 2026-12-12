import { join, resolve } from "node:path";
import { ContainerRuntime, loadContainerRuntimeConfig } from "./container-runtime.ts";
import { LambdaRuntime, loadLambdaRuntimeConfig } from "./lambda-runtime.ts";
import { LIMITS } from "./limits.ts";
import { CostTagger } from "./cost-tagger.ts";
import { createContainerAws, createCostTagAws, createRuntimeAws } from "./runtime-aws.ts";
import { createControlPlaneHandler } from "./server.ts";
import { parseSmokeCredential, SMOKE_EMAIL, syncSmokeAccount } from "./smoke-account.ts";
import { IapSseHub } from "./sse.ts";
import { isValidAppDomain } from "./store/apps.ts";
import { ControlPlaneStore } from "./store/index.ts";

export { createControlPlaneHandler } from "./server.ts";
export { ContainerRuntime } from "./container-runtime.ts";
export { LambdaRuntime } from "./lambda-runtime.ts";
export { IapSseHub } from "./sse.ts";
export { ControlPlaneStore } from "./store/index.ts";

if (import.meta.main) {
  const port = Number(process.env["CONTROL_PLANE_PORT"] ?? 4000);
  const iapPort = Number(process.env["IAP_PORT"] ?? 8080);
  const webOrigin = process.env["WEB_ORIGIN"] ?? "http://localhost:3000";
  const devDir = resolve(process.env["EASIER_DEV_DIR"] ?? join(process.cwd(), "../../.easier-dev"));
  const appDomain = process.env["EASIER_APP_DOMAIN"] ?? "localhost";
  const s3Bucket = process.env["EASIER_S3_BUCKET"] || undefined;
  let lambdaConfig: ReturnType<typeof loadLambdaRuntimeConfig>;
  let containerConfig: ReturnType<typeof loadContainerRuntimeConfig>;
  try {
    lambdaConfig = loadLambdaRuntimeConfig(process.env);
    containerConfig = loadContainerRuntimeConfig(process.env, lambdaConfig);
  } catch (err) {
    console.error(`refusing to start: ${(err as Error).message}`);
    process.exit(1);
  }

  const store = await ControlPlaneStore.open({
    dbPath: join(devDir, "control-plane.db"),
    databaseUrl: process.env["DATABASE_URL"],
    storageDir: join(devDir, "storage"),
    appDomain,
    defaultEnvId: process.env["EASIER_DEFAULT_ENV_ID"] ?? "local",
    s3Bucket,
  });
  // Only with an explicit EASIER_APP_DOMAIN: a server started without one (local development) never moves apps.
  if (process.env["EASIER_APP_DOMAIN"]) {
    if (!isValidAppDomain(appDomain)) {
      console.error(`refusing to start: EASIER_APP_DOMAIN ${JSON.stringify(appDomain)} is not a lowercase DNS name`);
      process.exit(1);
    }
    try {
      for (const moved of await store.apps.rehostToAppDomain()) {
        console.log(`[app-domain] ${moved.slug}: ${moved.from} -> ${moved.to}`);
      }
    } catch (err) {
      console.error(`refusing to start: moving apps to the app domain ${appDomain} failed: ${(err as Error).message}`);
      process.exit(1);
    }
  }
  const sse = new IapSseHub(store.db);
  await sse.start();
  try {
    const credential = parseSmokeCredential(process.env["EASIER_SMOKE_CREDENTIAL"] || undefined);
    const smoke = await syncSmokeAccount(store, sse, credential);
    if (smoke.appReady) console.log(`smoke service account ready (${SMOKE_EMAIL})`);
  } catch (err) {
    console.error(`refusing to start: EASIER_SMOKE_CREDENTIAL: ${(err as Error).message}`);
    process.exit(1);
  }
  const lambdaRuntime = lambdaConfig
    ? new LambdaRuntime(store, sse, createRuntimeAws(lambdaConfig), lambdaConfig)
    : undefined;
  lambdaRuntime?.start();
  const containerRuntime =
    containerConfig && lambdaRuntime
      ? new ContainerRuntime(store, sse, createContainerAws(containerConfig), containerConfig, {
          stopBuilds: (ids) => lambdaRuntime.stopBuildsById(ids),
        })
      : undefined;
  containerRuntime?.start();
  // Cost allocation tags on apps' existing resources, off the runtimes' critical paths (docs/operations/costs.md).
  const costTagger = lambdaConfig
    ? new CostTagger(
        store,
        createCostTagAws(lambdaConfig, containerConfig?.cluster ?? `easier-${lambdaConfig.envId}`),
        lambdaConfig,
      )
    : undefined;
  costTagger?.start();
  const handler = createControlPlaneHandler(store, sse, { iapPort, webOrigin }, lambdaRuntime, containerRuntime);

  // Expired tokens, magic links and auth codes are deleted hourly (every task runs it; the deletes are idempotent).
  const cleanupAuth = () =>
    store.sessions.cleanupExpired().catch((err) => console.error("[auth] cleanup of expired tokens failed:", err));
  void cleanupAuth();
  const authCleanupTimer = setInterval(() => void cleanupAuth(), 60 * 60 * 1000);
  authCleanupTimer.unref();

  const server = Bun.serve({
    port,
    fetch: handler,
    idleTimeout: 255,
    maxRequestBodySize: LIMITS.serverRequestBytes,
  });
  console.log(
    `easier control-plane listening on http://localhost:${port} (db=${store.db.kind}, storage=${store.storageDir}, control_docs=${s3Bucket ? `s3://${s3Bucket}/control` : "fs"}, server_runtime=${lambdaConfig ? "lambda" : "local"}${containerConfig ? "+ecs" : ""})`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`easier control-plane received ${signal}, shutting down`);
    clearInterval(authCleanupTimer);
    try {
      // Every step is time-bounded so the task exits well within ECS's stop timeout (30s by default).
      // 1. Close IAP streams first so they reconnect right away, to a task that is not draining.
      await sse.stop(2_000);
      // Stop starting build/function work; leases of work cut short expire and another task resumes it.
      await Promise.all([lambdaRuntime?.stop(3_000), containerRuntime?.stop(3_000), costTagger?.stop(3_000)]);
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
