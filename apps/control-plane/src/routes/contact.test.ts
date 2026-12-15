import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EmailRejectedError, type Email } from "../mailer.ts";
import { createControlPlaneHandler } from "../server.ts";
import { IapSseHub } from "../sse.ts";
import { ControlPlaneStore } from "../store/index.ts";

const BASE = "http://localhost:4000";
const WEB = "http://localhost:3000";
const RECIPIENT = "partners@easier.test";
const PATH = "/v1/contact/design-partner";

let dir: string;
let store: ControlPlaneStore;
let sent: Email[] = [];
let failNext: Error | null = null;
let ipCounter = 0;

/** A fresh handler (fresh rate limits) whose emails land in `sent`, or throw `failNext`. */
const handler = (
  limits = { perAddress: 5, global: 30, windowMs: 60 * 60_000 },
  provider: "ses" | null = "ses",
) =>
  createControlPlaneHandler(store, new IapSseHub(store.db), {
    iapPort: 8080,
    webOrigin: WEB,
    designPartnerRateLimits: limits,
    emailSender: async (msg) => {
      if (failNext) {
        const err = failNext;
        failNext = null;
        throw err;
      }
      sent.push(msg);
      return provider;
    },
  });

const valid = {
  name: "Ada Lovelace",
  email: "Ada@Example.test",
  company: "Analytical Engines",
  team_size: "11-50",
  message: "Internal dashboards for the finance team.\nAnd a vacation planner.",
};

/** A submission from a new address unless `ip` is given (the ALB appends the client's to X-Forwarded-For). */
function post(
  handle: (req: Request) => Promise<Response>,
  body: unknown,
  options: { ip?: string; origin?: string | null; forwardedFor?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Forwarded-For": options.forwardedFor ?? `198.51.100.${options.ip ?? String(++ipCounter % 250)}`,
  };
  if (options.origin !== null) headers["Origin"] = options.origin ?? WEB;
  return handle(
    new Request(`${BASE}${PATH}`, {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "easier-contact-routes-"));
  store = await ControlPlaneStore.open({ dbPath: ":memory:", storageDir: join(dir, "storage"), appDomain: "localhost" });
});

afterAll(() => {
  delete process.env["EASIER_CONTACT_EMAIL"];
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  process.env["EASIER_CONTACT_EMAIL"] = RECIPIENT;
});

afterEach(() => {
  sent = [];
  failNext = null;
});

describe("POST /v1/contact/design-partner", () => {
  test("a valid submission sends one email to the configured address, replies going to the visitor", async () => {
    const res = await post(handler(), valid);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    // The web app reads the answer cross-origin, like the magic-link request.
    expect(res.headers.get("access-control-allow-origin")).toBe(WEB);
    expect(sent).toHaveLength(1);
    const [email] = sent;
    expect(email!.to).toEqual([RECIPIENT]);
    expect(email!.replyTo).toEqual(["ada@example.test"]);
    expect(email!.subject).toBe("Design partner: Analytical Engines");
    for (const part of [email!.text, email!.html]) {
      for (const value of ["Ada Lovelace", "ada@example.test", "Analytical Engines", "11-50", "Internal dashboards"]) {
        expect(part).toContain(value);
      }
    }
  });

  test("every field is escaped in the HTML, and the subject stays one line", async () => {
    const res = await post(handler(), {
      ...valid,
      name: `<img src=x onerror="alert(1)">`,
      company: "Evil & Co\r\nBcc: victim@example.test",
      message: "<script>alert('x')</script>",
    });
    expect(res.status).toBe(200);
    const [email] = sent;
    expect(email!.html).not.toContain("<img");
    expect(email!.html).not.toContain("<script>");
    expect(email!.html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(email!.html).toContain("&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;");
    expect(email!.html).toContain("Evil &amp; Co");
    expect(email!.subject).toBe("Design partner: Evil & Co Bcc: victim@example.test");
    expect(email!.subject).not.toMatch(/[\r\n]/);
  });

  test("a filled-in honeypot looks like success but sends nothing, and logs a count line without what was sent", async () => {
    const logs = spyOn(console, "log").mockImplementation(() => {});
    try {
      const res = await post(handler(), { ...valid, hp_contact_url: "https://spam.example.test" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(sent).toHaveLength(0);
      const logged = logs.mock.calls.flat().join(" ");
      expect(logged).toContain("[contact] design-partner honeypot hit");
      for (const value of ["spam.example.test", "Ada", "Analytical", "198.51.100"]) expect(logged).not.toContain(value);
      // The old field name is just an unknown field now: browsers' autofill may fill "website", so it means nothing.
      expect((await post(handler(), { ...valid, website: "https://example.test" })).status).toBe(200);
      expect(sent).toHaveLength(1);
    } finally {
      logs.mockRestore();
    }
  });

  test("a hostile email can't add a display name or a second address to Reply-To", async () => {
    const handle = handler();
    for (const email of [
      '"CEO"<x@evil.com>',
      "CEO <x@evil.com>",
      "x@evil.com, ceo@example.test",
      "x@evil.com;ceo@example.test",
      "x@evil.com\r\nBcc: ceo@example.test",
      "<x@evil.com>",
    ]) {
      const res = await post(handle, { ...valid, email });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { field: string }).field).toBe("email");
    }
    expect(sent).toHaveLength(0);
  });

  test("a body over the JSON limit is refused with 413 before it's parsed", async () => {
    const res = await post(handler(), { ...valid, message: "m".repeat(1024 * 1024 + 1) });
    expect(res.status).toBe(413);
    expect(sent).toHaveLength(0);
  });

  test("the local no-provider path logs neither the subject nor the company", async () => {
    const logs = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect((await post(handler(undefined, null), valid)).status).toBe(200);
      const logged = logs.mock.calls.flat().join(" ");
      expect(logged).toContain("no email provider configured");
      for (const value of ["Analytical Engines", "Design partner:", "Ada"]) expect(logged).not.toContain(value);
    } finally {
      logs.mockRestore();
    }
  });

  test("invalid input is refused with the field and a message for people", async () => {
    const handle = handler();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...valid, name: "   " }, "name"],
      [{ ...valid, name: "x".repeat(101) }, "name"],
      [{ ...valid, email: "not-an-email" }, "email"],
      [{ ...valid, email: "a@b" }, "email"],
      [{ ...valid, email: `${"a".repeat(250)}@example.test` }, "email"],
      [{ ...valid, company: "" }, "company"],
      [{ ...valid, company: "c".repeat(121) }, "company"],
      [{ ...valid, team_size: "a million" }, "team_size"],
      [{ ...valid, team_size: undefined }, "team_size"],
      [{ ...valid, message: "" }, "message"],
      [{ ...valid, message: "m".repeat(2001) }, "message"],
      [{ ...valid, name: 42 }, "name"],
    ];
    for (const [body, field] of cases) {
      const res = await post(handle, body);
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error: string; field: string; message: string };
      expect(json.error).toBe("invalid_field");
      expect(json.field).toBe(field);
      expect(json.message.length).toBeGreaterThan(0);
    }
    const notJson = await post(handle, "name=Ada");
    expect(notJson.status).toBe(400);
    expect(((await notJson.json()) as { error: string }).error).toBe("invalid_json");
    expect(sent).toHaveLength(0);
  });

  test("other sites' pages may not post it; callers without an Origin may", async () => {
    const handle = handler();
    const foreign = await post(handle, valid, { origin: "https://evil.example.test" });
    expect(foreign.status).toBe(403);
    expect(((await foreign.json()) as { error: string }).error).toBe("forbidden_origin");
    expect(sent).toHaveLength(0);
    expect((await post(handle, valid, { origin: null })).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  test("with no recipient configured the form is off: 503, nothing sent", async () => {
    for (const value of ["", "  ", "not-an-address"]) {
      process.env["EASIER_CONTACT_EMAIL"] = value;
      const res = await post(handler(), valid);
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: string }).error).toBe("contact_unavailable");
    }
    delete process.env["EASIER_CONTACT_EMAIL"];
    expect((await post(handler(), valid)).status).toBe(503);
    expect(sent).toHaveLength(0);
  });

  test("several recipients, comma-separated, all get it", async () => {
    process.env["EASIER_CONTACT_EMAIL"] = `${RECIPIENT}, second@easier.test`;
    expect((await post(handler(), valid)).status).toBe(200);
    expect(sent[0]!.to).toEqual([RECIPIENT, "second@easier.test"]);
  });

  test("a failed send is an error the visitor can retry, logged without the message", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const handle = handler();
      failNext = new EmailRejectedError(
        "ses",
        400,
        "MessageRejected: Email address is not verified. ada@example.test, Design partner: Analytical Engines",
        "MessageRejected",
      );
      const res = await post(handle, valid, { ip: "7" });
      expect(res.status).toBe(502);
      const json = (await res.json()) as { error: string; message: string };
      expect(json.error).toBe("send_failed");
      expect(json.message).toContain("Try again");
      const logged = errors.mock.calls.flat().join(" ");
      // The error's name, code and status; never its message, which can echo the addresses and the subject.
      expect(logged).toContain("EmailRejectedError provider=ses code=MessageRejected status=400");
      for (const secret of ["not verified", "Internal dashboards", "Ada Lovelace", "ada@example.test", "Analytical"]) {
        expect(logged).not.toContain(secret);
      }
      // The retry goes through.
      expect((await post(handle, valid, { ip: "7" })).status).toBe(200);
      expect(sent).toHaveLength(1);
    } finally {
      errors.mockRestore();
    }
  });

  test("rate limits: per address, and overall per hour", async () => {
    const handle = handler({ perAddress: 2, global: 3, windowMs: 60 * 60_000 });
    expect((await post(handle, valid, { ip: "10" })).status).toBe(200);
    expect((await post(handle, valid, { ip: "10" })).status).toBe(200);
    const perAddress = await post(handle, valid, { ip: "10" });
    expect(perAddress.status).toBe(429);
    const perAddressBody = (await perAddress.json()) as { error: string; scope: string; retry_after_s: number };
    expect(perAddressBody.error).toBe("rate_limited");
    expect(perAddressBody.scope).toBe("address");
    expect(perAddressBody.retry_after_s).toBeGreaterThan(0);
    expect(Number(perAddress.headers.get("retry-after"))).toBeGreaterThan(0);

    expect((await post(handle, valid, { ip: "11" })).status).toBe(200);
    // A fourth address, under its own limit, meets the overall one: a count line, without the address.
    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const overall = await post(handle, valid, { ip: "12" });
      expect(overall.status).toBe(429);
      expect(((await overall.json()) as { scope: string }).scope).toBe("global");
      const logged = warnings.mock.calls.flat().join(" ");
      expect(logged).toContain("[contact] design-partner global rate limit reached");
      for (const value of ["198.51.100", "Ada", "Analytical"]) expect(logged).not.toContain(value);
    } finally {
      warnings.mockRestore();
    }
    expect(sent).toHaveLength(3);
  });

  test("visitors are keyed by the rightmost X-Forwarded-For address (the one the ALB added)", async () => {
    const handle = handler({ perAddress: 1, global: 10, windowMs: 60 * 60_000 });
    // A visitor can put anything on the left; it doesn't buy a fresh limit.
    expect((await post(handle, valid, { forwardedFor: "203.0.113.1, 198.51.100.200" })).status).toBe(200);
    expect((await post(handle, valid, { forwardedFor: "203.0.113.2, 198.51.100.200" })).status).toBe(429);
    expect((await post(handle, valid, { forwardedFor: "198.51.100.200" })).status).toBe(429);
    // Same left-hand value, different real client: its own limit.
    expect((await post(handle, valid, { forwardedFor: "203.0.113.1, 198.51.100.201" })).status).toBe(200);
    expect(sent).toHaveLength(2);
  });

  test("invalid submissions and honeypot hits don't use up the visitor's tries", async () => {
    const handle = handler({ perAddress: 1, global: 10, windowMs: 60 * 60_000 });
    expect((await post(handle, { ...valid, email: "nope" }, { ip: "20" })).status).toBe(400);
    expect((await post(handle, { ...valid, hp_contact_url: "x" }, { ip: "20" })).status).toBe(200);
    expect((await post(handle, valid, { ip: "20" })).status).toBe(200);
    expect((await post(handle, valid, { ip: "20" })).status).toBe(429);
    expect(sent).toHaveLength(1);
  });
});
