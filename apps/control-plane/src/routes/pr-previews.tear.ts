// A tear model of PR previews: webhook events of two PRs of one app are recorded (some arriving late), and the work
// each applied update queued runs later, in any order, through the real claim / publish / retire / undo sequence
// (`deployPrPreview`, with a publish that may be refused for a quota). The owner may delete a preview by hand. After
// every step: a closed PR's preview isn't live, open previews stay within the owner's allowance (1), and a preview
// the owner deleted while its PR was open never comes back. Run: bunx tear test src/routes/pr-previews.tear.ts --runs 200
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { DomainError } from "../errors.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore } from "../store/index.ts";
import type { PrAction, PrKey } from "../store/pr-previews.ts";
import { quotaExceeded } from "../store/quotas.ts";
import type { AppRecord, UserRecord } from "../store/records.ts";
import { deployPrPreview, recordPrEvent, type PreviewDeps } from "./github-webhook.ts";

const PRS = [1, 2] as const;
const REPO = "github:4242";

type Act =
  | { op: "event"; pr: number; action: PrAction; late: boolean }
  | { op: "run"; pr: number; which: "oldest" | "newest"; refuse: boolean }
  | { op: "ownerDelete"; pr: number };
type Reply = { result: string; appId?: string };
interface Job {
  pr: number;
  generation: number;
}
interface PrSnap {
  closed: boolean;
  previewId: string;
  previewState: string;
}
interface Snap {
  prs: Record<string, PrSnap>;
  pending: Job[];
  openPreviews: number;
  liveIds: string[];
}
interface World {
  store: ControlPlaneStore;
  deps: PreviewDeps;
  dir: string;
  owner: UserRecord;
  parent: AppRecord;
  /** GitHub's `updated_at` of each PR's latest event sent. */
  lastAt: Record<number, number>;
  clock: number;
  pending: Job[];
}

const keyOf = (w: World, pr: number): PrKey => ({ parentAppId: w.parent.id, repo: REPO, prNumber: pr });

async function act(w: World, a: Act): Promise<Reply> {
  try {
    switch (a.op) {
      case "event": {
        // A late webhook carries an older `updated_at` than one already sent for the PR.
        const at = a.late && w.lastAt[a.pr] ? w.lastAt[a.pr]! - 500 : (w.clock += 1000);
        if (!a.late) w.lastAt[a.pr] = at;
        const rec = await recordPrEvent(w.deps, w.parent, keyOf(w, a.pr), { action: a.action, at });
        if (!rec) return { result: "no-owner" };
        if (!rec.applied) return { result: "stale" };
        if (a.action !== "closed") w.pending.push({ pr: a.pr, generation: rec.generation });
        return { result: rec.deleted ? "deleted" : "applied" };
      }
      case "run": {
        const jobs = w.pending.filter((j) => j.pr === a.pr);
        const job = a.which === "oldest" ? jobs[0] : jobs.at(-1);
        if (!job) return { result: "none" };
        w.pending.splice(w.pending.indexOf(job), 1);
        const result = await deployPrPreview(w.deps, w.parent, keyOf(w, a.pr), job.generation, async (_app, _owner, isCurrent) => {
          if (!(await isCurrent())) return;
          // A concurrent deploy used the last of a quota meanwhile.
          if (a.refuse) {
            throw quotaExceeded({ limit: "deploys_per_day", used: 1, max: 1, plan: "free", message: "refused" });
          }
        });
        return { result };
      }
      case "ownerDelete": {
        const preview = await w.store.apps.getBySlug(`pr-${a.pr}-${w.parent.slug}`);
        if (!preview || preview.state === "deleted") return { result: "none" };
        // Read under the app's row lock, in the delete's transaction: a close committing since the read above may have
        // deleted it already (then this delete changes nothing, and a reopen may restore it).
        return w.store.db.transaction(async (tx): Promise<Reply> => {
          const current = await w.store.apps.lockRow(tx, preview.id);
          if (!current || current.state === "deleted") return { result: "already-deleted" };
          const pr = await tx.get<{ closed_at: number | string }>(
            "SELECT closed_at FROM pr_previews WHERE parent_app_id = ? AND repo = ? AND pr_number = ?",
            w.parent.id,
            REPO,
            a.pr,
          );
          await w.store.apps.delete(preview.id, w.owner, tx);
          // Only a delete while the PR is open counts: a closed PR's preview was going anyway.
          const closed = Number(pr?.closed_at ?? 0) > 0;
          return { result: closed ? "deleted-closed" : "deleted-open", appId: preview.id };
        });
      }
    }
  } catch (err) {
    if (err instanceof DomainError) return { result: `error:${err.code}` };
    throw err;
  }
}

const cp = host<World, Act, Reply, Snap>({
  async open() {
    const dir = mkdtempSync(join(tmpdir(), "easier-tear-previews-"));
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
    const sse = new IapSseHub(store.db);
    const owner = await store.users.upsert("alice@acme.com");
    await store.quotas.setOverrides(owner.id, { previews: 1 }, "tear", "model");
    const parent = (await store.apps.createOrGet(owner, "tool")).app;
    return {
      store,
      deps: { store, sse },
      dir,
      owner,
      parent,
      lastAt: {},
      clock: Date.parse("2026-06-01T00:00:00Z"),
      pending: [],
    };
  },
  act: (w, a) => act(w, a),
  async observe(w) {
    const prs: Record<string, PrSnap> = {};
    for (const pr of PRS) {
      const row = await w.store.db.get<{ closed_at: number | string; preview_app_id: string }>(
        "SELECT closed_at, preview_app_id FROM pr_previews WHERE parent_app_id = ? AND repo = ? AND pr_number = ?",
        w.parent.id,
        REPO,
        pr,
      );
      const preview = row?.preview_app_id ? await w.store.apps.getById(row.preview_app_id) : null;
      prs[pr] = {
        closed: Number(row?.closed_at ?? 0) > 0,
        previewId: row?.preview_app_id ?? "",
        previewState: preview?.state ?? "",
      };
    }
    const live = await w.store.db.all<{ id: string }>(
      "SELECT id FROM apps WHERE owner_user_id = ? AND state != 'deleted' ORDER BY id",
      w.owner.id,
    );
    return {
      prs,
      pending: w.pending.map((j) => ({ ...j })),
      openPreviews: await w.store.quotas.openPreviews(w.store.db, w.owner.id),
      liveIds: live.map((r) => r.id),
    };
  },
  close(w) {
    rmSync(w.dir, { recursive: true, force: true });
  },
});

interface State {
  /** Previews the owner deleted while their PR was open: never live again. */
  ownerDeleted: string[];
}

export default test<Act, State, { cp: typeof cp }>({
  id: "pr-previews",
  maxSteps: 14,
  concurrency: 2,
  hosts: { cp },
  state: () => ({ ownerDeleted: [] }),
  choices(w): Choice<Act>[] {
    const pending = w.snapshots.cp?.pending ?? [];
    const out: Choice<Act>[] = [];
    for (const pr of PRS) {
      out.push(choice<Act>({ op: "event", pr, action: "opened", late: false }, 2));
      out.push(choice<Act>({ op: "event", pr, action: "synchronize", late: false }));
      out.push(choice<Act>({ op: "event", pr, action: "reopened", late: false }));
      out.push(choice<Act>({ op: "event", pr, action: "closed", late: false }, 2));
      out.push(choice<Act>({ op: "event", pr, action: "synchronize", late: true }));
      out.push(choice<Act>({ op: "event", pr, action: "closed", late: true }));
      out.push(choice<Act>({ op: "ownerDelete", pr }));
      if (pending.some((j) => j.pr === pr)) {
        out.push(choice<Act>({ op: "run", pr, which: "newest", refuse: false }, 3));
        out.push(choice<Act>({ op: "run", pr, which: "oldest", refuse: false }, 2));
        out.push(choice<Act>({ op: "run", pr, which: "newest", refuse: true }));
      }
    }
    return out;
  },
  act(w, a) {
    w.hosts.cp.send(a);
  },
  reply(w, sent, reply) {
    const r = reply as Reply;
    if (sent.action.op === "ownerDelete" && r.result === "deleted-open" && r.appId) w.state.ownerDeleted.push(r.appId);
  },
  check(w) {
    const s = w.snapshots.cp;
    for (const pr of PRS) {
      const p = s.prs[pr]!;
      expect(!(p.closed && p.previewState && p.previewState !== "deleted"), `closed-pr-preview-live:${pr}`).toEqual(true);
    }
    expect(s.openPreviews <= 1, "previews-cap").toEqual(true);
    const back = w.state.ownerDeleted.filter((id) => s.liveIds.includes(id));
    expect(back, "owner-deleted-preview-revived").toEqual([]);
  },
});
