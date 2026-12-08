import { describe, expect, test } from "bun:test";
import { SAMPLE_PROTOTYPE_HTML, formatAppUrl } from "./apps.ts";

describe("@easier/web", () => {
  test("formats app URLs cleanly", () => {
    expect(formatAppUrl({ hostname: "sprint.localhost", url: "" })).toBe("http://sprint.localhost:8080");
    expect(formatAppUrl({ hostname: "sprint.localhost", url: "http://sprint.localhost:8080" })).toBe(
      "http://sprint.localhost:8080",
    );
  });

  test("sample prototype queries IAP whoami endpoint", () => {
    expect(SAMPLE_PROTOTYPE_HTML).toContain("/__easier/whoami");
  });
});
