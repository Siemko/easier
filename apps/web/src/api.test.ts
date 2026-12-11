import { afterEach, describe, expect, test } from "bun:test";
import { ApiError, apiRequest, configureApi, describeError, toApiError } from "./api.ts";
import { CONTROL_PLANE_URL } from "./apps.ts";
import { encodeBytes, encodeFile } from "./files.ts";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  configureApi({ onUnauthorized: () => {} });
});

function mockFetch(handler: (url: string, init: RequestInit) => Response) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
    handler(String(input), init ?? {})) as typeof fetch;
}

describe("api helper", () => {
  test("maps error bodies to ApiError", () => {
    const withMessage = toApiError(403, { error: "forbidden", message: "Only owners can share" });
    expect(withMessage).toBeInstanceOf(ApiError);
    expect(withMessage.status).toBe(403);
    expect(withMessage.code).toBe("forbidden");
    expect(withMessage.message).toBe("Only owners can share");

    const codeOnly = toApiError(404, { error: "app_not_found" });
    expect(codeOnly.code).toBe("app_not_found");
    expect(codeOnly.message).toBe("app_not_found");

    const empty = toApiError(500, {});
    expect(empty.code).toBe("http_500");
    expect(empty.message).toBe("Request failed (500)");
  });

  test("authenticates with the session cookie only (no token), returns JSON on 2xx (including 202)", async () => {
    let seen: { url: string; auth: string | null; credentials?: RequestCredentials } | null = null;
    mockFetch((url, init) => {
      seen = { url, auth: new Headers(init.headers).get("authorization"), credentials: init.credentials };
      return Response.json({ status: "approval_required" }, { status: 202 });
    });

    const data = await apiRequest<{ status: string }>("/v1/apps/x/shares", { method: "PUT", credentials: "omit" });
    expect(data.status).toBe("approval_required");
    expect(seen!).toEqual({ url: `${CONTROL_PLANE_URL}/v1/apps/x/shares`, auth: null, credentials: "include" });
  });

  test("throws ApiError on non-2xx and invokes the 401 handler", async () => {
    let loggedOut = 0;
    const codes: string[] = [];
    configureApi({
      onUnauthorized: (err) => {
        loggedOut++;
        codes.push(err.code);
      },
    });

    mockFetch(() => Response.json({ error: "token_expired", message: "Your session expired." }, { status: 401 }));
    const unauthorized = await apiRequest("/v1/me").catch((e: unknown) => e);
    expect(unauthorized).toBeInstanceOf(ApiError);
    expect((unauthorized as ApiError).status).toBe(401);
    expect(loggedOut).toBe(1);
    expect(codes).toEqual(["token_expired"]);

    mockFetch(() =>
      Response.json(
        { error: "secret_leak_detected", message: "Hardcoded secret detected", findings: [{ file: "a.js", line: 3 }] },
        { status: 422 },
      ),
    );
    const leak = await apiRequest("/v1/apps/x/deploy", { method: "POST" }).catch((e: unknown) => e);
    expect((leak as ApiError).code).toBe("secret_leak_detected");
    expect(describeError(leak)).toBe("Hardcoded secret detected (a.js:3)");
    expect(loggedOut).toBe(1);
  });
});

describe("file encoding", () => {
  test("keeps text as string and encodes binary as base64", async () => {
    expect(await encodeFile(new Blob(["<h1>Zażółć</h1>"]))).toBe("<h1>Zażółć</h1>");

    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);
    expect(await encodeFile(new Blob([png]))).toEqual({
      encoding: "base64",
      content: Buffer.from(png).toString("base64"),
    });

    const big = new Uint8Array(100_000).map((_, i) => i % 256);
    const encoded = encodeBytes(big);
    if (typeof encoded === "string") throw new Error("expected base64");
    expect(new Uint8Array(Buffer.from(encoded.content, "base64"))).toEqual(big);
  });
});
