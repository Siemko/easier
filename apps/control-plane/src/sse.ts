import type { IapSnapshot, IapSyncEvent } from "@easier/schema";

interface Subscriber {
  readonly envId: string;
  readonly send: (event: string, data: unknown) => void;
}

export class IapSseHub {
  private readonly subscribers = new Set<Subscriber>();

  subscribe(envId: string, initialSnapshot: IapSnapshot, keepOpen = true): Response {
    const encoder = new TextEncoder();
    let sub: Subscriber | null = null;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const send = (event: string, data: unknown) => {
          const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
          try {
            controller.enqueue(encoder.encode(payload));
          } catch {
            if (sub) this.subscribers.delete(sub);
          }
        };

        send("snapshot", initialSnapshot);

        if (!keepOpen) {
          controller.close();
          return;
        }

        sub = { envId, send };
        this.subscribers.add(sub);

        keepaliveTimer = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            if (keepaliveTimer) clearInterval(keepaliveTimer);
            if (sub) this.subscribers.delete(sub);
          }
        }, 15_000);
      },
      cancel: () => {
        if (keepaliveTimer) clearInterval(keepaliveTimer);
        if (sub) this.subscribers.delete(sub);
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  }

  broadcast(event: IapSyncEvent | { readonly type: "connector.upsert"; readonly connector: unknown }, envId: string): void {
    for (const sub of this.subscribers) {
      if (sub.envId !== envId) continue;
      sub.send(event.type, event);
    }
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }
}
