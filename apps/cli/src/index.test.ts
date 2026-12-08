import { describe, expect, test } from "bun:test";
import { runCli } from "./index.ts";

describe("@easier/cli", () => {
  test("prints help output cleanly", () => {
    const res = runCli(["--help"]);
    expect(res.exitCode).toBe(0);
    expect(res.output).toContain("easier deploy");
  });

  test("returns exit code 3 when hardcoded secret is scanned", () => {
    const res = runCli(["scan-sample", "AWS=AKIAIOSFODNN7EXAMPLE"]);
    expect(res.exitCode).toBe(3);
  });
});
