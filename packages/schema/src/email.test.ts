import { describe, expect, test } from "bun:test";
import { isEmailAddress } from "./email.ts";

describe("isEmailAddress", () => {
  test("accepts ordinary addresses", () => {
    for (const s of ["ada@example.test", "Ada.Lovelace+cp@mail.example.co.uk", "o'brien@ex-ample.test", "a_b@x1.io"]) {
      expect(isEmailAddress(s)).toBe(true);
    }
  });

  test("refuses anything that could carry a display name, a second address or whitespace into a header", () => {
    for (const s of [
      '"CEO"<x@evil.com>',
      "CEO <x@evil.com>",
      "x@evil.com>",
      "<x@evil.com",
      "x@evil.com,y@evil.com",
      "x@evil.com;y@evil.com",
      'x"@evil.com',
      "x @evil.com",
      "x@evil.com\r\nBcc: y@evil.com",
      "x@evil.com\n",
      "\tx@evil.com",
      "x@evil .com",
    ]) {
      expect(isEmailAddress(s)).toBe(false);
    }
  });

  test("refuses malformed local parts and domains", () => {
    for (const s of [
      "",
      "ada",
      "ada@",
      "@example.test",
      "ada@example",
      "ada@@example.test",
      ".ada@example.test",
      "ada.@example.test",
      "a..da@example.test",
      "ada@-example.test",
      "ada@example-.test",
      "ada@example..test",
      "ada@exa_mple.test",
      "ada@[127.0.0.1]",
      `${"a".repeat(65)}@example.test`,
      `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.test`,
    ]) {
      expect(isEmailAddress(s)).toBe(false);
    }
    expect(isEmailAddress(`${"a".repeat(64)}@example.test`)).toBe(true);
  });
});
