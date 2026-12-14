import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore } from "../store/index.ts";
import { parseAbuseArgs, runAbuseOp } from "./abuse.ts";

let dir: string;
let store: ControlPlaneStore;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-ops-abuse-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("parseAbuseArgs", () => {
  test("validates required flags and commands", () => {
    expect(typeof parseAbuseArgs([])).toBe("string");
    expect(parseAbuseArgs(["reports"])).toEqual({ action: "reports", status: "open" });
    expect(parseAbuseArgs(["reports", "--status", "all"])).toEqual({ action: "reports", status: "all" });
    expect(typeof parseAbuseArgs(["reports", "--status", "bogus"])).toBe("string");
    expect(parseAbuseArgs(["reviews"])).toEqual({ action: "reviews" });
    expect(parseAbuseArgs(["account", "alice@gmail.com"])).toEqual({ action: "account", key: "alice@gmail.com" });
    expect(typeof parseAbuseArgs(["suspend", "alice@gmail.com", "--operator", "ops@easier.sh"])).toBe("string");
    expect(
      parseAbuseArgs(["suspend", "alice@gmail.com", "--operator", "ops@easier.sh", "--reason", "phishing"]),
    ).toEqual({
      action: "suspend",
      key: "alice@gmail.com",
      operator: "ops@easier.sh",
      reason: "phishing",
    });
    expect(
      parseAbuseArgs(["resolve", "abr_123", "--dismiss", "--operator", "ops@easier.sh", "--note", "dup"]),
    ).toEqual({
      action: "resolve",
      reportId: "abr_123",
      status: "dismissed",
      operator: "ops@easier.sh",
      note: "dup",
    });
  });
});

describe("runAbuseOp", () => {
  test("exercises reviews, approve, revoke, quarantine, resume, clear-flag, suspend, unsuspend and reports", async () => {
    const user = await store.users.upsert("ops-user@gmail.com");
    const { app } = await store.apps.createOrGet(user, "ops-demo");
    await store.abuse.requestPublicSharingReview(user, "demo app");
    await store.abuse.flagAppContent(app, "suspicious login form", user.email);
    const report = await store.abuse.createReport({
      app,
      source: "user",
      reason: "phishing",
      details: "looks sketchy",
    });

    const revList = await runAbuseOp(store, { action: "reviews" });
    expect(revList.ok).toBe(true);
    expect(revList.message).toContain("ops-user@gmail.com");

    const repList = await runAbuseOp(store, { action: "reports", status: "open" });
    expect(repList.ok).toBe(true);
    expect(repList.message).toContain(report.id);

    const approved = await runAbuseOp(store, {
      action: "approve-public",
      key: user.email,
      operator: "ops@easier.sh",
      reason: "checked",
    });
    expect(approved.ok).toBe(true);
    expect((await store.abuse.publicSharingEligibility(user.id)).allowed).toBe(true);

    const cleared = await runAbuseOp(store, {
      action: "clear-flag",
      key: app.slug,
      operator: "ops@easier.sh",
      reason: "false positive",
    });
    expect(cleared.ok).toBe(true);
    expect((await store.apps.getById(app.id))?.content_flagged_at).toBe(0);

    const quar = await runAbuseOp(store, {
      action: "quarantine",
      key: app.slug,
      operator: "ops@easier.sh",
      reason: "incident",
    });
    expect(quar.ok).toBe(true);
    expect((await store.apps.getById(app.id))?.operator_quarantined).toBe(true);

    const res = await runAbuseOp(store, {
      action: "resume",
      key: app.slug,
      operator: "ops@easier.sh",
      reason: "all clear",
    });
    expect(res.ok).toBe(true);
    expect((await store.apps.getById(app.id))?.state).toBe("active");

    const sus = await runAbuseOp(store, {
      action: "suspend",
      key: user.email,
      operator: "ops@easier.sh",
      reason: "abuse",
    });
    expect(sus.ok).toBe(true);
    expect(await store.abuse.isSuspended(user.id)).toBe(true);

    const acct = await runAbuseOp(store, { action: "account", key: user.email });
    expect(acct.ok).toBe(true);
    expect(acct.message).toContain("suspended: YES");

    const unsus = await runAbuseOp(store, {
      action: "unsuspend",
      key: user.email,
      operator: "ops@easier.sh",
      reason: "reinstated",
    });
    expect(unsus.ok).toBe(true);
    expect(await store.abuse.isSuspended(user.id)).toBe(false);

    const resolved = await runAbuseOp(store, {
      action: "resolve",
      reportId: report.id,
      status: "resolved",
      operator: "ops@easier.sh",
      note: "done",
    });
    expect(resolved.ok).toBe(true);
    expect((await store.abuse.getReport(report.id))?.status).toBe("resolved");
  });
});
