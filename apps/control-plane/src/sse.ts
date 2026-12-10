import type { IapSnapshot, IapSyncEvent } from "@easier/schema";

interface Subscriber {
  readonly envId: string;
  readonly send: (event: string, data: unknown) => void;
}

export class IapSseHub {
  private readonly subscribers = new Set<Subscriber>();

  /**
   * Opens an SSE stream for `envId`. The subscriber is registered BEFORE the snapshot is loaded,
   * and events broadcast meanwhile are buffered and replayed after it, so none are lost.
   */
  subscribe(envId: string, loadSnapshot: () => Promise<IapSnapshot>, keepOpen = true): Response {
    const encoder = new TextEncoder();
    let sub: Subscriber | null = null;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

    const detach = () => {
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      if (sub) this.subscribers.delete(sub);
    };

    const stream = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        const write = (event: string, data: unknown) => {
          try {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            detach();
          }
        };

        let pending: Array<[string, unknown]> | null = [];
        if (keepOpen) {
          sub = {
            envId,
            send: (event, data) => (pending ? pending.push([event, data]) : write(event, data)),
          };
          this.subscribers.add(sub);
        }

        try {
          write("snapshot", await loadSnapshot());
        } catch (err) {
          detach();
          controller.error(err);
          return;
        }

        const buffered = pending;
        pending = null;
        for (const [event, data] of buffered) write(event, data);

        if (!keepOpen) {
          controller.close();
          return;
        }

        keepaliveTimer = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            detach();
          }
        }, 15_000);
      },
      cancel: detach,
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  }

  broadcast(event: IapSyncEvent, envId: string): void {
    for (const sub of this.subscribers) {
      if (sub.envId !== envId) continue;
      sub.send(event.type, event);
    }
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }
}
