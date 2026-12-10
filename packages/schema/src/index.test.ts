import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { EasierManifest, IapSyncEvent } from "./index.ts";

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
