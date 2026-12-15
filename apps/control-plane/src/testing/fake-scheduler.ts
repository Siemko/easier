import type { CronQueue, CronSchedulerAws, QueueMessage, ScheduleDefinition } from "../cron-scheduler.ts";

/**
 * A model of EventBridge Scheduler (one schedule group) and the two SQS queues the scheduler reads, for tests: nothing
 * fires by itself; `fire(name, at)` is a firing at `at`, which sends the schedule's input (its `<aws.scheduler.…>`
 * placeholders filled in, as Scheduler does) to the runs queue, or with `undeliverable` to the dead-letter queue.
 * Received messages stay in flight (invisible) until deleted, or `redeliver()` makes them visible again (a visibility
 * timeout passing).
 */
interface Queued {
  readonly id: number;
  readonly body: string;
  readonly attributes?: Readonly<Record<string, string>>;
}

export class FakeScheduler implements CronSchedulerAws {
  readonly schedules = new Map<string, ScheduleDefinition>();
  /** Every mutation, in order (e.g. "put app_1.abc cron(0 9 * * ? *) Europe/Warsaw", "delete app_1.abc"). */
  readonly calls: string[] = [];
  /** Fails the next N calls of an operation ("put", "delete", "list", "receive"). */
  readonly failNext = new Map<string, number>();
  private readonly queues: Record<CronQueue, Array<Queued>> = { runs: [], dead: [] };
  private readonly inFlight: Record<CronQueue, Map<string, Queued>> = {
    runs: new Map(),
    dead: new Map(),
  };
  private seq = 0;
  /** Receives wait for this long at most (tests keep it short; SQS waits up to `waitSeconds`). */
  maxWaitMs = 20;

  private maybeFail(op: string): void {
    const n = this.failNext.get(op) ?? 0;
    if (n <= 0) return;
    this.failNext.set(op, n - 1);
    throw new Error(`${op} failed (injected)`);
  }

  async putSchedule(definition: ScheduleDefinition, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.maybeFail("put");
    this.schedules.set(definition.name, definition);
    this.calls.push(`put ${definition.name} ${definition.expression} ${definition.timezone}`);
  }

  async deleteSchedule(name: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.maybeFail("delete");
    this.schedules.delete(name);
    this.calls.push(`delete ${name}`);
  }

  async listSchedules(signal: AbortSignal): Promise<readonly string[]> {
    signal.throwIfAborted();
    this.maybeFail("list");
    return [...this.schedules.keys()];
  }

  /** A firing of the schedule at `at` (as Scheduler would send it); throws for a schedule that doesn't exist. */
  fire(
    name: string,
    at: Date,
    options: { readonly undeliverable?: boolean; readonly attributes?: Readonly<Record<string, string>> } = {},
  ): void {
    const schedule = this.schedules.get(name);
    if (!schedule) throw new Error(`no schedule ${name}`);
    const body = schedule.input
      .replaceAll("<aws.scheduler.scheduled-time>", at.toISOString().replace(/\.\d{3}Z$/, "Z"))
      .replaceAll("<aws.scheduler.execution-id>", `exec-${++this.seq}`)
      .replaceAll("<aws.scheduler.attempt-number>", "1");
    this.send(options.undeliverable ? "dead" : "runs", body, options.attributes);
  }

  /** Puts a raw message on a queue (a forged one, or SQS delivering the same firing twice). */
  send(queue: CronQueue, body: string, attributes?: Readonly<Record<string, string>>): void {
    this.queues[queue].push({ id: ++this.seq, body, ...(attributes ? { attributes } : {}) });
  }

  /** Messages visible on the queue, and received but not deleted. */
  depth(queue: CronQueue): { readonly visible: number; readonly inFlight: number } {
    return { visible: this.queues[queue].length, inFlight: this.inFlight[queue].size };
  }

  /** In-flight messages become visible again (their visibility timeout passed without a delete). */
  redeliver(queue: CronQueue = "runs"): void {
    for (const m of this.inFlight[queue].values()) this.queues[queue].push(m);
    this.inFlight[queue].clear();
  }

  async receive(
    queue: CronQueue,
    max: number,
    waitSeconds: number,
    signal: AbortSignal,
  ): Promise<readonly QueueMessage[]> {
    signal.throwIfAborted();
    this.maybeFail("receive");
    const deadline = Date.now() + Math.min(waitSeconds * 1000, this.maxWaitMs);
    while (this.queues[queue].length === 0 && Date.now() < deadline) {
      await Bun.sleep(2);
      signal.throwIfAborted();
    }
    const taken = this.queues[queue].splice(0, Math.max(1, Math.min(10, max)));
    return taken.map((m) => {
      const receiptHandle = `rh-${m.id}-${++this.seq}`;
      this.inFlight[queue].set(receiptHandle, m);
      return { body: m.body, receiptHandle, ...(m.attributes ? { attributes: m.attributes } : {}) };
    });
  }

  async deleteMessage(queue: CronQueue, receiptHandle: string): Promise<void> {
    this.inFlight[queue].delete(receiptHandle);
  }
}
