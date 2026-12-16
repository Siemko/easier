import { mkdirSync } from "node:fs";
import { S3Client } from "@aws-sdk/client-s3";
import { PostgresAdapter, retryWhileSqliteBusy, SqliteAdapter, type DbAdapter } from "../db/adapter.ts";
import { migrate } from "../db/migrate.ts";
import { publishAppChangeInTx } from "../app-events.ts";
import { appendOutboxEvent } from "../sse.ts";
import { AbuseStore } from "./abuse.ts";
import { Activation } from "./activation.ts";
import { AppConfig } from "./app-config.ts";
import { Apps } from "./apps.ts";
import { Approvals } from "./approvals.ts";
import { AuditLog } from "./audit.ts";
import { BillingStore } from "./billing.ts";
import { Builds } from "./builds.ts";
import { Connectors } from "./connectors.ts";
import { CronStore } from "./crons.ts";
import { ContainerServices } from "./container-services.ts";
import { DataPlane } from "./dataplane.ts";
import { DataPlaneTokens } from "./dataplane-tokens.ts";
import { FsControlDocuments, S3ControlDocuments, type ControlDocuments, type S3Sender } from "./documents.ts";
import { Environments } from "./environments.ts";
import { IapActivity } from "./iap-activity.ts";
import { IntegrationRequests } from "./integrations.ts";
import { LambdaFunctions } from "./lambda-functions.ts";
import { PrPreviews } from "./pr-previews.ts";
import { Quotas } from "./quotas.ts";
import { Releases } from "./releases.ts";
import { GithubStore } from "./github.ts";
import { Identities } from "./identities.ts";
import { Sessions } from "./sessions.ts";
import { Users } from "./users.ts";

export { DomainError } from "../errors.ts";
export type { AppWithRole, PreviewOf } from "./apps.ts";
export type { BuildRecord, BuildStatus, BuildSummary } from "./builds.ts";
export type {
  CronRunOutcome,
  CronRunRecord,
  CronRunStatus,
  CronRunTrigger,
  CronScheduleRecord,
  CronScheduleState,
} from "./crons.ts";
export type {
  CapacityLimits,
  CapacityReservation,
  ContainerOpKind,
  ContainerPhase,
  ContainerServicePatch,
  ContainerServiceRecord,
  ContainerSleepFields,
  ContainerState,
  ContainerTaskDefRecord,
  QueuedOpKind,
} from "./container-services.ts";
export {
  REQUEST_CLASSES,
  lockActivity,
  prepareActivityLock,
  type ActivityLine,
  type ActivityReport,
  type IapActivityRecord,
  type IapMemberRecord,
  type ReportOutcome,
  type RequestClass,
} from "./iap-activity.ts";
export { ControlDocs, type ControlDocument, type ControlDocuments } from "./documents.ts";
export type { LambdaFunctionRecord } from "./lambda-functions.ts";
export {
  DYNAMIC_ENTRYPOINTS,
  isDynamicRelease,
  releaseDbEngine,
  releaseNeedsWebSockets,
  staticReleaseWarning,
} from "./releases.ts";
export {
  makeId,
  slugify,
  type AbuseReportReason,
  type AbuseReportRecord,
  type AbuseReportSource,
  type AbuseReportStatus,
  type AppRecord,
  type ApprovalRecord,
  type AuditEventRecord,
  type ConnectorRecord,
  type EnvironmentRecord,
  type IntegrationRequestRecord,
  type ReleaseRecord,
  type UserRecord,
} from "./records.ts";
export type {
  AbuseReportWithApp,
  AccountTrustDetails,
  PendingReviewRecord,
  SuspendAccountResult,
  SuspendedAccountRecord,
} from "./abuse.ts";

export interface ControlPlaneStoreOptions {
  readonly dbPath: string;
  readonly databaseUrl?: string;
  readonly storageDir: string;
  /**
   * The configured app domain (`EASIER_APP_DOMAIN`): stored as the default environment's when it has none and no apps
   * to take it from; never changes a stored one (scripts/ops/app-domain.ts does). Unset (ops scripts): nothing is
   * stored, and "localhost" stands in until something is.
   */
  readonly appDomain?: string;
  readonly defaultEnvId?: string;
  /** When set, control documents (app secrets/config, connector secrets) live in this bucket instead of `storageDir`. */
  readonly s3Bucket?: string;
  /** Overrides the S3 client used for `s3Bucket` (tests). */
  readonly s3Client?: S3Sender;
}

/** Composition root: owns the database connection and wires the domain modules together. */
export class ControlPlaneStore {
  readonly users: Users;
  readonly sessions: Sessions;
  readonly identities: Identities;
  readonly audit: AuditLog;
  readonly apps: Apps;
  readonly appConfig: AppConfig;
  readonly releases: Releases;
  readonly builds: Builds;
  readonly lambdaFunctions: LambdaFunctions;
  readonly containerServices: ContainerServices;
  readonly approvals: Approvals;
  readonly connectors: Connectors;
  readonly crons: CronStore;
  readonly environments: Environments;
  readonly integrations: IntegrationRequests;
  readonly dataplane: DataPlane;
  readonly dataplaneTokens: DataPlaneTokens;
  readonly iapActivity: IapActivity;
  readonly prPreviews: PrPreviews;
  readonly github: GithubStore;
  readonly quotas: Quotas;
  readonly billing: BillingStore;
  readonly abuse: AbuseStore;
  readonly activation: Activation;
  readonly documents: ControlDocuments;

  /** Opens the database (Postgres when `databaseUrl` is a postgres URL, SQLite otherwise) and runs migrations. */
  static async open(options: ControlPlaneStoreOptions): Promise<ControlPlaneStore> {
    mkdirSync(options.storageDir, { recursive: true });
    const db =
      options.databaseUrl && /^postgres(ql)?:\/\//.test(options.databaseUrl)
        ? new PostgresAdapter(options.databaseUrl)
        : new SqliteAdapter(options.dbPath);
    const defaultEnvId = options.defaultEnvId ?? "local";
    // Every migration is idempotent: a SQLite database another process keeps busy is retried (bounded).
    await retryWhileSqliteBusy(db, () => migrate(db, { defaultEnvId }));
    const documents = options.s3Bucket
      ? new S3ControlDocuments(
          options.s3Client ??
            new S3Client({
              region: process.env["AWS_REGION"] ?? "eu-west-1",
              // The SDK has no default timeout; a hung call would block that document's update queue forever.
              requestHandler: { connectionTimeout: 3_000, requestTimeout: 10_000 },
            }),
          options.s3Bucket,
        )
      : new FsControlDocuments(options.storageDir);
    const store = new ControlPlaneStore(db, options.storageDir, options.appDomain ?? "localhost", defaultEnvId, documents);
    await retryWhileSqliteBusy(db, () => store.apps.seedAppDomain(defaultEnvId, options.appDomain));
    return store;
  }

  private constructor(
    readonly db: DbAdapter,
    readonly storageDir: string,
    fallbackAppDomain: string,
    readonly defaultEnvId: string,
    documents: ControlDocuments,
  ) {
    this.documents = documents;
    this.users = new Users(db);
    this.sessions = new Sessions(db, this.users);
    this.identities = new Identities(db, this.users);
    this.audit = new AuditLog(db, storageDir);
    this.quotas = new Quotas(db, this.audit);
    this.billing = new BillingStore(db, this.audit, this.quotas);
    this.abuse = new AbuseStore(db, this.audit, this.quotas);
    this.apps = new Apps(db, this.audit, { fallbackAppDomain, defaultEnvId }, this.quotas, this.abuse);
    this.lambdaFunctions = new LambdaFunctions(db);
    this.containerServices = new ContainerServices(db, this.quotas);
    this.appConfig = new AppConfig(db, this.apps, this.audit, documents, this.lambdaFunctions, this.containerServices);
    this.releases = new Releases(db, this.apps, this.appConfig, this.audit, storageDir, this.quotas);
    this.builds = new Builds(db);
    this.approvals = new Approvals(db, this.apps, this.audit);
    this.connectors = new Connectors(db, { documents, defaultEnvId });
    this.crons = new CronStore(db);
    this.environments = new Environments(db);
    this.integrations = new IntegrationRequests(db);
    this.dataplane = new DataPlane(db, this.apps, this.connectors);
    // Sharing changes (an app's own, and its previews following it): their ACL events commit with the change (sse.ts
    // outbox).
    this.apps.publishAclInTx = async (tx, appId) => {
      const app = await this.apps.getById(appId, tx);
      if (app) await appendOutboxEvent(tx, { type: "acl.upsert", acl: await this.dataplane.aclRecord(app, tx) }, app.env_id);
    };
    this.apps.publishAppInTx = (tx, appId, { acl }) =>
      publishAppChangeInTx(this, { publishInTx: appendOutboxEvent }, tx, appId, { acl, secrets: false });
    this.dataplaneTokens = new DataPlaneTokens(db, this.audit);
    this.iapActivity = new IapActivity(db);
    this.prPreviews = new PrPreviews(db, this.apps, this.quotas);
    this.github = new GithubStore(db, this.audit);
    this.activation = new Activation(db, this.audit, this.users);
  }
}
