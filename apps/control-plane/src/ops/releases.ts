import type { ReleasePruner } from "../release-pruning.ts";

export interface ReleasesArgs {
  /** Prune every app (each keeps its last 10 releases; deleted apps none) and retry unfinished removals. */
  readonly prune: boolean;
  /** Record the size of releases from before sizes were recorded (from the bucket, else local files). */
  readonly backfillBytes: boolean;
}

const USAGE = [
  "Usage: bun scripts/ops/releases.ts [--backfill-bytes] [--prune]",
  "Env: DATABASE_URL (the control plane's database) and EASIER_S3_BUCKET (its bucket), or EASIER_DEV_DIR for a local",
  "SQLite control plane.",
].join("\n");

export function parseReleasesArgs(argv: readonly string[]): ReleasesArgs | string {
  const known = new Set(["--prune", "--backfill-bytes"]);
  if (argv.length === 0 || argv.some((a) => !known.has(a))) return USAGE;
  return { prune: argv.includes("--prune"), backfillBytes: argv.includes("--backfill-bytes") };
}

/**
 * Release maintenance (docs/operations/quotas.md): sizes first (so storage counts them), then pruning. Pruning is
 * audited per app (`app.releases.pruned`); both are idempotent.
 */
export async function releasesMaintenance(pruner: ReleasePruner, args: ReleasesArgs): Promise<string> {
  const lines: string[] = [];
  if (args.backfillBytes) {
    const { measured, unknown } = await pruner.backfillBytes();
    lines.push(`sizes: ${measured} release(s) measured, ${unknown} left unknown (no files found; they count 0)`);
  }
  if (args.prune) {
    const { apps, pruned, removed, failed } = await pruner.pruneAll();
    lines.push(
      `pruning: ${apps} app(s), ${pruned} release(s) pruned, ${removed} release(s)' files removed` +
        (failed > 0 ? `, ${failed} failed (retried at the next run or deploy)` : ""),
    );
  }
  return lines.join("\n");
}
