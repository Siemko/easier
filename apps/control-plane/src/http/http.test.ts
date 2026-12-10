import { describe, expect, test } from "bun:test";
import { DomainError } from "../errors.ts";
import { readBody, readForm, readJson } from "./body.ts";
import { Router } from "./router.ts";

const ok = () => new Response("ok");

describe("Router", () => {
  const router = new Router<string>()
    .get("/v1/apps", "session", ok)
    .post("/v1/apps", "session", ok)
    .get("/v1/apps/:id/status", "session", ok)
    .patch("/v1/apps/:id", "session", ok)
    .delete("/v1/apps/:id", "session", ok)
    .get("/healthz", "public", ok);

  test("matches literals and decodes captures", () => {
    const m = router.match("GET", "/v1/apps/my%20app/status");
    expect(m.kind).toBe("found");
    if (m.kind === "found") {
      expect(m.route.pattern).toBe("/v1/apps/:id/status");
      expect(m.params).toEqual({ id: "my app" });
    }
  });

  test("captures match exactly one segment", () => {
    expect(router.match("GET", "/v1/apps/a/b/status").kind).toBe("not_found");
    expect(router.match("GET", "/v1/apps//status").kind).toBe("not_found");
  });

  test("reports allowed methods when only the method differs", () => {
    expect(router.match("PUT", "/v1/apps/x")).toEqual({ kind: "method_not_allowed", allow: ["PATCH", "DELETE"] });
  });

  test("HEAD is not implicitly served by GET routes; malformed escapes don't throw", () => {
    expect(router.match("HEAD", "/healthz")).toEqual({ kind: "method_not_allowed", allow: ["GET"] });
    expect(router.match("GET", "/v1/apps/%E0%A4%A/status").kind).toBe("not_found");
  });

  test("the most specific pattern wins regardless of registration order", () => {
    const r = new Router<string>().get("/v1/apps/:id", "session", ok).get("/v1/apps/new", "public", ok);
    const m = r.match("GET", "/v1/apps/new");
    expect(m.kind === "found" && m.route.pattern).toBe("/v1/apps/new");
    const other = r.match("GET", "/v1/apps/abc");
    expect(other.kind === "found" && other.params).toEqual({ id: "abc" });
  });

  test("rejects duplicate registrations", () => {
    expect(() => new Router().get("/a/:x", "public", ok).get("/a/:y", "public", ok)).toThrow(/Duplicate route/);
  });
});

function chunkedRequest(chunks: number, chunkBytes: number): Request {
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent++ >= chunks) return controller.close();
      controller.enqueue(new Uint8Array(chunkBytes).fill(97));
    },
  });
  return new Request("http://x/", { method: "POST", body, duplex: "half" } as RequestInit);
}

describe("body limits", () => {
  test("rejects oversized chunked bodies without trusting Content-Length", async () => {
    const err = await readBody(chunkedRequest(10, 1024), 4096).catch((e) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).status).toBe(413);
  });

  test("rejects early on a declared Content-Length over the limit", async () => {
    const req = new Request("http://x/", {
      method: "POST",
      body: "x".repeat(10),
      headers: { "content-length": "999999" },
    });
    await expect(readBody(req, 100)).rejects.toMatchObject({ code: "payload_too_large" });
  });

  test("reads bodies within the limit", async () => {
    expect((await readBody(chunkedRequest(3, 1024), 4096)).byteLength).toBe(3072);
  });

  test("readJson returns null for invalid or non-object JSON", async () => {
    const post = (body: string) => new Request("http://x/", { method: "POST", body });
    expect(await readJson(post('{"a":1}'))).toEqual({ a: 1 });
    expect(await readJson(post("[1]"))).toBeNull();
    expect(await readJson(post("{nope"))).toBeNull();
    expect(await readJson(post(""))).toBeNull();
  });

  test("readForm parses urlencoded bodies and returns null for garbage multipart", async () => {
    const form = await readForm(
      new Request("http://x/", {
        method: "POST",
        body: "email=a%40b.c",
        headers: { "content-type": "application/x-www-form-urlencoded" },
      }),
    );
    expect(form?.get("email")).toBe("a@b.c");
    const bad = await readForm(
      new Request("http://x/", {
        method: "POST",
        body: "garbage",
        headers: { "content-type": "multipart/form-data; boundary=nope" },
      }),
    );
    expect(bad).toBeNull();
  });
});
