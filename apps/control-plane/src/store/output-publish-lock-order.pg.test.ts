import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PostgresAdapter } from "../db/adapter.ts";
import type { TxGuard } from "./deploy-fence.ts";
import { ControlPlaneStore } from "./index.ts";
import type { PrKey } from "./pr-previews.ts";

// Opt-in, like store.pg.test.ts: EASIER_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/easier bun test
const databaseUrl = process.env["EASIER_TEST_DATABASE_URL"];

/**
 * A static build's output is published in guarded transactions (store/deploy-fence.ts's `TxGuard`): each takes the
 * preview's PR row before the owner's and the app's rows, like everything else, because a PR close holds the PR row and
 * then waits for the owner's (and the app's) in `apps.delete`. Taking the owner's first and the PR row after it is a
 * lock-order cycle: Postgres aborts one of the two with a deadlock.
 */
describe.skipIf(!databaseUrl)("publishing a build's output racing its preview's PR close on Postgres", () => {
  test("every guarded transaction takes the PR row first: no deadlock, and the closed PR's output changes nothing", async () => {
    const admin = new SQL(databaseUrl!);
    await admin.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    const dir = mkdtempSync(join(tmpdir(), "easier-pg-output-lock-"));
    const opened: ControlPlaneStore[] = [];
    try {
      const open = async () => {
        const s = await ControlPlaneStore.open({ dbPath: ":memory:", databaseUrl, storageDir: dir, defaultEnvId: "pg-env" });
        opened.push(s);
        return s;
      };
      // Two control-plane tasks: A handles the PR's close webhook, B publishes the build's output.
      const a = await open();
      const b = await open();
      const alice = await a.users.upsert("alice@acme.com");
      const files = { "index.html": new TextEncoder().encode("hi") };
      const output = { "index.html": new TextEncoder().encode("built") };
      const finding = { summary: "looks like phishing", fingerprint: "fp-1" };
      const waitingOnLock = async () => {
        for (let i = 0; i < 100; i++) {
          const [row] = await admin.unsafe(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
          );
          if (row.n > 0) return true;
          await Bun.sleep(50);
        }
        return false;
      };

      const { app: parent } = await a.apps.createOrGet(alice, "tool");
      const link = await a.github.setLink(
        { appId: parent.id, installationId: 1, repoId: 2, fullName: "acme/site", branch: "main", linkedBy: alice.id },
        alice.email,
      );
      let at = 1_000;
      let pr = 0;
      /** An open PR with a preview app and a release of it deployed under the PR's fence, as a build's would be. */
      const previewRelease = async () => {
        pr += 1;
        const key: PrKey = { parentAppId: parent.id, repo: "github:2", prNumber: pr };
        const { generation } = await a.prPreviews.record(key, alice, { action: "opened", at: (at += 1000) });
        const claim = await a.prPreviews.claim(key, alice, `pr-${pr}-tool`, generation);
        if (claim.kind !== "ready") throw new Error(`no preview: ${claim.kind}`);
        const release = await a.releases.create(claim.app, alice, files, {
          actorType: "git",
          fence: { kind: "github_preview", parentAppId: parent.id, repo: key.repo, prNumber: pr, generation, linkId: link.linkId },
        });
        return { key, app: claim.app, release };
      };
      type Fixture = Awaited<ReturnType<typeof previewRelease>>;
      /** The guard `LambdaRuntime.publishStaticBuild` hands the publisher (minus the build-status read). */
      const guardOf = ({ release }: Fixture): TxGuard => ({
        lockFirst: (tx) => b.releases.lockFenceHead(tx, release),
        holds: (tx) => b.releases.fenceHolds(tx, release),
      });

      const operations: ReadonlyArray<readonly [string, (f: Fixture) => Promise<unknown>, unknown]> = [
        ["replaceFiles", (f) => b.releases.replaceFiles(f.app, f.release, output, alice, guardOf(f)), null],
        ["setContentFlag", (f) => b.releases.setContentFlag(f.release, finding, guardOf(f)), false],
        [
          "flagReleaseBeforePublish",
          async (f) => (await b.abuse.flagReleaseBeforePublish(f.app.id, finding, alice.email, guardOf(f))).superseded,
          true,
        ],
      ];

      for (const [name, publish, expected] of operations) {
        const f = await previewRelease();
        // A's close locks the PR's row, then waits here, before deleting the preview (which takes the owner's row, then
        // the app's): the moment the order of B's locks decides whether the two wait on each other.
        let closeHoldsPrRow!: () => void;
        const held = new Promise<void>((r) => (closeHoldsPrRow = r));
        let resume!: () => void;
        const gate = new Promise<void>((r) => (resume = r));
        const realDelete = a.apps.delete.bind(a.apps);
        a.apps.delete = (async (...args: Parameters<typeof realDelete>) => {
          closeHoldsPrRow();
          await gate;
          return realDelete(...args);
        }) as typeof realDelete;
        try {
          const closed = a.prPreviews.record(f.key, alice, { action: "closed", at: (at += 1000) });
          await held;
          const published = publish(f);
          expect(await waitingOnLock()).toBe(true); // B waits for the PR row (the close's), never holding the owner's
          resume();
          const settled = await Promise.race([
            Promise.allSettled([closed, published]),
            Bun.sleep(20_000).then(() => "stuck" as const),
          ]);
          if (settled === "stuck") throw new Error(`${name}: the close and the publish wait on each other`);
          const [close, result] = settled;
          // Postgres' deadlock detector would abort one of them with "deadlock detected" (40P01).
          expect(close, `${name}: close`).toMatchObject({ status: "fulfilled" });
          expect(result, `${name}: publish`).toMatchObject({ status: "fulfilled", value: expected });
        } finally {
          a.apps.delete = realDelete;
        }
        // The PR's close won: the preview is deleted, and the output changed nothing.
        expect((await a.apps.getById(f.app.id))!.state).toBe("deleted");
        expect(Number((await a.releases.get(f.app.id, f.release.id))!.bytes)).toBe(files["index.html"]!.byteLength);
        expect((await a.apps.getById(f.app.id))!.content_flagged_at).toBe(0);
      }
    } finally {
      await admin.close();
      await Promise.all(opened.map((s) => (s.db as PostgresAdapter).close()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
