import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore } from "../store/index.ts";
import { parseQuotaArgs, quota } from "./quota.ts";

let dir: string;
let store: ControlPlaneStore;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-ops-quota-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const change = ["--operator", "ops@easier.sh", "--reason", "workshop"];

describe("scripts/ops/quota.ts", () => {
  test("arguments: changes need a known limit or plan, an operator and a reason", () => {
    expect(parseQuotaArgs(["--plans"])).toEqual({ action: "plans" });
    expect(parseQuotaArgs(["--account", "a@b.c"])).toEqual({ action: "show", account: "a@b.c" });
    expect(parseQuotaArgs(["--account", "a@b.c", "--set", "active_apps=20", ...change])).toMatchObject({
      action: "change",
      set: { active_apps: 20 },
      operator: "ops@easier.sh",
      reason: "workshop",
    });
    expect(parseQuotaArgs(["--account", "a@b.c", "--set", "apps=20", ...change])).toContain("unknown limit 'apps'");
    expect(parseQuotaArgs(["--account", "a@b.c", "--set", "active_apps=-1", ...change])).toContain("--set expects");
    expect(parseQuotaArgs(["--account", "a@b.c", "--plan", "gold", ...change])).toContain("unknown plan 'gold'");
    expect(parseQuotaArgs(["--account", "a@b.c", "--set", "active_apps=20", "--reason", "x"])).toContain("--operator");
    expect(parseQuotaArgs(["--account", "a@b.c", "--set", "active_apps=20", "--operator", "o@p.q"])).toContain("--reason");
    expect(parseQuotaArgs([])).toContain("Usage:");
  });

  test("shows usage, grants and clears exceptions and changes plans, each audited", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    await store.apps.createOrGet(alice, "alices-app");
    const show = await quota(store, { action: "show", account: "alice@acme.com" });
    expect(show.ok).toBe(true);
    expect(show.message).toContain("plan free");
    expect(show.message).toMatch(/active_apps\s+1 \/ 10/);

    const granted = await quota(store, parseQuotaArgs(["--account", "alice@acme.com", "--set", "active_apps=25", "--set", "public_apps=5", ...change]) as never);
    expect(granted.message).toMatch(/active_apps\s+1 \/ 25\s+\(override\)/);
    const cleared = await quota(store, parseQuotaArgs(["--account", "alice@acme.com", "--clear", "active_apps", ...change]) as never);
    expect(cleared.message).toMatch(/active_apps\s+1 \/ 10 /);
    expect((await store.quotas.account(alice.id)).overrides).toEqual({ public_apps: 5 });
    await quota(store, parseQuotaArgs(["--account", "alice@acme.com", "--plan", "internal", "--clear-all", ...change]) as never);
    const after = await store.quotas.account(alice.id);
    expect([after.plan, after.overrides]).toEqual(["internal", {}]);

    const audit = await store.audit.listAppLogs(`account:${alice.id}`);
    expect(audit).toHaveLength(4);
    expect(audit.every((e) => e.actor_email === "ops@easier.sh" && e.message.endsWith(": workshop"))).toBe(true);
    expect((await quota(store, { action: "show", account: "nobody@acme.com" })).ok).toBe(false);
    expect((await quota(store, { action: "plans" })).message).toMatch(/active_apps\s+10\s+100/);
  });
});
