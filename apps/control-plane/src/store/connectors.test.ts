import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlDocs, FsControlDocuments } from "./documents.ts";
import { ControlPlaneStore } from "./index.ts";

describe("Connectors.upsert credential handling", () => {
  let dir: string;
  let store: ControlPlaneStore;
  let docs: FsControlDocuments;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "easier-connectors-test-"));
    store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: dir });
    docs = new FsControlDocuments(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("a new connector never inherits a stale credential stored under the same name", async () => {
    await docs.write(ControlDocs.connectorSecrets(), { stripe: "sk_stale_from_failed_write" });
    const alice = await store.users.upsert("alice@acme.com");
    await store.connectors.upsert({
      name: "stripe",
      owner_user_id: alice.id,
      target_base_url: "https://api.stripe.com",
    });
    expect(await docs.read(ControlDocs.connectorSecrets())).toEqual({});
  });

  test("updating an existing connector without a secret keeps its credential", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    const base = { name: "stripe", owner_user_id: alice.id, target_base_url: "https://api.stripe.com" };
    await store.connectors.upsert({ ...base, secret_value: "sk_live_1" });
    await store.connectors.upsert({ ...base, docs: "updated docs" });
    expect(await docs.read(ControlDocs.connectorSecrets())).toEqual({ stripe: "sk_live_1" });
  });

  test("an oversized credential is refused before the connector row is written", async () => {
    const alice = await store.users.upsert("alice@acme.com");
    await expect(
      store.connectors.upsert({
        name: "huge",
        owner_user_id: alice.id,
        target_base_url: "https://example.com",
        secret_value: "x".repeat(2 * 1024 * 1024),
      }),
    ).rejects.toMatchObject({ code: "document_too_large" });
    expect(await store.connectors.get("huge")).toBeNull();
  });
});
