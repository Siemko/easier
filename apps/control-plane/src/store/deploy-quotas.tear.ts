// A tear model of the deploy quotas (deploys per day, storage, build minutes per month) against the real store on
// SQLite, on tear's virtual clock (`Date` in the app reads it). One owner with low limits deploys static and server
// releases into two apps, two requests at a time (a server deploy starts its build in the request, as deploy.ts does);
// builds finish or fail as separate steps, and time moves on between requests (minutes, hours, days, to just before
// the month ends). Time only moves while every build stays within its
// 10-minute reservation (a longer build may go over: the documented exception). After every step no limit is
// exceeded, and static deploys are never refused for build minutes. Run: bunx tear test src/store/deploy-quotas.tear.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choice, expect, host, test, type Choice, type HostCtx } from "@anomaly/tear/mbt";
import { DomainError } from "../errors.ts";
import { ControlPlaneStore } from "./index.ts";
import { BUILD_RESERVATION_MINUTES } from "./quotas.ts";
import type { AppRecord, UserRecord } from "./records.ts";

const MINUTE = 60_000;
const RESERVATION_MS = BUILD_RESERVATION_MINUTES * MINUTE;
const LIMITS = { deploys_per_day: 5, storage_bytes: 2_000, build_minutes_per_month: 25 } as const;
const APPS = ["a", "b"] as const;

type Kind = "static-small" | "static-big" | "server";
type Advance = "1m" | "5m" | "1h" | "1d" | "month-end";
type Act =
  | { op: "deploy"; app: (typeof APPS)[number]; kind: Kind }
  | { op: "buildEnd"; outcome: "ready" | "failed" }
  | { op: "advance"; by: Advance };
type Reply = { ok: true; detail?: string } | { error: string; limit?: string };
interface InFlight {
  releaseId: string;
  /** When its build started counting. */
  since: number;
}
interface Snap {
  now: string;
  nowMs: number;
  usage: Record<string, { used: number; max: number }>;
  inFlight: InFlight[];
}
interface World {
  store: ControlPlaneStore;
  dir: string;
  owner: UserRecord;
  apps: Record<string, AppRecord>;
  /** Server releases building, oldest first, until their build ends. */
  inFlight: InFlight[];
}

function filesOf(kind: Kind): Record<string, Uint8Array> {
  const bytes = (n: number) => new TextEncoder().encode("x".repeat(n));
  if (kind === "server") return { "server.ts": bytes(50) };
  return { "index.html": bytes(kind === "static-big" ? 600 : 100) };
}

function advanceMs(by: Advance, now: number): number {
  switch (by) {
    case "1m":
      return MINUTE;
    case "5m":
      return 5 * MINUTE;
    case "1h":
      return 60 * MINUTE;
    case "1d":
      return 24 * 60 * MINUTE;
    case "month-end": {
      const d = new Date(now);
      const target = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - 5 * MINUTE;
      return Math.max(0, target - now);
    }
  }
}

async function act(w: World, a: Act, ctx: HostCtx): Promise<Reply> {
  const { store } = w;
  try {
    switch (a.op) {
      case "deploy": {
        const release = await store.releases.create(w.apps[a.app]!, w.owner, filesOf(a.kind), { actorType: "human" });
        if (a.kind !== "server") return { ok: true };
        // The same request starts its build (LambdaRuntime.startBuild): the build row, then CodeBuild accepts it.
        w.inFlight.push({ releaseId: release.id, since: Date.now() });
        await store.builds.create(release.app_id, release.id);
        const { started } = await store.builds.markBuilding(release, `cb-${release.id}`);
        return { ok: true, detail: started ? "building" : "not-started" };
      }
      case "buildEnd": {
        const next = w.inFlight[0];
        if (!next) return { ok: true, detail: "none" };
        w.inFlight.splice(w.inFlight.indexOf(next), 1);
        const done =
          a.outcome === "ready"
            ? await store.builds.markImageReady(next.releaseId, "image:tag")
            : await store.builds.markFailed(next.releaseId, ["queued", "building"], "failed");
        return { ok: true, detail: done ? a.outcome : "superseded" };
      }
      case "advance":
        await ctx.clock!.advanceMs(advanceMs(a.by, Date.now()));
        return { ok: true };
    }
  } catch (err) {
    if (err instanceof DomainError) {
      const limit = (err.details as { limit?: string } | undefined)?.limit;
      return limit ? { error: err.code, limit } : { error: err.code };
    }
    throw err;
  }
}

const cp = host<World, Act, Reply, Snap>({
  clock: "virtual",
  async open() {
    const dir = mkdtempSync(join(tmpdir(), "easier-tear-deploys-"));
    const store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage") });
    const owner = await store.users.upsert("owner@acme.com");
    await store.quotas.setOverrides(owner.id, LIMITS, "tear", "model");
    const apps: Record<string, AppRecord> = {};
    for (const key of APPS) apps[key] = (await store.apps.createOrGet(owner, `app-${key}`)).app;
    return { store, dir, owner, apps, inFlight: [] };
  },
  act: (w, a, ctx) => act(w, a, ctx),
  // Time passes between requests, never during one: a round's clock move goes first, then its requests overlap. Only
  // one move per round (each was offered alone: two together could take a build past its reservation).
  async round(w, actions, ctx) {
    const replies: Reply[] = new Array(actions.length);
    let moved = false;
    for (const [i, a] of actions.entries()) {
      if (a.op !== "advance") continue;
      replies[i] = moved ? { ok: true, detail: "skipped" } : await act(w, a, ctx);
      moved = true;
    }
    await Promise.all(actions.map(async (a, i) => (a.op === "advance" ? undefined : (replies[i] = await act(w, a, ctx)))));
    return replies;
  },
  async observe(w) {
    const report = await w.store.quotas.usage(w.owner.id);
    const usage: Snap["usage"] = {};
    for (const l of report.limits) {
      if (l.name in LIMITS) usage[l.name] = { used: l.used, max: l.max };
    }
    return { now: new Date().toISOString(), nowMs: Date.now(), usage, inFlight: w.inFlight.map((f) => ({ ...f })) };
  },
  close(w) {
    rmSync(w.dir, { recursive: true, force: true });
  },
});

export default test<Act, Record<string, never>, { cp: typeof cp }>({
  id: "deploy-quotas",
  maxSteps: 16,
  concurrency: 2,
  hosts: { cp },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.cp;
    const out: Choice<Act>[] = [];
    for (const app of APPS) {
      out.push(choice<Act>({ op: "deploy", app, kind: "static-small" }));
      out.push(choice<Act>({ op: "deploy", app, kind: "static-big" }));
      out.push(choice<Act>({ op: "deploy", app, kind: "server" }, 2));
    }
    const inFlight = snap?.inFlight ?? [];
    if (inFlight.length > 0) {
      out.push(choice<Act>({ op: "buildEnd", outcome: "ready" }, 2));
      out.push(choice<Act>({ op: "buildEnd", outcome: "failed" }));
    }
    // Time moves only while every build stays within its 10-minute reservation.
    const now = snap?.nowMs ?? 0;
    const fits = (ms: number) => inFlight.every((f) => now + ms - f.since <= RESERVATION_MS);
    for (const by of ["1m", "5m", "1h", "1d", "month-end"] as const) {
      if (fits(advanceMs(by, now))) out.push(choice<Act>({ op: "advance", by }, by === "month-end" ? 1 : 2));
    }
    return out;
  },
  act(w, a) {
    w.hosts.cp.send(a);
  },
  reply(w, sent, reply) {
    const r = reply as Reply;
    if (sent.action.op === "deploy" && sent.action.kind !== "server" && "error" in r) {
      expect(r.limit !== "build_minutes_per_month", "static-deploy-refused-for-build-minutes").toEqual(true);
    }
  },
  check(w) {
    const usage = w.snapshots.cp.usage;
    for (const name of Object.keys(LIMITS)) {
      const u = usage[name]!;
      expect(u.used <= u.max, `cap:${name}`).toEqual(true);
    }
  },
});
