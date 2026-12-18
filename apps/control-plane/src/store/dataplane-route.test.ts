import { describe, expect, test } from "bun:test";
import type { EasierManifest } from "@easier/schema";
import type { DbAdapter } from "../db/adapter.ts";
import type { Apps } from "./apps.ts";
import type { Connectors } from "./connectors.ts";
import { DataPlane } from "./dataplane.ts";
import type { AppRecord } from "./records.ts";

/** A DataPlane whose apps carry `manifest`: routeRecord only reads the app row and its manifest. */
function routeFor(manifest: Partial<EasierManifest>) {
  const apps = { manifest: () => manifest } as unknown as Apps;
  const app = {
    id: "app_1",
    slug: "one",
    hostname: "one.example.com",
    runtime_tier: "serverless",
    active_release_id: "rel_1",
    db_engine: "none",
    spa_fallback: false,
    state: "active",
    owner_email: "a@example.com",
    route_version: 1,
    host_claim: 0,
    lambda_arn: "",
  } as unknown as AppRecord;
  return new DataPlane({} as DbAdapter, apps, {} as Connectors).routeRecord(app);
}

describe("the IAP route record carries the manifest's [security] choice", () => {
  test("allow_cross_site_requests = true is sent; anything else sends nothing", () => {
    expect(routeFor({ security: { allow_cross_site_requests: true } }).allow_cross_site_requests).toBe(true);
    expect("allow_cross_site_requests" in routeFor({ security: { allow_cross_site_requests: false } })).toBe(false);
    expect("allow_cross_site_requests" in routeFor({ security: {} })).toBe(false);
    expect("allow_cross_site_requests" in routeFor({})).toBe(false);
  });
});
