// A tear model of anonymous wakes of one sleeping container app, through the dataplane wake route on the fake-ECS
// harness. A visitor's requests can reach the control plane at once (a page and its assets; the IAP caches an answer
// only once it has one), so wakes run in concurrent rounds. While the app sleeps, one wake is queued; the anonymous
// budgets should be charged for that one wake, not for every request that raced it.
// Run: bunx tear test src/container-wake.tear.ts --runs 100
import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { SLEEP_ROUTE_GRACE_MS } from "./container-runtime.ts";
import { containerHarness } from "./testing/fake-ecs.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const IAP = "arn:aws:ecs:eu-west-1:123456789012:task/easier-test-env/0000000000000000000000000000iap1";
const DATAPLANE = "http://localhost:4000/v1/dataplane/environments/test-env";

type Act = { op: "wake"; client: string } | { op: "cycle" };
type Reply = { status: number; state: string; reason?: string } | { cycled: string };
interface Snap {
  state: string;
  nextOp: string;
  /** This hour's anonymous wakes charged to the app, and to client c1. */
  appBudget: number;
  clientBudget: number;
}
type Harness = Awaited<ReturnType<typeof containerHarness>>;
interface World {
  h: Harness;
  cleanups: Array<() => void>;
  seq: number;
}

async function report(w: World, apps: Record<string, number>) {
  const lines = Object.fromEntries(
    Object.entries(apps).map(([id, ms]) => [id, { ms_since_last_request: ms, in_flight: 0 }]),
  );
  const res = await w.h.handle(
    new Request(`${DATAPLANE}/activity`, {
      method: "POST",
      body: JSON.stringify({ task_arn: IAP, seq: ++w.seq, bye: false, wake: 1, apps: lines }),
    }),
  );
  if (res.status !== 204) throw new Error(`activity report: ${res.status}`);
}

/** Puts the idle app to sleep through the real evaluator and lets the stop finish (capacity released). */
async function sleep(w: World) {
  const { h } = w;
  h.clock.now += 61 * MINUTE;
  await report(w, { [h.appId]: 61 * MINUTE });
  await h.runtime.sleep.tick();
  h.clock.now += 30_000;
  await report(w, {});
  await h.runtime.sleep.tick();
  h.clock.now += SLEEP_ROUTE_GRACE_MS;
  await h.settle();
  await h.afterGrace();
}

async function budget(h: Harness, key: string): Promise<number> {
  const window = Math.floor(h.clock.now / HOUR) * HOUR;
  const row = await h.store.db.get<{ window_start: number | string; count: number | string }>(
    "SELECT window_start, count FROM wake_budget WHERE key = ?",
    key,
  );
  return row && Number(row.window_start) === window ? Number(row.count) : 0;
}

const cp = host<World, Act, Reply, Snap>({
  async open() {
    const cleanups: Array<() => void> = [];
    const h = await containerHarness({ allowlist: "*", sleep: "enabled", cleanups });
    const w: World = { h, cleanups, seq: 0 };
    await h.deployLive();
    // The IAP registers (a one-shot stream, read to its end).
    h.ecs.iapTasks.set(IAP, "RUNNING");
    const res = await h.handle(new Request(`${DATAPLANE}/stream?oneshot=1`, { headers: { "X-Easier-Iap-Task": IAP } }));
    await res.text();
    await sleep(w);
    return w;
  },
  async act(w, a) {
    if (a.op === "cycle") {
      // The queued wake (if any) runs, then the app goes back to sleep.
      await w.h.settle();
      await sleep(w);
      return { cycled: (await w.h.service()).state };
    }
    const res = await w.h.handle(
      new Request(`${DATAPLANE}/apps/${w.h.appId}/wake`, {
        method: "POST",
        body: JSON.stringify({ trigger: "request", anonymous: true, client: a.client }),
      }),
    );
    const body = (await res.json()) as { state: string; reason?: string };
    return { status: res.status, state: body.state, ...(body.reason ? { reason: body.reason } : {}) };
  },
  async observe(w) {
    const row = await w.h.service();
    return {
      state: row.state,
      nextOp: row.next_op_kind,
      appBudget: await budget(w.h, `app:${w.h.appId}`),
      clientBudget: await budget(w.h, "client:test-env:c1"),
    };
  },
  close(w) {
    for (const fn of w.cleanups.splice(0)) fn();
  },
});

export default test<Act, Record<string, never>, { cp: typeof cp }>({
  id: "anonymous-wake-budget",
  maxSteps: 8,
  concurrency: 3,
  hosts: { cp },
  state: () => ({}),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "wake", client: "c1" }, 3),
      choice<Act>({ op: "wake", client: "c1" }, 3),
      choice<Act>({ op: "cycle" }),
    ];
  },
  act(w, a) {
    w.hosts.cp.send(a);
  },
  check(w) {
    // Each sleep period lasts over an hour of the fake clock, so one hour window holds at most one queued wake.
    const s = w.snapshots.cp;
    expect(s.appBudget <= 1, "app-budget-charged-once-per-wake").toEqual(true);
    expect(s.clientBudget <= 1, "client-budget-charged-once-per-wake").toEqual(true);
  },
});
