import { describe, expect, test } from "bun:test";
import { ApiError, apiRequest } from "./api.ts";
import {
  DESIGN_PARTNER_PATH,
  describeSubmitError,
  EMPTY_FORM,
  submitDesignPartner,
  validateDesignPartner,
  type DesignPartnerForm,
} from "./design-partner.ts";

const valid: DesignPartnerForm = {
  name: "Ada Lovelace",
  email: "ada@example.test",
  company: "Analytical Engines",
  teamSize: "11-50",
  message: "Dashboards for finance.",
  hpContactUrl: "",
};

describe("validateDesignPartner", () => {
  test("names the first field that's missing or wrong", () => {
    expect(validateDesignPartner(valid)).toBeNull();
    expect(validateDesignPartner(EMPTY_FORM)?.field).toBe("name");
    expect(validateDesignPartner({ ...valid, name: "  " })?.field).toBe("name");
    for (const email of ["", "ada", "ada@example", "ada @example.test", `${"a".repeat(250)}@example.test`]) {
      expect(validateDesignPartner({ ...valid, email })?.field).toBe("email");
    }
    // The same check as the API's: nothing that could become a display name or a second Reply-To address.
    for (const email of ['"CEO"<x@evil.com>', "CEO <x@evil.com>", "x@evil.com,y@evil.com", "x@evil.com;y@evil.com"]) {
      expect(validateDesignPartner({ ...valid, email })?.field).toBe("email");
    }
    expect(validateDesignPartner({ ...valid, email: " ada.l+cp@mail.example.co.uk " })).toBeNull();
    expect(validateDesignPartner({ ...valid, company: "" })?.field).toBe("company");
    expect(validateDesignPartner({ ...valid, teamSize: "" })?.field).toBe("teamSize");
    expect(validateDesignPartner({ ...valid, teamSize: "lots" })?.field).toBe("teamSize");
    expect(validateDesignPartner({ ...valid, message: "\n " })?.field).toBe("message");
  });
});

describe("submitDesignPartner", () => {
  test("posts the trimmed fields, the API's names and the honeypot", async () => {
    let call: { path: string; init?: RequestInit } | null = null;
    const request = (async (path: string, init?: RequestInit) => {
      call = { path, init };
      return { ok: true };
    }) as typeof apiRequest;
    const result = await submitDesignPartner({ ...valid, name: "  Ada Lovelace " }, request);
    expect(result).toEqual({ kind: "sent" });
    expect(call!.path).toBe(DESIGN_PARTNER_PATH);
    expect(call!.init?.method).toBe("POST");
    expect(JSON.parse(String(call!.init?.body))).toEqual({
      name: "Ada Lovelace",
      email: "ada@example.test",
      company: "Analytical Engines",
      team_size: "11-50",
      message: "Dashboards for finance.",
      hp_contact_url: "",
    });
    expect(call!.init?.signal).toBeInstanceOf(AbortSignal);
  });

  test("gives up after the timeout with a message to try again", async () => {
    const hanging = ((_path: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      })) as typeof apiRequest;
    const result = await submitDesignPartner(valid, hanging, 20);
    expect(result).toEqual({
      kind: "error",
      message: "Sending is taking too long. Check your connection and try again.",
    });
  });

  test("turns failures into results instead of throwing", async () => {
    const failing = (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof apiRequest;
    const result = await submitDesignPartner(valid, failing);
    expect(result.kind).toBe("error");
  });
});

describe("describeSubmitError", () => {
  const api = (status: number, body: Record<string, unknown>) =>
    new ApiError(status, String(body["error"] ?? `http_${status}`), String(body["message"] ?? ""), body);

  test("503 contact_unavailable: the form is off", () => {
    expect(describeSubmitError(api(503, { error: "contact_unavailable" }))).toEqual({ kind: "unavailable" });
  });

  test("any other 503 is worth retrying", () => {
    for (const err of [api(503, {}), api(503, { error: "service_unavailable" })]) {
      const r = describeSubmitError(err);
      expect(r.kind).toBe("error");
      expect(r.kind === "error" && r.message).toContain("Try again");
    }
  });

  test("400: the API's message, pointing at its field", () => {
    expect(
      describeSubmitError(api(400, { error: "invalid_field", field: "team_size", message: "Choose your team size." })),
    ).toEqual({ kind: "error", message: "Choose your team size.", field: "teamSize" });
  });

  test("429: when to try again, in plain words", () => {
    const r = describeSubmitError(api(429, { error: "rate_limited", retry_after_s: 1500 }));
    expect(r).toEqual({ kind: "error", message: "You've sent this form a few times already. Try again in 25 minutes." });
    const soon = describeSubmitError(api(429, { error: "rate_limited", retry_after_s: 20 }));
    expect(soon.kind === "error" && soon.message).toContain("in a minute");
  });

  test("429 over the overall limit: says it's busy, not that the visitor sent too many", () => {
    expect(describeSubmitError(api(429, { error: "rate_limited", scope: "global", retry_after_s: 600 }))).toEqual({
      kind: "error",
      message: "We're getting a lot of requests right now — try again in 10 minutes.",
    });
  });

  test("a failed send, a server error and no connection each say what to do", () => {
    for (const err of [api(502, { error: "send_failed" }), api(500, { error: "internal_error" }), new TypeError("x")]) {
      const r = describeSubmitError(err);
      expect(r.kind).toBe("error");
      expect(r.kind === "error" && r.message).toMatch(/Try again|try again/);
      expect(r.kind === "error" && r.message).not.toContain("_");
    }
  });
});
