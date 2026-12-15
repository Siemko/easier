// A tear model of container capacity slots: one owner's three database apps (a per-owner ceiling of 2) are woken,
// deployed, paused, resumed, made always on and put to sleep through the real routes and runtime loop on the
// fake-ECS harness, two requests at a time. After every step the owner holds at most 2 slots, and every app with a
// task ECS hasn't stopped holds one (else the cap undercounts what runs).
// Run: bunx tear test src/container-capacity.tear.ts --runs 100
import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { SLEEP_ROUTE_GRACE_MS } from "./container-runtime.ts";
import { containerHarness } from "./testing/fake-ecs.ts";

const MINUTE = 60_000;
const IAP = "arn:aws:ecs:eu-west-1:123456789012:task/easier-test-env/0000000000000000000000000000iap1";
const DATAPLANE = "http://localhost:4000/v1/dataplane/environments/test-env";
const APPS = ["a", "b", "c"] as const;
const PER_OWNER = 2;

type AppKey = (typeof APPS)[number];
type Act =
  | { op: "wake"; app: AppKey }
  | { op: "deploy"; app: AppKey; build: "SUCCEEDED" | "FAILED" }
  | { op: "delete"; app: AppKey }
  | { op: "quarantine"; app: AppKey }
  | { op: "resume"; app: AppKey }
  | { op: "alwaysOn"; app: AppKey; on: boolean }
  | { op: "sleep" }
  | { op: "drain" }
  | { op: "rounds" };
type Reply = { status?: number; detail?: string; leaked?: string[] };
interface AppSnap {
  state: string;
  container: string;
  reserved: boolean;
  /** Tasks ECS hasn't stopped (pending, running or stopping). */
  liveTasks: number;
  alwaysOn: boolean;
  nextOp: string;
  buildInFlight: boolean;
  phase: string;
}
interface Snap {
  apps: Record<string, AppSnap>;
  reserved: number;
}
type Harness = Awaited<ReturnType<typeof containerHarness>>;
interface World {
  h: Harness;
  cleanups: Array<() => void>;
  ids: Record<AppKey, string>;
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

/** Every app idle for over an hour: the sleep evaluator puts the ones that may sleep to sleep. */
async function sleepIdle(w: World) {
  const { h } = w;
  h.clock.now += 61 * MINUTE;
  await report(w, Object.fromEntries(Object.values(w.ids).map((id) => [id, 61 * MINUTE])));
  await h.runtime.sleep.tick();
  h.clock.now += 30_000;
  await report(w, {});
  await h.runtime.sleep.tick();
  h.clock.now += SLEEP_ROUTE_GRACE_MS;
  await h.rounds(3);
}

async function appFacts(w: World): Promise<Record<string, AppSnap>> {
  const { h } = w;
  const apps: Record<string, AppSnap> = {};
  for (const key of APPS) {
    const id = w.ids[key];
    const app = (await h.store.apps.getById(id))!;
    const row = await h.store.containerServices.get(id);
    const tasks = h.ecs.tasks.get(await h.runtime.serviceName(app)) ?? [];
    apps[key] = {
      state: app.state,
      container: row?.state ?? "",
      reserved: Number(row?.capacity_reserved ?? 0) === 1,
      liveTasks: tasks.filter((t) => t.lastStatus !== "STOPPED").length,
      alwaysOn: app.always_on === 1,
      nextOp: row?.next_op_kind ?? "",
      buildInFlight: await h.store.containerServices.hasBuildInFlight(id),
      phase: row?.phase ?? "",
    };
  }
  return apps;
}

async function status(res: Response): Promise<Reply> {
  const body = (await res.json().catch(() => ({}))) as { error?: string; state?: string; reason?: string };
  return { status: res.status, detail: body.error ?? body.reason ?? body.state };
}

const cp = host<World, Act, Reply, Snap>({
  async open() {
    const cleanups: Array<() => void> = [];
    const h = await containerHarness({ allowlist: "*", sleep: "enabled", perOwner: PER_OWNER, cleanups });
    // Always on is part of the model: an operator's plan keeps up to 10 apps always on (Free keeps none).
    await h.store.quotas.setPlan((await h.alice()).id, "internal", "ops@easier.test", "capacity model");
    h.ecs.iapTasks.set(IAP, "RUNNING");
    await (await h.handle(new Request(`${DATAPLANE}/stream?oneshot=1`, { headers: { "X-Easier-Iap-Task": IAP } }))).text();
    const ids = { a: h.appId, b: await h.createApp(h.api, "app-b"), c: await h.createApp(h.api, "app-c") };
    const w: World = { h, cleanups, ids, seq: 0 };
    // Two live at once at most: deploy two, let them sleep, then the third.
    await h.deployLive(undefined, ids.a);
    await h.deployLive(undefined, ids.b);
    await sleepIdle(w);
    await h.deployLive(undefined, ids.c);
    await sleepIdle(w);
    return w;
  },
  async act(w, a) {
    const { h } = w;
    switch (a.op) {
      case "wake":
        return status(
          await h.handle(
            new Request(`${DATAPLANE}/apps/${w.ids[a.app]}/wake`, {
              method: "POST",
              body: JSON.stringify({ trigger: "request", anonymous: false, client: "" }),
            }),
          ),
        );
      case "deploy": {
        const { res, body } = await h.deploy(undefined, w.ids[a.app]);
        if (res.status === 202) h.builder.finish(body["release"].id, a.build);
        return { status: res.status, detail: body["error"] };
      }
      case "delete":
        return status(await h.api("DELETE", `/v1/apps/${w.ids[a.app]}`));
      case "quarantine":
      case "resume":
        return status(await h.api("POST", `/v1/apps/${w.ids[a.app]}/${a.op}`));
      case "alwaysOn":
        return status(await h.api("PUT", `/v1/apps/${w.ids[a.app]}/always-on`, { always_on: a.on }));
      case "sleep":
        await sleepIdle(w);
        return {};
      case "drain": {
        // Time passes: idle checks (backing off up to 10 minutes) come round, twice.
        for (let i = 0; i < 2; i++) {
          h.clock.now += 11 * MINUTE;
          await h.rounds(2);
        }
        // Not wanted (stopped, no task left, nothing queued or building, not kept awake): its slot is given back.
        const facts = await appFacts(w);
        const leaked = APPS.filter((key) => {
          const f = facts[key]!;
          const unwanted =
            f.phase === "idle" &&
            f.liveTasks === 0 &&
            !f.nextOp &&
            !f.buildInFlight &&
            !(f.alwaysOn && f.state === "active");
          return f.reserved && unwanted;
        });
        return { leaked };
      }
      case "rounds":
        await h.rounds(2);
        return {};
    }
  },
  async observe(w) {
    const apps = await appFacts(w);
    return { apps, reserved: Object.values(apps).filter((a) => a.reserved).length };
  },
  close(w) {
    for (const fn of w.cleanups.splice(0)) fn();
  },
});

export default test<Act, Record<string, never>, { cp: typeof cp }>({
  id: "container-capacity",
  maxSteps: 12,
  concurrency: 2,
  hosts: { cp },
  state: () => ({}),
  choices(): Choice<Act>[] {
    const out: Choice<Act>[] = [
      choice<Act>({ op: "sleep" }),
      choice<Act>({ op: "drain" }),
      choice<Act>({ op: "rounds" }, 3),
    ];
    for (const app of APPS) {
      out.push(choice<Act>({ op: "wake", app }, 2));
      out.push(choice<Act>({ op: "deploy", app, build: "SUCCEEDED" }));
      out.push(choice<Act>({ op: "deploy", app, build: "FAILED" }));
      out.push(choice<Act>({ op: "delete", app }));
      out.push(choice<Act>({ op: "quarantine", app }));
      out.push(choice<Act>({ op: "resume", app }));
      out.push(choice<Act>({ op: "alwaysOn", app, on: true }));
      out.push(choice<Act>({ op: "alwaysOn", app, on: false }));
    }
    return out;
  },
  act(w, a) {
    w.hosts.cp.send(a);
  },
  reply(w, sent, reply) {
    if (sent.action.op === "drain") expect((reply as Reply).leaked ?? [], "slot-given-back").toEqual([]);
  },
  check(w) {
    const s = w.snapshots.cp;
    expect(s.reserved <= PER_OWNER, "owner-cap").toEqual(true);
    for (const key of APPS) {
      const app = s.apps[key]!;
      expect(app.liveTasks === 0 || app.reserved, `running-without-slot:${key}`).toEqual(true);
    }
  },
});
