import { describe, expect, test } from "bun:test";
import {
  forgetLegacyToken,
  LEGACY_TOKEN_KEY,
  sessionEndedNotice,
  shouldForgetLegacyToken,
  takeLegacyTokens,
} from "./auth.ts";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    removeItem: (k: string) => void data.delete(k),
  };
}

describe("legacy token handoff", () => {
  test("strips ?token= from the address bar at once; the stored token stays until exchanged", () => {
    const storage = memoryStorage({ [LEGACY_TOKEN_KEY]: "eas_stored", other: "kept" });
    const replaced: string[] = [];
    const found = takeLegacyTokens("https://www.easier.sh/?token=eas_url&approve=apr_1#x", storage, (u) =>
      replaced.push(u),
    );
    expect(found).toEqual([
      { token: "eas_url", source: "url" },
      { token: "eas_stored", source: "storage" },
    ]);
    expect(replaced).toEqual(["/?approve=apr_1#x"]);
    expect(storage.data.get(LEGACY_TOKEN_KEY)).toBe("eas_stored");
    forgetLegacyToken(storage);
    expect(storage.data.has(LEGACY_TOKEN_KEY)).toBe(false);
    expect(storage.data.get("other")).toBe("kept");
  });

  test("leaves clean URLs alone and dedupes (the stored copy wins)", () => {
    const storage = memoryStorage({ [LEGACY_TOKEN_KEY]: "eas_same" });
    const replaced: string[] = [];
    expect(takeLegacyTokens("https://www.easier.sh/?token=eas_same", storage, (u) => replaced.push(u))).toEqual([
      { token: "eas_same", source: "storage" },
    ]);
    expect(replaced).toEqual(["/"]);
    expect(takeLegacyTokens("https://www.easier.sh/apps", memoryStorage(), () => replaced.push("x"))).toEqual([]);
    expect(replaced).toEqual(["/"]);
  });

  test("the stored token is forgotten only once the exchange settled", () => {
    expect(shouldForgetLegacyToken(200)).toBe(true);
    expect(shouldForgetLegacyToken(401)).toBe(true);
    expect(shouldForgetLegacyToken(403)).toBe(true);
    expect(shouldForgetLegacyToken(null)).toBe(false); // network error
    expect(shouldForgetLegacyToken(500)).toBe(false);
    expect(shouldForgetLegacyToken(503)).toBe(false);
  });

  test("a session that ended says why", () => {
    expect(sessionEndedNotice("token_expired")).toBe("Your session expired — sign in again.");
    expect(sessionEndedNotice("unauthorized")).toContain("sign in again");
  });
});
