import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { EasierManifest, gatePathProblem, IapRouteRecord, IapSyncEvent } from "./index.ts";

describe("@easier/schema", () => {
  test("decodes easier.toml manifest with defaults", () => {
    const parsed = Schema.decodeUnknownSync(EasierManifest)({
      name: "sprint-tracker",
      storage: { database: "sqlite", files: true },
      resources: { warm_schedule: "0 9-18 * * MON-FRI" },
      webhooks: [
        {
          path: "/webhooks/github",
          methods: ["POST"],
          verify: {
            type: "hmac-sha256",
            header: "X-Hub-Signature-256",
            secret_env: "GITHUB_WEBHOOK_SECRET",
            prefix: "sha256=",
          },
        },
      ],
    });

    expect(parsed.runtime).toBe("auto");
    expect(parsed.storage?.database).toBe("sqlite");
    expect(parsed.webhooks?.[0]?.path).toBe("/webhooks/github");
  });

  test("decodes IAP sync delta events", () => {
    const evt = Schema.decodeUnknownSync(IapSyncEvent)({
      type: "app.state",
      app_id: "app_01J9X8",
      state: "quarantined",
    });

    expect(evt.type).toBe("app.state");
    expect(Schema.decodeUnknownSync(IapSyncEvent)({ type: "app.secrets", app_id: "app_1" })).toEqual({
      type: "app.secrets",
      app_id: "app_1",
    });
  });
});

describe("webhook and cron paths", () => {
  const decode = (webhookPath: string, cronPath = "/cron/x") =>
    Schema.decodeUnknownEither(EasierManifest)({
      webhooks: [{ path: webhookPath, methods: ["POST"] }],
      crons: [{ name: "c", schedule: "@daily", path: cronPath }],
    });

  test("accepts paths the IAP can match exactly", () => {
    for (const path of ["/", "/hooks", "/hooks/github", "/hooks/stripe-events", "/a/b_c/d.e~f", "/__cron/digest", "/Hooks/Case", "/v1.2/x", "/..a/b..", "/a..b"]) {
      expect(gatePathProblem(path)).toBeNull();
      expect(decode(path, path)._tag).toBe("Right");
    }
  });

  test("refuses paths no request could satisfy, or that read as another path", () => {
    const bad: Array<[string, string]> = [
      ["hooks/stripe", "must start with /"],
      ["", "must start with /"],
      ["/hooks/my hook", "may only contain ASCII letters"],
      ["/hooks/café", "may only contain ASCII letters"],
      ["/hooks/%41", "may only contain ASCII letters"],
      ["/hooks/a?x=1", "may only contain ASCII letters"],
      ["/hooks/a#f", "may only contain ASCII letters"],
      ["/hooks/a;v=1", "may only contain ASCII letters"],
      ["/hooks/a\\b", "may only contain ASCII letters"],
      ["/hooks/a@b", "may only contain ASCII letters"],
      ["/hooks//stripe", "must not contain //"],
      ["//hooks", "must not contain //"],
      ["/hooks/./stripe", "must not contain . or .. segments"],
      ["/hooks/../stripe", "must not contain . or .. segments"],
      ["/..", "must not contain . or .. segments"],
      ["/hooks/stripe/", "must not end with /"],
    ];
    for (const [path, why] of bad) {
      expect(gatePathProblem(path)).toContain(why);
      expect(decode(path)._tag).toBe("Left");
      expect(decode("/ok", path)._tag).toBe("Left");
    }
  });

  test("a stored route record keeps decoding whatever its paths are (the rule is for deploys)", () => {
    const record = Schema.decodeUnknownSync(IapRouteRecord)({
      app_id: "a",
      hostname: "a.example.com",
      slug: "a",
      runtime_tier: "serverless",
      active_release_id: "rel_1",
      db_engine: "none",
      spa_fallback: false,
      state: "active",
      owner_email: "o@example.com",
      webhooks: [{ path: "/hooks/café", methods: ["POST"] }],
    });
    expect(record.webhooks?.[0]?.path).toBe("/hooks/café");
  });
});
