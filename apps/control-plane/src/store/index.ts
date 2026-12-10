import { mkdirSync } from "node:fs";
import { PostgresAdapter, SqliteAdapter, type DbAdapter } from "../db/adapter.ts";
import { migrate } from "../db/migrate.ts";
import { AppConfig } from "./app-config.ts";
import { Apps } from "./apps.ts";
import { Approvals } from "./approvals.ts";
import { AuditLog } from "./audit.ts";
import { Connectors } from "./connectors.ts";
import { DataPlane } from "./dataplane.ts";
import { Environments } from "./environments.ts";
import { IntegrationRequests } from "./integrations.ts";
import { Releases } from "./releases.ts";
import { Sessions } from "./sessions.ts";
import { Users } from "./users.ts";

export { DomainError } from "../errors.ts";
export type { AppWithRole } from "./apps.ts";
export { DYNAMIC_ENTRYPOINTS, isDynamicRelease } from "./releases.ts";
export {
  makeId,
  slugify,
  type AppRecord,
  type ApprovalRecord,
  type AuditEventRecord,
  type ConnectorRecord,
  type EnvironmentRecord,
  type IntegrationRequestRecord,
  type ReleaseRecord,
  type UserRecord,
} from "./records.ts";

export interface ControlPlaneStoreOptions {
  readonly dbPath: string;
  readonly databaseUrl?: string;
  readonly storageDir: string;
  readonly appDomain?: string;
  readonly defaultEnvId?: string;
}

/** Composition root: owns the database connection and wires the domain modules together. */
export class ControlPlaneStore {
  readonly users: Users;
  readonly sessions: Sessions;
  readonly audit: AuditLog;
  readonly apps: Apps;
  readonly appConfig: AppConfig;
  readonly releases: Releases;
  readonly approvals: Approvals;
  readonly connectors: Connectors;
  readonly environments: Environments;
  readonly integrations: IntegrationRequests;
  readonly dataplane: DataPlane;

  /** Opens the database (Postgres when `databaseUrl` is a postgres URL, SQLite otherwise) and runs migrations. */
  static async open(options: ControlPlaneStoreOptions): Promise<ControlPlaneStore> {
    mkdirSync(options.storageDir, { recursive: true });
    const db =
      options.databaseUrl && /^postgres(ql)?:\/\//.test(options.databaseUrl)
        ? new PostgresAdapter(options.databaseUrl)
        : new SqliteAdapter(options.dbPath);
    const defaultEnvId = options.defaultEnvId ?? "local";
    await migrate(db, { defaultEnvId });
    return new ControlPlaneStore(db, options.storageDir, options.appDomain ?? "localhost", defaultEnvId);
  }

  private constructor(
    readonly db: DbAdapter,
    readonly storageDir: string,
    readonly appDomain: string,
    readonly defaultEnvId: string,
  ) {
    this.users = new Users(db);
    this.sessions = new Sessions(db, this.users);
    this.audit = new AuditLog(db, storageDir);
    this.apps = new Apps(db, this.audit, { appDomain, defaultEnvId });
    this.appConfig = new AppConfig(db, this.apps, this.audit, storageDir);
    this.releases = new Releases(db, this.apps, this.appConfig, this.audit, storageDir);
    this.approvals = new Approvals(db, this.apps, this.audit);
    this.connectors = new Connectors(db, { storageDir, defaultEnvId });
    this.environments = new Environments(db);
    this.integrations = new IntegrationRequests(db);
    this.dataplane = new DataPlane(db, this.apps, this.connectors);
  }
}
