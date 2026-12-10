import { describe, expect, test } from "bun:test";
import { LEGACY_TOKEN_KEY, takeLegacyTokens } from "./auth.ts";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    removeItem: (k: string) => void data.delete(k),
  };
}

describe("legacy token handoff", () => {
  test("strips ?token= from the address bar and the token from localStorage", () => {
    const storage = memoryStorage({ [LEGACY_TOKEN_KEY]: "eas_stored", other: "kept" });
    const replaced: string[] = [];
    const found = takeLegacyTokens("https://www.easier.sh/?token=eas_url&approve=apr_1#x", storage, (u) =>
      replaced.push(u),
    );
    expect(found).toEqual(["eas_url", "eas_stored"]);
    expect(replaced).toEqual(["/?approve=apr_1#x"]);
    expect(storage.data.has(LEGACY_TOKEN_KEY)).toBe(false);
    expect(storage.data.get("other")).toBe("kept");
  });

  test("leaves clean URLs alone and dedupes", () => {
    const storage = memoryStorage({ [LEGACY_TOKEN_KEY]: "eas_same" });
    const replaced: string[] = [];
    expect(takeLegacyTokens("https://www.easier.sh/?token=eas_same", storage, (u) => replaced.push(u))).toEqual([
      "eas_same",
    ]);
    expect(replaced).toEqual(["/"]);
    expect(takeLegacyTokens("https://www.easier.sh/apps", memoryStorage(), () => replaced.push("x"))).toEqual([]);
    expect(replaced).toEqual(["/"]);
  });
});
