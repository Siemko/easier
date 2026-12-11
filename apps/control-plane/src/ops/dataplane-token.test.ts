import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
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

  describe("the secret write under the environment's lease (council round 2)", () => {
    const rotate = () => args("--env", "e5", "--rotate", ...OPS);
    const steal = (holder = "thief") =>
      store.db.run(
        "UPDATE dataplane_token_locks SET holder = ?, locked_until = ? WHERE env_id = 'e5'",
        holder,
        Date.now() + 60_000,
      );

    test("the lease is renewed while a slow write is in flight: no one can revoke or replace meanwhile", async () => {
      const first = await dataPlaneToken(store, rotate(), { production: true, writeSecret: fakeSecrets().write });
      expect(first.ok).toBe(true);
      const [existing] = await store.dataplaneTokens.list("e5");
      let interleaved: string[] = [];
      const slow: SecretWriter = async () => {
        // Well past the 150 ms lease: only the heartbeat keeps it.
        await Bun.sleep(250);
        interleaved = await Promise.all(
          [args("--env", "e5", "--revoke", existing!.token_prefix, ...OPS), rotate()].map(
            async (action) =>
              (await dataPlaneToken(store, action, { production: true, writeSecret: fakeSecrets().write })).message,
          ),
        );
        await Bun.sleep(100);
        return "v-slow";
      };
      const result = await dataPlaneToken(store, rotate(), {
        production: true,
        writeSecret: slow,
        leaseMs: 150,
        heartbeatMs: 30,
        holder: "slow-writer",
      });
      expect(result.ok).toBe(true);
      expect(interleaved).toHaveLength(2);
      for (const message of interleaved) expect(message).toContain("in progress (slow-writer;");
      expect((await store.dataplaneTokens.list("e5")).filter((t) => !t.revoked_at)).toHaveLength(2);
    });

    test("a write past its deadline is aborted and never sent; the lease outlives it", async () => {
      let sent = false;
      let sawAbort = false;
      const hanging: SecretWriter = async (_id, _value, signal) => {
        await Promise.race([Bun.sleep(1_000), new Promise((r) => signal.addEventListener("abort", r))]);
        sawAbort = signal.aborted;
        if (!signal.aborted) sent = true;
        return "never";
      };
      const started = Date.now();
      const result = await dataPlaneToken(store, rotate(), {
        production: true,
        writeSecret: hanging,
        writeTimeoutMs: 100,
      });
      expect(Date.now() - started).toBeLessThan(900);
      expect(result.ok).toBe(false);
      expect(result.message).toContain("timed out after 100 ms");
      expect(result.message).not.toContain("LEASE LOST");
      await Bun.sleep(50);
      expect(sawAbort).toBe(true);
      expect(sent).toBe(false);
      const list = await dataPlaneToken(store, args("--env", "e5", "--list"), { production: true });
      expect(list.message).toContain("(FAILED: it may or may not have landed)");
    });

    test("a lease lost during the write is reported loudly, and --list shows what the secret should hold", async () => {
      const error = spyOn(console, "error").mockImplementation(() => undefined);
      try {
        let stale = "";
        let replacement = "";
        const stolen: SecretWriter = async (_id, value) => {
          // Database or clock trouble: the lease changed hands; the other operator issued a newer token.
          await steal();
          const issued = await store.dataplaneTokens.issue({ envId: "e5", holder: "thief" }, { ...OPERATOR });
          if (!issued.ok) throw new Error(issued.error);
          replacement = issued.prefix;
          stale = value.slice(0, 12);
          return "v-stale";
        };
        const result = await dataPlaneToken(store, rotate(), {
          production: true,
          writeSecret: stolen,
          heartbeatMs: 60_000,
        });
        expect(result.ok).toBe(false);
        expect(result.message).toContain(
          `LEASE LOST during the write to easier/e5/dataplane-token: it now holds ${stale}`,
        );
        expect(result.message).toContain("Do NOT roll the IAPs");
        expect(error.mock.calls.flat().join("\n")).toContain("LEASE LOST");
        const list = await dataPlaneToken(store, args("--env", "e5", "--list"), { production: true });
        expect(list.message).toContain(`The secret easier/e5/dataplane-token should hold ${replacement}`);
        expect(list.message).toContain(`Last recorded secret write: ${stale}`);
        expect(list.message).toContain("(LEASE LOST during the write)");
        expect(list.message).toContain(`WARNING: the secret may not hold ${replacement}`);
        await store.db.run("DELETE FROM dataplane_token_locks WHERE env_id = 'e5'");

        // Detected by the heartbeat while the write is still pending: the write is aborted before it is sent.
        let sent = false;
        const pending: SecretWriter = async (_id, _value, signal) => {
          await steal("thief-2");
          await new Promise((r) => signal.addEventListener("abort", r));
          sent = !signal.aborted;
          throw signal.reason as Error;
        };
        await store.dataplaneTokens.withEnvLock("e5", "cleanup", async (lock) => {
          const active = (await store.dataplaneTokens.list("e5")).filter((t) => !t.revoked_at);
          for (const t of active.slice(0, -1)) await store.dataplaneTokens.revoke(lock, t.token_prefix, OPERATOR);
        });
        const aborted = await dataPlaneToken(store, rotate(), {
          production: true,
          writeSecret: pending,
          heartbeatMs: 20,
        });
        expect(sent).toBe(false);
        expect(aborted.ok).toBe(false);
        expect(aborted.message).toContain("LEASE LOST during the write to easier/e5/dataplane-token: it may now hold");
      } finally {
        error.mockRestore();
        await store.db.run("DELETE FROM dataplane_token_locks WHERE env_id = 'e5'");
      }
    });

    test("a lease lost before the write: nothing is written", async () => {
      const tokens = store.dataplaneTokens;
      const original = tokens.issue.bind(tokens);
      const spy = spyOn(tokens, "issue").mockImplementation(async (lock, actor, now) => {
        const issued = await original(lock, actor, now);
        await steal();
        return issued;
      });
      const secrets = fakeSecrets();
      try {
        const result = await dataPlaneToken(store, rotate(), { production: true, writeSecret: secrets.write });
        expect(result.ok).toBe(false);
        expect(result.message).toContain("was NOT written to easier/e5/dataplane-token");
        expect(secrets.written).toHaveLength(0);
      } finally {
        spy.mockRestore();
        await store.db.run("DELETE FROM dataplane_token_locks WHERE env_id = 'e5'");
      }
    });
  });

  test("issue order, not the clock or the random prefix, decides which token is newest (same millisecond)", async () => {
    const now = 1_700_000_000_000;
    for (let i = 0; i < 12; i++) {
      const env = `same-ms-${i}`;
      const issued = await store.dataplaneTokens.withEnvLock(env, "test", async (lock) => [
        await store.dataplaneTokens.issue(lock, OPERATOR, now),
        await store.dataplaneTokens.issue(lock, OPERATOR, now),
      ]);
      if (!issued.ok) throw new Error("locked");
      const [first, second] = issued.value.map((r) => {
        if (!r.ok) throw new Error(r.error);
        return r;
      });
      if (!first || !second) throw new Error("not issued");
      expect([first.seq, second.seq]).toEqual([1, 2]);
      expect((await store.dataplaneTokens.list(env)).map((t) => t.token_prefix)).toEqual([first.prefix, second.prefix]);
      const list = await dataPlaneToken(store, args("--env", env, "--list"), { production: true, now: () => now });
      expect(list.message).toContain(`should hold ${second.prefix}`);
      // --finish keeps the newer one, whichever prefix sorts first.
      expect(
        (await dataPlaneToken(store, args("--env", env, "--finish", "--force", ...OPS), { production: true })).ok,
      ).toBe(true);
      expect((await store.dataplaneTokens.list(env)).filter((t) => !t.revoked_at).map((t) => t.token_prefix)).toEqual([
        second.prefix,
      ]);
    }
  });

  test("tokens from before the issue order are numbered in their old order when the store opens", async () => {
    const file = join(dir, "seq.db");
    const open = () => ControlPlaneStore.open({ dbPath: file, storageDir: join(dir, "storage") });
    const first = await open();
    const row = (prefix: string, env: string, createdAt: number) =>
      first.db.run(
        `INSERT INTO dataplane_tokens (token_hash, token_prefix, env_id, created_by, created_at, issue_seq)
         VALUES (?, ?, ?, 'x', ?, 0)`,
        `hash-${prefix}-${env}`,
        prefix,
        env,
        createdAt,
      );
    await first.db.exec("DROP INDEX dataplane_tokens_env_seq_uq");
    await row("edp_bbbbbbbb", "old", 10);
    await row("edp_aaaaaaaa", "old", 20);
    await row("edp_cccccccc", "old", 20);
    await row("edp_dddddddd", "other", 5);
    const reopened = await open();
    expect((await reopened.dataplaneTokens.list("old")).map((t) => [t.issue_seq, t.token_prefix])).toEqual([
      [1, "edp_bbbbbbbb"],
      [2, "edp_aaaaaaaa"],
      [3, "edp_cccccccc"],
    ]);
    expect((await reopened.dataplaneTokens.list("other")).map((t) => t.issue_seq)).toEqual([1]);
    // New tokens continue the order.
    const next = await reopened.dataplaneTokens.withEnvLock("old", "t", async (lock) => {
      const active = await reopened.dataplaneTokens.list("old");
      for (const t of active.slice(0, 2)) await reopened.dataplaneTokens.revoke(lock, t.token_prefix, OPERATOR);
      return reopened.dataplaneTokens.issue(lock, OPERATOR);
    });
    expect(next).toMatchObject({ ok: true, value: { ok: true, seq: 4 } });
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
