import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditRetentionDaysFromEnv } from "./audit-retention.ts";
import { appPurgeEnabled, appPurgeEnv } from "./app-purge.ts";
import { dataRetentionCases } from "./data-retention.cases.ts";
import type { LambdaRuntimeConfig } from "./lambda-runtime.ts";
import { ControlPlaneStore } from "./store/index.ts";
import { startSweep } from "./sweep.ts";

describe("data retention on SQLite", () => {
  let dir: string;
  let store: ControlPlaneStore;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "easier-retention-"));
    store = await ControlPlaneStore.open({ dbPath: join(dir, "cp.db"), storageDir: join(dir, "storage") });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  dataRetentionCases("sqlite", () => store);

  test("upgrading: the new columns and tables are added to a database from before, once", async () => {
    const old = await ControlPlaneStore.open({ dbPath: join(dir, "old.db"), storageDir: join(dir, "old-storage") });
    await old.db.exec("DROP TABLE app_purges; ALTER TABLE apps DROP COLUMN purge_started_at; ALTER TABLE apps DROP COLUMN purged_at;");
    const upgraded = await ControlPlaneStore.open({ dbPath: join(dir, "old.db"), storageDir: join(dir, "old-storage") });
    expect(await upgraded.db.get("SELECT purge_started_at, purged_at FROM apps LIMIT 1")).not.toBeUndefined();
    expect(await upgraded.db.all("SELECT * FROM app_purges")).toEqual([]);
  });
});

describe("data retention settings", () => {
  test("the audit retention is a year unless EASIER_AUDIT_RETENTION_DAYS says otherwise", () => {
    expect(auditRetentionDaysFromEnv({})).toBe(365);
    expect(auditRetentionDaysFromEnv({ EASIER_AUDIT_RETENTION_DAYS: "90" })).toBe(90);
    expect(auditRetentionDaysFromEnv({ EASIER_AUDIT_RETENTION_DAYS: "0" })).toBe(0);
    expect(auditRetentionDaysFromEnv({ EASIER_AUDIT_RETENTION_DAYS: "off" })).toBe(0);
    expect(() => auditRetentionDaysFromEnv({ EASIER_AUDIT_RETENTION_DAYS: "-1" })).toThrow("whole number of days");
    expect(() => auditRetentionDaysFromEnv({ EASIER_AUDIT_RETENTION_DAYS: "a year" })).toThrow("whole number of days");
  });

  test("the purge is off unless EASIER_APP_PURGE=enabled", () => {
    expect(appPurgeEnabled({})).toBe(false);
    expect(appPurgeEnabled({ EASIER_APP_PURGE: "" })).toBe(false);
    expect(appPurgeEnabled({ EASIER_APP_PURGE: "disabled" })).toBe(false);
    expect(appPurgeEnabled({ EASIER_APP_PURGE: "enabled" })).toBe(true);
    expect(() => appPurgeEnabled({ EASIER_APP_PURGE: "yes" })).toThrow("must be 'enabled' or 'disabled'");
  });

  test("the environment the purge works in is derived from the runtimes' configuration", () => {
    const lambda = {
      envId: "prod",
      ecrRepositoryUri: "123456789012.dkr.ecr.eu-west-1.amazonaws.com/easier-prod/apps",
      dataBucket: "easier-prod-123456789012-data",
    } as LambdaRuntimeConfig;
    expect(appPurgeEnv({ envId: "prod", dataBucket: "easier-prod-123456789012-data", lambda, container: null })).toEqual({
      envId: "prod",
      runtime: true,
      dataBucket: "easier-prod-123456789012-data",
      ecrRepository: "easier-prod/apps",
      container: null,
    });
  });

  test("the bucket is the environment's with or without the AWS runtime; the runtime's resources only with it", () => {
    expect(appPurgeEnv({ envId: "prod", dataBucket: "b", lambda: null, container: null })).toEqual({
      envId: "prod",
      runtime: false,
      dataBucket: "b",
      ecrRepository: "",
      container: null,
    });
  });
});

describe("the background sweep", () => {
  test("runs every interval until stopped, and survives a failing pass", async () => {
    let passes = 0;
    const logged: string[] = [];
    const stop = startSweep(
      "retention",
      async () => {
        if (++passes === 1) throw new Error("db is busy");
      },
      10,
      (line) => logged.push(line),
    );
    await Bun.sleep(80);
    stop();
    const after = passes;
    await Bun.sleep(40);
    expect(after).toBeGreaterThanOrEqual(3);
    expect(passes).toBe(after);
    expect(logged[0]).toContain("[retention] the pass failed: Error: db is busy");
  });
});
