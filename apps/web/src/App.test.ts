import { describe, expect, test } from "bun:test";
import { INITIAL_APPS, formatAppUrl } from "./apps.ts";

describe("@easier/web", () => {
  test("formats app URLs cleanly with HTTPS", () => {
    const first = INITIAL_APPS[0];
    expect(first).toBeDefined();
    if (first) {
      expect(formatAppUrl(first)).toBe("https://pr-tracker.apps.acme.com");
    }
  });
});
