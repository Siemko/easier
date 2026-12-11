import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneStore } from "../store/index.ts";
import { hashSecret } from "../store/tokens.ts";
import {
  dataPlaneToken,
  parseDataPlaneTokenArgs,
  RECENTLY_USED_MS,
  resolveEnvRole,
  type DataPlaneTokenArgs,
  type SecretWriter,
} from "./dataplane-token.ts";

let dir: string;
let store: ControlPlaneStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-dp-token-ops-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const OPS = ["--operator", "oncall@easier.sh", "--reason", "rotation"];
const OPERATOR = { operator: "oncall@easier.sh", reason: "rotation" };

function args(...argv: string[]): DataPlaneTokenArgs {
  const parsed = parseDataPlaneTokenArgs(argv);
  if (typeof parsed === "string") throw new Error(parsed);
  return parsed;
}

/** A fake Secrets Manager: the versions written to each secret. */
function fakeSecrets() {
  const written: Array<{ secretId: string; value: string }> = [];
  const write: SecretWriter = async (secretId, value) => {
    written.push({ secretId, value });
    return `v${written.length}`;
  };
  return { written, write };
}

describe("scripts/ops/dataplane-token.ts", () => {
  test("arguments: one action, an environment, an operator and a reason for changes", () => {
    expect(parseDataPlaneTokenArgs(["--list"])).toContain("--env");
    expect(parseDataPlaneTokenArgs(["--env", "a/b", "--list"])).toContain("--env");
    expect(parseDataPlaneTokenArgs(["--env", "hosted-dev"])).toContain("exactly one of");
    expect(parseDataPlaneTokenArgs(["--env", "hosted-dev", "--list", "--rotate", ...OPS])).toContain("exactly one of");
    expect(parseDataPlaneTokenArgs(["--env", "hosted-dev", "--rotate"])).toContain("--operator");
    expect(parseDataPlaneTokenArgs(["--env", "hosted-dev", "--rotate", "--operator", "a@b.c"])).toContain("--reason");
    expect(parseDataPlaneTokenArgs(["--env", "hosted-dev", "--revoke", "eas_12345678", ...OPS])).toContain("edp_");
    expect(args("--env", "hosted-dev", "--list")).toEqual({
      env: "hosted-dev",
      action: { kind: "list" },
      operator: "",
      reason: "",
    });
    expect(args("--env", "hosted-dev", "--rotate", ...OPS).action).toEqual({
      kind: "rotate",
      secretId: "easier/hosted-dev/dataplane-token",
      print: false,
    });
    expect(args("--env", "hosted-dev", "--finish", "--force", ...OPS).action).toEqual({ kind: "finish", force: true });
  });

  test("rotation: issue the next token into the secret, roll the IAPs, finish; never printed, audited", async () => {
    let now = 1_000_000;
    const secrets = fakeSecrets();
    const deps = { production: true, writeSecret: secrets.write, now: () => now };
    const rotate = args("--env", "hosted-dev", "--rotate", ...OPS);

    const first = await dataPlaneToken(store, rotate, deps);
    expect(first.ok).toBe(true);
    expect(first.token).toBeUndefined();
    expect(secrets.written).toHaveLength(1);
    const current = secrets.written[0]!;
    expect(current.secretId).toBe("easier/hosted-dev/dataplane-token");
    expect(current.value).toMatch(/^edp_[0-9a-f]{48}$/);
    expect(first.message).toContain(current.value.slice(0, 12));
    expect(first.message).not.toContain(current.value);
    expect(await store.dataplaneTokens.authenticate(current.value, now)).toEqual({
      envId: "hosted-dev",
      prefix: current.value.slice(0, 12),
    });

    now += 60 * 60_000;
    const second = await dataPlaneToken(store, rotate, deps);
    expect(second.ok).toBe(true);
    const next = secrets.written[1]!.value;
    // Both work during the rollout; a third token is refused until the rotation is finished.
    expect((await store.dataplaneTokens.authenticate(current.value, now))?.envId).toBe("hosted-dev");
    expect((await store.dataplaneTokens.authenticate(next, now))?.envId).toBe("hosted-dev");
    const third = await dataPlaneToken(store, rotate, deps);
    expect(third).toMatchObject({ ok: false });
    expect(third.message).toContain("--finish");
    expect(secrets.written).toHaveLength(2);

    const finish = args("--env", "hosted-dev", "--finish", ...OPS);
    // The old token was used just now (an IAP still runs with it).
    expect((await dataPlaneToken(store, finish, deps)).message).toContain("used in the last 3 minutes");
    now += RECENTLY_USED_MS;
    // The new token was used (above) and the old one has been idle for 3 minutes.
    const finished = await dataPlaneToken(store, finish, deps);
    expect(finished.ok).toBe(true);
    expect(finished.message).toContain(`Revoked ${current.value.slice(0, 12)}`);
    expect(await store.dataplaneTokens.authenticate(current.value, now)).toBeNull();
    expect((await store.dataplaneTokens.authenticate(next, now))?.envId).toBe("hosted-dev");

    const list = await dataPlaneToken(store, args("--env", "hosted-dev", "--list"), deps);
    expect(list.message).toContain(`${current.value.slice(0, 12)}  created`);
    expect(list.message).toContain("revoked");
    expect(list.message).not.toMatch(/edp_[0-9a-f]{48}/);

    const audits = await store.db.all<{
      event_type: string;
      app_id: string;
      actor_email: string;
      metadata_json: string;
    }>("SELECT event_type, app_id, actor_email, metadata_json FROM audit_events ORDER BY created_at");
    expect(audits.map((a) => a.event_type)).toEqual([
      "dataplane_token.issued",
      "dataplane_token.secret_written",
      "dataplane_token.issued",
      "dataplane_token.secret_written",
      "dataplane_token.revoked",
    ]);
    expect(new Set(audits.map((a) => a.app_id))).toEqual(new Set(["env:hosted-dev"]));
    expect(new Set(audits.map((a) => a.actor_email))).toEqual(new Set(["oncall@easier.sh"]));
    expect(JSON.parse(audits[1]!.metadata_json)).toMatchObject({
      secret_id: "easier/hosted-dev/dataplane-token",
      version_id: "v1",
    });
    expect(JSON.stringify(audits)).not.toMatch(/edp_[0-9a-f]{48}/);
    // Revoking closed the environment's IAP streams (on every control-plane process).
    const markers = await store.db.all<{ env_id: string; event_json: string }>(
      "SELECT env_id, event_json FROM iap_events",
    );
    expect(markers.map((m) => [m.env_id, JSON.parse(m.event_json).type])).toEqual([["hosted-dev", "control.resync"]]);
  });

  test("finish refuses while the new token is unused; --force overrides", async () => {
    const secrets = fakeSecrets();
    const deps = { production: true, writeSecret: secrets.write };
    const rotate = args("--env", "e1", "--rotate", ...OPS);
    await dataPlaneToken(store, rotate, deps);
    await dataPlaneToken(store, rotate, deps);
    const refused = await dataPlaneToken(store, args("--env", "e1", "--finish", ...OPS), deps);
    expect(refused).toMatchObject({ ok: false });
    expect(refused.message).toContain("hasn't been used yet");
    expect((await dataPlaneToken(store, args("--env", "e1", "--finish", "--force", ...OPS), deps)).ok).toBe(true);
    expect((await store.dataplaneTokens.list("e1")).filter((t) => !t.revoked_at)).toHaveLength(1);
    expect((await dataPlaneToken(store, args("--env", "e1", "--finish", ...OPS), deps)).message).toContain(
      "no rotation to finish",
    );
  });

  test("a failed secret write leaves the token active and says how to check; --print only outside production", async () => {
    const failing: SecretWriter = async () => {
      throw new Error("AccessDeniedException: not allowed");
    };
    const failed = await dataPlaneToken(store, args("--env", "e2", "--rotate", ...OPS), {
      production: true,
      writeSecret: failing,
    });
    expect(failed.ok).toBe(false);
    expect(failed.message).toContain("AccessDeniedException");
    expect(failed.message).toContain("list-secret-version-ids");
    const [token] = await store.dataplaneTokens.list("e2");
    expect(token!.revoked_at).toBe(0);
    const revoke = await dataPlaneToken(store, args("--env", "e2", "--revoke", token!.token_prefix, ...OPS), {
      production: true,
    });
    expect(revoke.ok).toBe(true);
    expect(revoke.message).toContain("WARNING");

    const print = args("--env", "e2", "--rotate", "--print", ...OPS);
    const refused = await dataPlaneToken(store, print, { production: true });
    expect(refused).toMatchObject({ ok: false });
    expect(refused.message).toContain("--print is refused in production");
    const printed = await dataPlaneToken(store, print, { production: false });
    expect(printed.ok).toBe(true);
    expect(printed.token).toMatch(/^edp_[0-9a-f]{48}$/);
    expect(printed.message).not.toContain(printed.token!);
    const stored = await store.db.get<{ token_hash: string }>(
      "SELECT token_hash FROM dataplane_tokens WHERE env_id = 'e2' AND revoked_at = 0",
    );
    expect(stored?.token_hash).toBe(hashSecret(printed.token!));
    expect(
      (await dataPlaneToken(store, args("--env", "e2", "--rotate", ...OPS), { production: true })).message,
    ).toContain("No way to write");
  });

  test("lifecycle operations are serialized per environment, the secret write included; finish is pinned", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const written: string[] = [];
    const slow: SecretWriter = async (_id, value) => {
      await gate;
      written.push(value);
      return "v";
    };
    const rotate = args("--env", "e3", "--rotate", ...OPS);
    const first = dataPlaneToken(store, rotate, { production: true, writeSecret: slow, holder: "first" });
    await Bun.sleep(20);
    // While the first rotation waits on its secret write: every other change to e3 is refused, not interleaved.
    for (const action of [
      rotate,
      args("--env", "e3", "--finish", "--force", ...OPS),
      args("--env", "e3", "--revoke", "edp_00000000", ...OPS),
    ]) {
      const refused = await dataPlaneToken(store, action, { production: true, writeSecret: slow });
      expect(refused.ok).toBe(false);
      expect(refused.message).toContain("Another data-plane token operation on e3 is in progress (first;");
    }
    // Other environments aren't blocked.
    expect(
      (await dataPlaneToken(store, args("--env", "e4", "--rotate", "--print", ...OPS), { production: false })).ok,
    ).toBe(true);
    release();
    expect((await first).ok).toBe(true);
    expect(written).toHaveLength(1);
    expect(await store.db.get("SELECT * FROM dataplane_token_locks WHERE env_id = 'e3'")).toBeNull();

    // finishRotation applies exactly the validated decision: a different active set is refused, nothing revoked.
    await dataPlaneToken(store, rotate, { production: true, writeSecret: slow });
    const [older, newer] = (await store.dataplaneTokens.list("e3")).map((t) => t.token_prefix) as [string, string];
    const tokens = store.dataplaneTokens;
    const attempt = (survivor: string, revoke: string[]) =>
      tokens.withEnvLock("e3", "test", (lock) => tokens.finishRotation(lock, survivor, revoke, { ...OPERATOR }));
    expect(await attempt(older, [newer, "edp_ffffffff"])).toEqual({ ok: true, value: { ok: false, error: "changed" } });
    expect(await attempt(newer, [])).toEqual({ ok: true, value: { ok: false, error: "changed" } });
    expect(await attempt(newer, [newer])).toEqual({ ok: true, value: { ok: false, error: "changed" } });
    expect((await tokens.list("e3")).filter((t) => !t.revoked_at)).toHaveLength(2);
    expect(await attempt(newer, [older])).toEqual({ ok: true, value: { ok: true, revoked: [older] } });
    // Without the lock (or after it expired), nothing changes.
    expect(await tokens.revoke({ envId: "e3", holder: "nobody" }, newer, OPERATOR)).toEqual({
      ok: false,
      error: "lock_lost",
    });
  });

  test("the secret is written as the environment's role: a registered one's, or this deployment's own", async () => {
    const vars = {
      EASIER_DEFAULT_ENV_ID: "hosted-dev",
      EASIER_ENV_ROLE_ARN: "arn:aws:iam::378529104742:role/EasierControlPlaneRole-hosted-dev",
      EASIER_ENV_EXTERNAL_ID: "ext",
      AWS_REGION: "eu-west-1",
    };
    expect(await resolveEnvRole(store, "hosted-dev", vars)).toEqual({
      accountId: "378529104742",
      region: "eu-west-1",
      roleArn: vars.EASIER_ENV_ROLE_ARN,
      externalId: "ext",
    });
    expect(await resolveEnvRole(store, "other", vars)).toContain("No role");
    expect(await resolveEnvRole(store, "hosted-dev", { ...vars, EASIER_ENV_EXTERNAL_ID: undefined })).toContain(
      "No role",
    );
    const owner = await store.users.upsert("owner@acme.com");
    const env = await store.environments.createByoc(owner.id, {
      slug: "acme",
      aws_region: "us-east-1",
      app_domain: "apps.acme.com",
      default_runtime: "auto",
    });
    await store.environments.markVerified(env.id, {
      role_arn: "arn:aws:iam::111122223333:role/EasierControlPlaneRole-acme",
      data_bucket: "b",
      aws_account_id: "111122223333",
    });
    expect(await resolveEnvRole(store, env.id, vars)).toEqual({
      accountId: "111122223333",
      region: "us-east-1",
      roleArn: "arn:aws:iam::111122223333:role/EasierControlPlaneRole-acme",
      externalId: env.external_id,
    });
  });
});
