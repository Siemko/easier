// A tear model of the per-account quota caps (active apps, public apps, PR previews) against the real store on
// SQLite. One owner with low limits (operator overrides) creates, deletes and shares apps while PRs of their apps open
// and close; after every step no cap may be exceeded. Run: bunx tear test src/store/quotas.tear.ts --runs 200
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { DomainError } from "../errors.ts";
import { ControlPlaneStore } from "./index.ts";
import type { UserRecord } from "./records.ts";

const PARENTS = ["a", "b", "c"] as const;
const PRS = [1, 2] as const;
const LIMITS = { active_apps: 2, public_apps: 1, previews: 1 } as const;
const REPO = "github:1";

type Act =
  | { op: "create"; slug: string }
  | { op: "delete"; slug: string }
  | { op: "share"; slug: string; visibility: "public" | "restricted" }
  | { op: "prOpen"; parent: string; pr: number }
  | { op: "prClose"; parent: string; pr: number };
type Reply = { ok: true; detail?: string } | { error: string };
interface AppRow {
  slug: string;
  state: string;
  visibility: string;
}
interface Snap {
  apps: AppRow[];
  usage: Record<string, { used: number; max: number }>;
}
interface World {
  store: ControlPlaneStore;
  dir: string;
  owner: UserRecord;
  /** PR events' `updated_at`: strictly increasing, like GitHub's. */
  tick: number;
}

const previewSlug = (parent: string, pr: number) => `pr-${pr}-${parent}`;

async function guarded(fn: () => Promise<string | void>): Promise<Reply> {
  try {
    const detail = await fn();
    return detail ? { ok: true, detail } : { ok: true };
  } catch (err) {
    if (err instanceof DomainError) return { error: err.code };
    throw err;
  }
}

async function act(w: World, a: Act): Promise<Reply> {
  const { store, owner } = w;
  switch (a.op) {
    case "create":
      return guarded(async () => {
        const r = await store.apps.createOrGet(owner, a.slug);
        return r.created ? "created" : `exists:${r.app.state}`;
      });
    case "delete":
      return guarded(async () => {
        const app = await store.apps.getBySlug(a.slug);
        if (!app) return "missing";
        await store.apps.delete(app.id, owner);
      });
    case "share":
      return guarded(async () => {
        const app = await store.apps.getBySlug(a.slug);
        if (!app) return "missing";
        await store.apps.updateSharing(app.id, owner, { visibility: a.visibility });
      });
    case "prOpen":
      return guarded(async () => {
        const parent = await store.apps.getBySlug(a.parent);
        if (!parent || parent.state === "deleted") return "no-parent";
        const key = { parentAppId: parent.id, repo: REPO, prNumber: a.pr };
        const ev = await store.prPreviews.record(key, owner, { action: "opened", at: ++w.tick });
        if (!ev.applied) return "stale";
        // The webhook queues the deploy; its work claims the preview (a separate transaction).
        const claim = await store.prPreviews.claim(key, owner, previewSlug(a.parent, a.pr), ev.generation);
        return claim.kind;
      });
    case "prClose":
      return guarded(async () => {
        const parent = await store.apps.getBySlug(a.parent);
        if (!parent) return "no-parent";
        const key = { parentAppId: parent.id, repo: REPO, prNumber: a.pr };
        const ev = await store.prPreviews.record(key, owner, { action: "closed", at: ++w.tick });
        return ev.applied ? "closed" : "stale";
      });
  }
}

const cp = host<World, Act, Reply, Snap>({
  async open() {
    const dir = mkdtempSync(join(tmpdir(), "easier-tear-quotas-"));
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
    const owner = await store.users.upsert("owner@acme.com");
    await store.quotas.setOverrides(owner.id, LIMITS, "tear", "model");
    await store.abuse.approvePublicSharing(owner.id, "tear", "model");
    return { store, dir, owner, tick: 0 };
  },
  act: (w, a) => act(w, a),
  async observe(w) {
    const apps = await w.store.db.all<AppRow>(
      "SELECT slug, state, visibility FROM apps WHERE owner_user_id = ? ORDER BY slug",
      w.owner.id,
    );
    const report = await w.store.quotas.usage(w.owner.id);
    const usage: Snap["usage"] = {};
    for (const l of report.limits) {
      if (l.name in LIMITS) usage[l.name] = { used: l.used, max: l.max };
    }
    return { apps, usage };
  },
  close(w) {
    rmSync(w.dir, { recursive: true, force: true });
  },
});

export default test<Act, Record<string, never>, { cp: typeof cp }>({
  id: "quota-caps",
  maxSteps: 14,
  concurrency: 2,
  hosts: { cp },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const live = (w.snapshots.cp?.apps ?? []).filter((a) => a.state !== "deleted").map((a) => a.slug);
    const out: Choice<Act>[] = [];
    for (const slug of PARENTS) out.push(choice<Act>({ op: "create", slug }));
    for (const slug of live) {
      out.push(choice<Act>({ op: "delete", slug }));
      out.push(choice<Act>({ op: "share", slug, visibility: "public" }, 2));
      out.push(choice<Act>({ op: "share", slug, visibility: "restricted" }));
    }
    for (const parent of PARENTS) {
      for (const pr of PRS) {
        out.push(choice<Act>({ op: "prOpen", parent, pr }, 2));
        out.push(choice<Act>({ op: "prClose", parent, pr }));
      }
    }
    return out;
  },
  act(w, a) {
    w.hosts.cp.send(a);
  },
  check(w) {
    const usage = w.snapshots.cp.usage;
    for (const name of Object.keys(LIMITS)) {
      const u = usage[name]!;
      expect(u.used <= u.max, `cap:${name}`).toEqual(true);
    }
  },
});
