import { join, resolve } from "node:path";
import { ContainerRuntime, loadContainerRuntimeConfig } from "./container-runtime.ts";
import { LambdaRuntime, loadLambdaRuntimeConfig } from "./lambda-runtime.ts";
import { LIMITS } from "./limits.ts";
import { AppPurger, appPurgeEnabled, appPurgeEnv } from "./app-purge.ts";
import { AuditRetention, auditRetentionDaysFromEnv } from "./audit-retention.ts";
import { startSweep } from "./sweep.ts";
import { ReleasePruner, s3ReleaseArtifacts, startReleaseSweep } from "./release-pruning.ts";
import { S3Client } from "@aws-sdk/client-s3";
import type { AwsApi } from "@easier/aws-reconciler";
import { CostTagger } from "./cost-tagger.ts";
import { createCronSchedulerAws } from "./cron-aws.ts";
import { cronSecretFromEnv } from "./cron-runner.ts";
import { CronScheduler, loadCronSchedulerConfig } from "./cron-scheduler.ts";
import { appOrigin, cronRunnerDeps } from "./http/context.ts";
import { parseSharePromo } from "./share-promo.ts";
import { WeeklyFunnelEmail } from "./funnel-email.ts";
import { Billing, BillingLoop } from "./billing.ts";
import { parsePolarConfig } from "./billing-config.ts";
import { createPolarApi } from "./polar.ts";
import { createAppPurgeAws, createBucketPurgeAws, createContainerAws, createCostTagAws, createRuntimeAws } from "./runtime-aws.ts";
import { parseGithubAppConfig } from "./github-app.ts";
import { E2E_EMAIL, E2E_VIEWER_EMAIL, syncE2eAccountsFromEnv } from "./e2e-account.ts";
import { EVAL_EMAIL, syncEvalAccountFromEnv } from "./eval-account.ts";
import { parseGoogleOAuthConfig } from "./google-oidc.ts";
import { createControlPlaneHandler } from "./server.ts";
import { parseSmokeCredential, SMOKE_EMAIL, syncSmokeAccount } from "./smoke-account.ts";
import { IapSseHub } from "./sse.ts";
import { isValidAppDomain } from "./store/apps.ts";
import { ControlPlaneStore } from "./store/index.ts";
import { databaseUrlFromEnv } from "./db/database-url.ts";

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
  let google: ReturnType<typeof parseGoogleOAuthConfig>;
  try {
    google = parseGoogleOAuthConfig(process.env["EASIER_GOOGLE_OAUTH"]);
  } catch (err) {
    console.error(`refusing to start: EASIER_GOOGLE_OAUTH: ${(err as Error).message}`);
    process.exit(1);
  }
  console.log(google ? "Google sign-in is on" : "Google sign-in is off (EASIER_GOOGLE_OAUTH unset)");
  let githubApp: ReturnType<typeof parseGithubAppConfig>;
  try {
    githubApp = parseGithubAppConfig(process.env["EASIER_GITHUB_APP"]);
  } catch (err) {
    console.error(`refusing to start: EASIER_GITHUB_APP: ${(err as Error).message}`);
    process.exit(1);
  }
  console.log(
    githubApp
      ? `GitHub deploys are on (GitHub App ${githubApp.slug})`
      : "GitHub deploys are off (EASIER_GITHUB_APP unset)",
  );
  if (process.env["EASIER_GITHUB_WEBHOOK_SECRET"]) {
    console.warn("EASIER_GITHUB_WEBHOOK_SECRET is no longer used: GitHub deploys come from the GitHub App (EASIER_GITHUB_APP)");
  }
  let polar: ReturnType<typeof parsePolarConfig>;
  try {
    polar = parsePolarConfig(process.env["EASIER_POLAR"]);
  } catch (err) {
    console.error(`refusing to start: EASIER_POLAR: ${(err as Error).message}`);
    process.exit(1);
  }
  console.log(
    polar
      ? `billing is on (Polar ${polar.server}${polar.products.year ? ", monthly and yearly" : ", monthly"}` +
          `${polar.products.legacy ? `, ${polar.products.legacy.length} legacy product(s) still Pro` : ""})`
      : "billing is off (EASIER_POLAR unset)",
  );
  let lambdaConfig: ReturnType<typeof loadLambdaRuntimeConfig>;
  let containerConfig: ReturnType<typeof loadContainerRuntimeConfig>;
  let cronConfig: ReturnType<typeof loadCronSchedulerConfig>;
  let appPurge: boolean;
  let auditRetentionDays: number;
  try {
    appPurge = appPurgeEnabled(process.env);
    auditRetentionDays = auditRetentionDaysFromEnv(process.env);
    lambdaConfig = loadLambdaRuntimeConfig(process.env);
    containerConfig = loadContainerRuntimeConfig(process.env, lambdaConfig);
    cronConfig = loadCronSchedulerConfig(process.env, cronSecretFromEnv());
  } catch (err) {
    console.error(`refusing to start: ${(err as Error).message}`);
    process.exit(1);
  }
  if (!isValidAppDomain(appDomain)) {
    console.error(`refusing to start: EASIER_APP_DOMAIN ${JSON.stringify(appDomain)} is not a valid app domain`);
    process.exit(1);
  }

  const store = await ControlPlaneStore.open({
    dbPath: join(devDir, "control-plane.db"),
    databaseUrl: databaseUrlFromEnv(),
    storageDir: join(devDir, "storage"),
    appDomain,
    defaultEnvId: process.env["EASIER_DEFAULT_ENV_ID"] ?? "local",
    s3Bucket,
  });
  // EASIER_APP_DOMAIN only seeds the environment's app domain; scripts/ops/app-domain.ts moves it.
  const storedAppDomain = await store.apps.appDomainFor(store.defaultEnvId);
  if (storedAppDomain !== appDomain) {
    console.warn(
      `[app-domain] apps are on ${storedAppDomain} (stored); EASIER_APP_DOMAIN=${appDomain} is ignored ` +
        "(docs/operations/app-domain.md)",
    );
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
  // Optional: a malformed credential disables the eval account with a warning instead of stopping the control plane.
  const evalAccount = await syncEvalAccountFromEnv(store, process.env["EASIER_EVAL_CREDENTIAL"] || undefined);
  if (evalAccount.active) console.log(`agent eval service account ready (${EVAL_EMAIL})`);
  const e2eAccounts = await syncE2eAccountsFromEnv(store, process.env["EASIER_E2E_CREDENTIAL"] || undefined);
  if (e2eAccounts.active) console.log(`e2e journey service accounts ready (${E2E_EMAIL}, ${E2E_VIEWER_EMAIL})`);
  const lambdaRuntime = lambdaConfig
    ? new LambdaRuntime(store, sse, createRuntimeAws(lambdaConfig), lambdaConfig)
    : undefined;
  lambdaRuntime?.start();
  const containerRuntime =
    containerConfig && lambdaRuntime
      ? new ContainerRuntime(store, sse, createContainerAws(containerConfig, { tagDiscoveryServicesWithEnv: appPurge }), containerConfig, {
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
  // Scheduled crons (docs/operations/crons.md): EventBridge Scheduler schedules kept in step with apps' crons, and the
  // runs they send, taken off the queue by every task. Off: crons only run with "Run now".
  const cronScheduler = cronConfig
    ? new CronScheduler(
        store,
        createCronSchedulerAws(cronConfig),
        cronRunnerDeps(store, containerRuntime, (hostname) => appOrigin(hostname, iapPort)),
        { maxInFlight: cronConfig.maxInFlight },
      )
    : undefined;
  cronScheduler?.start();
  console.log(cronScheduler ? "scheduled crons are on" : "scheduled crons are off (EASIER_CRON_SCHEDULER unset)");
  // The weekly activation-funnel email to the operators, sent by one task (docs/operations/funnel.md).
  const funnelEmail = new WeeklyFunnelEmail(store.db);
  funnelEmail.start();
  // Billing with Polar (docs/operations/billing.md): the grace-period sweep each minute, the hourly reconcile by one task.
  const billing = polar ? new Billing(store, polar, createPolarApi(polar), { webOrigin }) : undefined;
  const billingLoop = billing ? new BillingLoop(billing) : undefined;
  billingLoop?.start();
  const handler = createControlPlaneHandler(
    store,
    sse,
    {
      iapPort,
      webOrigin,
      sharePromo: parseSharePromo(process.env["EASIER_SHARE_PROMO"]),
      ...(google ? { google } : {}),
      ...(githubApp ? { githubApp } : {}),
      ...(cronScheduler ? { cronScheduler } : {}),
      ...(billing ? { billing } : {}),
    },
    lambdaRuntime,
    containerRuntime,
  );

  // Expired tokens, magic links, auth codes and sign-ins at Google are deleted hourly (every task runs it; the deletes
  // are idempotent).
  const cleanupAuth = () =>
    Promise.all([
      store.sessions.cleanupExpired().catch((err) => console.error("[auth] cleanup of expired tokens failed:", err)),
      store.identities
        .cleanupExpired()
        .catch((err) => console.error("[auth] cleanup of expired sign-ins failed:", err)),
    ]);
  void cleanupAuth();
  const authCleanupTimer = setInterval(() => void cleanupAuth(), 60 * 60 * 1000);
  authCleanupTimer.unref();
  // PR previews made before their grants were fully synced with their parent's get it once (docs/operations/pr-previews.md).
  void store.prPreviews
    .reconcileGrants()
    .then((n) => n > 0 && console.log(`[pr-previews] synced ${n} preview(s)' grants with their parent's`))
    .catch((err) => console.error("[pr-previews] reconciling previews' grants failed (retried at the next start):", err));
  // Release pruning's hourly pass: retries removals that failed, and deleted apps' files (docs/operations/quotas.md).
  const stopReleaseSweep = startReleaseSweep(
    new ReleasePruner(
      store,
      s3Bucket ? s3ReleaseArtifacts(new S3Client({ region: process.env["AWS_REGION"] ?? "eu-west-1" }), s3Bucket) : null,
    ),
  );

  // Data retention (docs/operations/data-retention.md): audit events older than a year are deleted, and the runtime data
  // of apps deleted more than 30 days ago is purged (off until the data plane's AppDataPurge permissions are in).
  const auditRetention = new AuditRetention(store.db, { retentionDays: auditRetentionDays });
  const stopAuditRetention = startSweep("audit-retention", () => auditRetention.prune(), 60 * 60_000);
  console.log(
    auditRetentionDays > 0
      ? `audit events are kept ${auditRetentionDays} days`
      : "audit retention is off (EASIER_AUDIT_RETENTION_DAYS=0)",
  );
  // The bucket is the environment's whether or not the AWS runtime is configured: its prefixes are always purged. Without
  // the runtime, only those (with the control plane's own credentials), and apps that have resources in AWS are refused.
  const appPurger = appPurge
    ? new AppPurger(store, {
        aws: lambdaConfig
          ? createAppPurgeAws(lambdaConfig)
          : s3Bucket
            ? createBucketPurgeAws(new S3Client({ region: process.env["AWS_REGION"] ?? "eu-west-1" }) as unknown as AwsApi)
            : null,
        env: appPurgeEnv({
          envId: store.defaultEnvId,
          dataBucket: s3Bucket ?? "",
          lambda: lambdaConfig ?? null,
          container: containerConfig ?? null,
          wipeImage: process.env["EASIER_APP_PURGE_WIPE_IMAGE"] || undefined,
        }),
      })
    : undefined;
  const stopAppPurge = appPurger ? startSweep("app-purge", () => appPurger.purgeAll(), 60 * 60_000) : undefined;
  console.log(
    appPurger
      ? "deleted apps' data is purged after 30 days"
      : "purging deleted apps' data is off (EASIER_APP_PURGE unset)",
  );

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
    stopReleaseSweep();
    stopAuditRetention();
    stopAppPurge?.();
    try {
      // Every step is time-bounded so the task exits well within ECS's stop timeout (30s by default).
      // 1. Close IAP streams first so they reconnect right away, to a task that is not draining.
      await sse.stop(2_000);
      // Stop starting build/function work; leases of work cut short expire and another task resumes it.
      await Promise.all([
        lambdaRuntime?.stop(3_000),
        containerRuntime?.stop(3_000),
        costTagger?.stop(3_000),
        cronScheduler?.stop(3_000),
        funnelEmail.stop(3_000),
        billingLoop?.stop(3_000),
      ]);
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
