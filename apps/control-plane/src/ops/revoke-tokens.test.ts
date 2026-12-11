import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore } from "../store/index.ts";
import { parseRevokeTokensArgs, revokeTokens, type RevokeTokensArgs } from "./revoke-tokens.ts";

let dir: string;
let store: ControlPlaneStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-revoke-ops-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const OPS = ["--operator", "oncall@easier.sh", "--reason", "laptop stolen"];

describe("scripts/ops/revoke-tokens.ts", () => {
  test("is guarded: one target, --confirm-all for everyone, an operator and a reason", () => {
    expect(parseRevokeTokensArgs(["--user", "a@b.c"])).toContain("--operator");
    expect(parseRevokeTokensArgs(["--user", "a@b.c", "--operator", "x@y.z"])).toContain("--reason");
    expect(parseRevokeTokensArgs([...OPS])).toContain("exactly one of");
    expect(parseRevokeTokensArgs(["--user", "a@b.c", "--all", ...OPS])).toContain("exactly one of");
    expect(parseRevokeTokensArgs(["--all", ...OPS])).toContain("--confirm-all");
    expect(parseRevokeTokensArgs(["--all", "--confirm-all", "--agent-tokens", ...OPS])).toEqual({
      target: "all",
      agentTokens: true,
      operator: "oncall@easier.sh",
      reason: "laptop stolen",
      dryRun: false,
    });
  });

  test("signs a user out everywhere through the same path as the API, audited, and tells the IAPs", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const bob = await store.users.upsert("bob@acme.com");
    await store.apps.createOrGet(alice, "incident");
    const cli = await store.sessions.createToken(alice.id, "cli");
    const agent = await store.sessions.createToken(alice.id, "agent");
    const bobs = await store.sessions.createToken(bob.id, "session");
    const code = await store.sessions.createAuthCode((await store.apps.getBySlug("incident"))!.id, alice.id, 1);

    const args = parseRevokeTokensArgs(["--user", "alice@acme.com", "--dry-run", ...OPS]) as RevokeTokensArgs;
    expect((await revokeTokens(store, args)).message).toContain("would revoke 1 token(s)");
    expect(await store.sessions.resolveToken(cli.token)).not.toBeNull();

    const res = await revokeTokens(store, { ...args, dryRun: false });
    expect(res).toMatchObject({ ok: true });
    expect(res.message).toContain("alice@acme.com: revoked 1 token(s); session_ver 2");
    expect(await store.sessions.resolveToken(cli.token)).toBeNull();
    expect(await store.sessions.resolveToken(agent.token)).not.toBeNull();
    expect(await store.sessions.resolveToken(bobs.token)).not.toBeNull();
    expect(await store.sessions.consumeAuthCode(code, (await store.apps.getBySlug("incident"))!.id)).toBeNull();

    const events = await store.db.all<{ event_json: string }>("SELECT event_json FROM iap_events");
    expect(events.map((e) => JSON.parse(e.event_json))).toContainEqual({
      type: "user.revoked",
      user_id: alice.id,
      min_session_ver: 2,
    });
    const audit = await store.db.all<Record<string, string>>(
      "SELECT actor_email, actor_type, event_type, metadata_json FROM audit_events WHERE event_type = ?",
      "user.signed_out_everywhere",
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_email: "oncall@easier.sh", actor_type: "operator" });
    expect(JSON.parse(audit[0]!["metadata_json"]!)).toMatchObject({ reason: "laptop stolen", user_id: alice.id });

    expect(await revokeTokens(store, { ...args, dryRun: false, target: { user: "nobody@acme.com" } })).toEqual({
      ok: false,
      message: "No user nobody@acme.com",
    });
  });

  test("--all --agent-tokens revokes everyone's tokens but never a service account's credential", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const agent = await store.sessions.createToken(alice.id, "agent");
    const smoke = `eas_${"ab".repeat(24)}`;
    await store.sessions.ensureServiceToken("smoke@smoke.invalid", smoke, "agent", 1);
    const res = await revokeTokens(store, {
      target: "all",
      agentTokens: true,
      operator: "oncall@easier.sh",
      reason: "key compromise",
      dryRun: false,
    });
    expect(res.ok).toBe(true);
    expect(await store.sessions.resolveToken(agent.token)).toBeNull();
    expect(await store.sessions.resolveToken(smoke)).not.toBeNull();
  });
});
