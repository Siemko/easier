import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PostgresAdapter } from "../db/adapter.ts";
import { ControlPlaneStore } from "./index.ts";
import type { PrKey } from "./pr-previews.ts";

// Opt-in, like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

describe.skipIf(!databaseUrl)("PR previews on Postgres", () => {
  test("a close racing a create on other connections never leaves a live preview of a closed PR", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await admin.close();
    const dir = mkdtempSync(join(tmpdir(), "easier-pg-pr-previews-"));
    const stores: ControlPlaneStore[] = [];
    try {
      const open = async () => {
        const opened = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir });
        stores.push(opened);
        return opened;
      };
      const store = await open();
      await open(); // migrations re-run: no-op
      const alice = await store.users.upsert("alice@acme.com");
      const { app: parent } = await store.apps.createOrGet(alice, "tool");
      const key = (prNumber: number): PrKey => ({ parentAppId: parent.id, repo: "github:1", prNumber });

      for (let pr = 1; pr <= 30; pr++) {
        const [claim] = await Promise.all([
          store.prPreviews.claim(key(pr), alice, `pr-${pr}-tool`, { reopen: false }),
          store.prPreviews.close(key(pr), alice),
        ]);
        expect(await store.prPreviews.isClosed(key(pr))).toBe(true);
        const preview = await store.apps.getBySlug(`pr-${pr}-tool`);
        // Either the close came first (nothing created) or the create did (and the close deleted it).
        if (claim.kind === "closed") expect(preview).toBeNull();
        else expect(preview?.state).toBe("deleted");
      }

      // Reopen restores the association's preview; an unrelated app under a preview's slug is never adopted.
      const { app: lookalike } = await store.apps.createOrGet(alice, "pr-99-tool");
      expect((await store.prPreviews.claim(key(99), alice, "pr-99-tool", { reopen: false })).kind).toBe("slug_taken");
      expect(await store.prPreviews.close(key(99), alice)).toBeNull();
      expect((await store.apps.getById(lookalike.id))!.state).toBe("active");
      const reopened = await store.prPreviews.claim(key(2), alice, "pr-2-tool", { reopen: true });
      expect(reopened.kind).toBe("ready");
    } finally {
      for (const s of stores) await (s.db as PostgresAdapter).close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
