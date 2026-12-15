import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEST_POLAR } from "../billing.cases.ts";
import { ControlPlaneStore } from "../store/index.ts";
import { FakePolar } from "../testing/fake-polar.ts";
import { billingOps, parseBillingArgs } from "./billing.ts";

let dir: string;
let store: ControlPlaneStore;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-ops-billing-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("--reconcile applies Polar's subscriptions; --account shows what's recorded", async () => {
  expect(parseBillingArgs([])).toStartWith("Usage:");
  expect(parseBillingArgs(["--reconcile"])).toEqual({ action: "reconcile" });
  const user = await store.users.upsert("ops-billing@acme.com");
  const polar = new FakePolar(TEST_POLAR.webhookSecret, Date.now);
  const { sub } = polar.subscribe(user.id, user.email, TEST_POLAR.products.month);
  expect(await billingOps(store, { action: "reconcile" }, null)).toEqual({
    ok: false,
    message: "EASIER_POLAR is not set: billing is off",
  });
  const r = await billingOps(store, { action: "reconcile" }, { config: TEST_POLAR, api: polar });
  expect(r.message).toStartWith("1 subscription(s) updated, 1 plan change(s)");
  const shown = await billingOps(store, parseBillingArgs(["--account", user.email]) as { action: "show"; account: string }, null);
  expect(shown.message).toContain(`${user.email} (${user.id}): plan pro`);
  expect(shown.message).toContain(`${sub.id} active product ${TEST_POLAR.products.month}`);
});
