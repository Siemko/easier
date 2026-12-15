import { describe, expect, test } from "bun:test";
import { contactRecipients, SlidingWindowLimiter } from "./contact.ts";

describe("SlidingWindowLimiter", () => {
  test("an address gets its tries back as old ones leave the window", () => {
    let now = 1_000_000;
    const limiter = new SlidingWindowLimiter({ perAddress: 2, global: 100, windowMs: 60_000 }, () => now);
    expect(limiter.take("a").ok).toBe(true);
    now += 10_000;
    expect(limiter.take("a").ok).toBe(true);
    const refused = limiter.take("a");
    expect(refused).toEqual({ ok: false, scope: "address", retryAfterS: 50 });
    now += 50_001; // the first try has left the window
    expect(limiter.take("a").ok).toBe(true);
    expect(limiter.take("a").ok).toBe(false);
  });

  test("the overall ceiling applies across addresses; refusals aren't counted", () => {
    let now = 0;
    const limiter = new SlidingWindowLimiter({ perAddress: 5, global: 2, windowMs: 1_000 }, () => now);
    expect(limiter.take("a").ok).toBe(true);
    expect(limiter.take("b").ok).toBe(true);
    expect(limiter.take("c")).toEqual({ ok: false, scope: "global", retryAfterS: 1 });
    now = 1_001;
    expect(limiter.take("c").ok).toBe(true);
  });

  test("remembers a bounded number of addresses", () => {
    let now = 0;
    const limiter = new SlidingWindowLimiter({ perAddress: 1, global: 1_000_000, windowMs: 1_000 }, () => now);
    for (let i = 0; i < 10_050; i++) limiter.take(`addr-${i}`);
    const tracked = (limiter as unknown as { byAddress: Map<string, number[]> }).byAddress;
    expect(tracked.size).toBeLessThanOrEqual(10_000);
    // The most recent address is still limited.
    expect(limiter.take("addr-10049").ok).toBe(false);
    now = 2_000;
    expect(limiter.take("addr-10049").ok).toBe(true);
  });
});

describe("contactRecipients", () => {
  test("reads EASIER_CONTACT_EMAIL, ignoring blanks and anything that isn't an address", () => {
    expect(contactRecipients({})).toEqual([]);
    expect(contactRecipients({ EASIER_CONTACT_EMAIL: "" })).toEqual([]);
    expect(contactRecipients({ EASIER_CONTACT_EMAIL: " a@easier.test , ,nope, b@easier.test" })).toEqual([
      "a@easier.test",
      "b@easier.test",
    ]);
  });
});
