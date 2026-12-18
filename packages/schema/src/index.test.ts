import { describe, expect, test } from "bun:test";
import { ParseResult, Schema } from "effect";
import { EasierManifest, gatePathKey, gatePathProblem, IapRouteRecord, IapSyncEvent } from "./index.ts";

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
    for (const path of ["/", "/hooks", "/hooks/github", "/hooks/stripe-events", "/a/b_c/d.e~f", "/__cron/digest", "/Hooks/Case", "/v1.2/x", "/..a/b..", "/a..b", "/webhooks/stripe/", "/hooks/"]) {
      expect(gatePathProblem(path)).toBeNull();
      // As a webhook's path, and as a cron's (a webhook and a cron can't share one: see the collision test below).
      expect(decode(path, "/cron/x")._tag).toBe("Right");
      expect(decode("/hooks/ok", path)._tag).toBe("Right");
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
      ["/hooks/stripe//", "must not contain //"],
    ];
    for (const [path, why] of bad) {
      expect(gatePathProblem(path)).toContain(why);
      expect(decode(path)._tag).toBe("Left");
      expect(decode("/ok", path)._tag).toBe("Left");
    }
  });

  test("the same gate path spelled two ways, or a webhook and a cron on one path, is refused; the identical path twice is not", () => {
    const hook = (path: string, extra: object = {}) => ({ path, methods: ["POST"], ...extra });
    const cron = (path: string) => ({ name: "c", schedule: "@daily", path });
    const decodeRules = (webhooks: object[], crons: object[] = []) =>
      Schema.decodeUnknownEither(EasierManifest, { errors: "all" })({ webhooks, crons });

    expect(gatePathKey("/Hooks/Events")).toBe("/hooks/events");
    expect(gatePathKey("/hooks/events/")).toBe("/hooks/events");
    expect(gatePathKey("/")).toBe("/");

    const spelled = "differs only in letter case or a trailing /";
    const kinds = "is also the path of";
    const collisions: Array<[object[], object[], string]> = [
      [[hook("/Hooks/Events", { methods: ["GET"] }), hook("/hooks/events")], [], spelled], // the reviewed case: GET key A, POST key B
      [[hook("/hooks/events"), hook("/hooks/events/")], [], spelled], // with and without the trailing /
      [[hook("/HOOKS/EVENTS/"), hook("/hooks/events")], [], spelled],
      [[hook("/hooks/events"), hook("/hooks/events"), hook("/Hooks/Events")], [], spelled], // the third differs from the first two
      [[], [cron("/cron/d"), cron("/Cron/D")], spelled],
      [[], [cron("/cron/d"), cron("/cron/d/")], spelled],
      [[hook("/jobs/run")], [cron("/jobs/run/")], kinds], // a webhook and a cron on one path
      [[hook("/jobs/run")], [cron("/jobs/run")], kinds], // identical: a cron is recognised by its path alone, so the webhook is unreachable
    ];
    for (const [webhooks, crons, expected] of collisions) {
      const result = decodeRules(webhooks, crons);
      expect(result._tag).toBe("Left");
      if (result._tag === "Left") {
        const messages = ParseResult.ArrayFormatter.formatErrorSync(result.left).map((m) => m.message);
        expect(messages.some((m) => m.includes(expected))).toBe(true);
        // Says what collides and what to do; nothing about methods or signatures.
        expect(messages.join("\n")).not.toMatch(/used by only one|signature check|methods/);
      }
    }
    // The identical path twice deploys, as it did before: two schedules for one endpoint, and webhook rules of one path
    // with other methods (the proxy binds a request to the first rule that lists its method).
    const fine: Array<[object[], object[]]> = [
      [[], [cron("/__cron/cleanup"), cron("/__cron/cleanup"), cron("/__cron/cleanup")]],
      [[hook("/hooks/events", { methods: ["GET"] }), hook("/hooks/events")], []],
      [[hook("/hooks/events"), hook("/hooks/events")], []],
      [[hook("/Hooks/Events"), hook("/Hooks/Events", { methods: ["PUT"] })], [cron("/cron/events")]],
      [[hook("/hooks/events"), hook("/hooks/events2"), hook("/hooks/events/sub")], [cron("/cron/events")]],
      [[hook("/")], [cron("/cron")]],
    ];
    for (const [webhooks, crons] of fine) expect(decodeRules(webhooks, crons)._tag).toBe("Right");
  });

  test("a collision is reported on the later rule, naming the earlier one", () => {
    const result = Schema.decodeUnknownEither(EasierManifest, { errors: "all" })({
      webhooks: [{ path: "/Hooks/Events", methods: ["GET"] }, { path: "/hooks/events", methods: ["POST"] }],
    });
    expect(result._tag).toBe("Left");
    if (result._tag === "Left") {
      const issues = ParseResult.ArrayFormatter.formatErrorSync(result.left);
      expect(issues).toHaveLength(1);
      expect(issues[0]!.path).toEqual(["webhooks", 1, "path"]);
      expect(issues[0]!.message).toContain('webhooks[0].path "/Hooks/Events"');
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
