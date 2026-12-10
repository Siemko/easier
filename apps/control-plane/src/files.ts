import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, relative } from "node:path";
import { DomainError } from "./errors.ts";
import { formatBytes, LIMITS } from "./limits.ts";
import { runCommand } from "./process.ts";

/** Wire format: UTF-8 text as a plain string, binary content as base64. */
export type DeployFileInput = string | { readonly encoding: "base64"; readonly content: string };

/** Deploy files keyed by sanitized relative path. */
export type DeployFiles = Readonly<Record<string, Uint8Array>>;

const utf8 = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

export function sanitizeRelPath(raw: string): string | null {
  const cleaned = normalize(raw.replaceAll("\\", "/"))
    .replace(/^(\.\.\/)+/, "")
    .replace(/^\/+/, "");
  if (!cleaned || cleaned === "." || cleaned.split("/").includes("..")) return null;
  return cleaned;
}

/** Enforces the per-release file count and total uncompressed size, whatever the upload channel. */
export class ReleaseBudget {
  private files = 0;
  private bytes = 0;

  constructor(
    private readonly maxFiles: number = LIMITS.releaseFiles,
    private readonly maxBytes: number = LIMITS.releaseBytes,
  ) {}

  add(fileCount: number, byteLength: number): void {
    this.files += fileCount;
    this.bytes += byteLength;
    if (this.files > this.maxFiles) {
      throw new DomainError("too_many_files", 413, `A release may contain at most ${this.maxFiles} files`, {
        limit_files: this.maxFiles,
      });
    }
    if (this.bytes > this.maxBytes) {
      throw new DomainError(
        "release_too_large",
        413,
        `A release may be at most ${formatBytes(this.maxBytes)} uncompressed`,
        { limit_bytes: this.maxBytes },
      );
    }
  }
}

export function decodeDeployFiles(input: unknown): DeployFiles | { readonly error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "files map required" };
  const out: Record<string, Uint8Array> = {};
  const budget = new ReleaseBudget();
  for (const [rawPath, value] of Object.entries(input as Record<string, unknown>)) {
    const path = sanitizeRelPath(rawPath);
    if (!path) continue;
    let bytes: Uint8Array;
    if (typeof value === "string") {
      bytes = encoder.encode(value);
    } else if (
      value &&
      typeof value === "object" &&
      (value as { encoding?: unknown }).encoding === "base64" &&
      typeof (value as { content?: unknown }).content === "string"
    ) {
      bytes = Buffer.from((value as { content: string }).content, "base64");
    } else {
      return { error: `invalid file entry: ${path}` };
    }
    budget.add(1, bytes.byteLength);
    out[path] = bytes;
  }
  if (Object.keys(out).length === 0) return { error: "files map required" };
  return out;
}

/** Returns the file as text, or null when it is not valid UTF-8 (binary). */
export function fileText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

const SKIP_DIRS = new Set([".git", "node_modules", "__MACOSX", ".turbo", ".easier-dev", ".venv"]);

/** Reads a directory tree as release files. Sizes are checked before each read, so oversized trees fail fast (413). */
export function collectDirFiles(rootDir: string): DeployFiles {
  const files: Record<string, Uint8Array> = {};
  const budget = new ReleaseBudget();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name) || entry.name === ".DS_Store") continue;
      if (entry.name === ".env" || entry.name.startsWith(".env.local") || entry.name.endsWith(".local")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        budget.add(1, statSync(full).size);
        files[relative(rootDir, full).replaceAll("\\", "/")] = readFileSync(full);
      }
    }
  };
  walk(rootDir);

  // Unwrap archives that put everything inside a single top-level folder (e.g. my-app/index.html).
  const keys = Object.keys(files);
  const firstSegment = keys[0]?.split("/")[0];
  if (firstSegment && keys.every((k) => k.startsWith(`${firstSegment}/`))) {
    return Object.fromEntries(Object.entries(files).map(([k, v]) => [k.slice(firstSegment.length + 1), v]));
  }
  return files;
}

/**
 * Checks a zip's declared contents against the release limits BEFORE extraction, so a zip bomb never reaches
 * the disk. `collectDirFiles` counts the extracted files again in case the archive's headers lie.
 */
export async function assertZipWithinLimits(zipPath: string): Promise<void> {
  const listing = await runCommand(["unzip", "-l", zipPath], { timeoutMs: 15_000 });
  if (listing.exitCode !== 0) throw new DomainError("invalid_zip_archive", 400);
  // The listing ends with a summary line: "<total bytes>  <n> file(s)".
  const summary = listing.stdout.trim().split("\n").at(-1)?.trim() ?? "";
  const match = summary.match(/^(\d+)\s+(\d+)\s+files?$/);
  if (!match) throw new DomainError("invalid_zip_archive", 400);
  new ReleaseBudget().add(Number(match[2]), Number(match[1]));
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

export function mimeFor(path: string): string {
  return MIME_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}
