import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DomainError } from "./errors.ts";
import { collectDirFiles, decodeDeployFiles, ReleaseBudget } from "./files.ts";
import { LIMITS } from "./limits.ts";

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "easier-files-test-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

describe("release limits", () => {
  test("ReleaseBudget enforces file count and total bytes", () => {
    const budget = new ReleaseBudget(2, 100);
    budget.add(1, 60);
    expect(() => budget.add(1, 41)).toThrow(DomainError);
    expect(() => new ReleaseBudget(2, 100).add(3, 1)).toThrow(/at most 2 files/);
  });

  test("decodeDeployFiles counts decoded bytes against the release budget", () => {
    const big = "x".repeat(LIMITS.releaseBytes / 2 + 1);
    expect(() => decodeDeployFiles({ "a.txt": big, "b.txt": big })).toThrow(/uncompressed/);
  });

  test(
    "collectDirFiles fails fast on oversized trees",
    withTempDir((dir) => {
      mkdirSync(join(dir, "site"));
      writeFileSync(join(dir, "site", "big.bin"), new Uint8Array(LIMITS.releaseBytes + 1));
      expect(() => collectDirFiles(dir)).toThrow(/uncompressed/);
    }),
  );
});
