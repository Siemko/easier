import { describe, expect, test } from "bun:test";
import { handleControlPlaneRequest } from "./index.ts";

describe("@easier/control-plane", () => {
  test("GET /healthz returns ok", async () => {
    const res = handleControlPlaneRequest(new Request("http://localhost:4000/healthz"));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; service: string };
    expect(json.ok).toBe(true);
    expect(json.service).toBe("easier-control-plane");
  });

  test("SSE dataplane stream returns event-stream", async () => {
    const res = handleControlPlaneRequest(
      new Request("http://localhost:4000/v1/dataplane/environments/env_01/stream"),
    );
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    const text = await res.text();
    expect(text).toContain("event: snapshot");
  });
});
