import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DomainError } from "./errors.ts";
import { assertZipWithinLimits, collectDirFiles, decodeDeployFiles, ReleaseBudget } from "./files.ts";
import { LIMITS } from "./limits.ts";

const hasZip = Bun.which("zip") !== null && Bun.which("unzip") !== null;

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

  test.skipIf(!hasZip)(
    "zip bombs are rejected from the listing, before extraction",
    withTempDir(async (dir) => {
      writeFileSync(join(dir, "zeros.bin"), new Uint8Array(LIMITS.releaseBytes + 10 * 1024 * 1024));
      const zipPath = join(dir, "bomb.zip");
      const res = Bun.spawnSync(["zip", "-q", "-j", zipPath, join(dir, "zeros.bin")]);
      expect(res.exitCode).toBe(0);
      expect(Bun.file(zipPath).size).toBeLessThan(LIMITS.zipBytes);
      await expect(assertZipWithinLimits(zipPath)).rejects.toMatchObject({ code: "release_too_large", status: 413 });

      writeFileSync(join(dir, "ok.txt"), "hello");
      const okZip = join(dir, "ok.zip");
      Bun.spawnSync(["zip", "-q", "-j", okZip, join(dir, "ok.txt")]);
      await assertZipWithinLimits(okZip);
    }),
  );

  test.skipIf(!hasZip)(
    "non-zip input is reported as an invalid archive",
    withTempDir(async (dir) => {
      const path = join(dir, "not.zip");
      writeFileSync(path, "definitely not a zip");
      await expect(assertZipWithinLimits(path)).rejects.toMatchObject({ code: "invalid_zip_archive" });
    }),
  );
});
