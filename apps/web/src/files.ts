export type DeployFileContent = string | { readonly encoding: "base64"; readonly content: string };
export type DeployFiles = Record<string, DeployFileContent>;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const BASE64_CHUNK = 0x8000;

export function encodeBytes(bytes: Uint8Array): DeployFileContent {
  if (!bytes.includes(0)) {
    try {
      return utf8Decoder.decode(bytes);
    } catch {}
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK));
  }
  return { encoding: "base64", content: btoa(binary) };
}

export async function encodeFile(file: Blob): Promise<DeployFileContent> {
  return encodeBytes(new Uint8Array(await file.arrayBuffer()));
}

const SKIPPED_DIRS = new Set([".git", "node_modules", ".turbo", ".easier-dev", ".venv"]);

const MiB = 1024 * 1024;

/** The Control Plane's deploy limits (apps/control-plane/src/limits.ts), checked before any file is read. */
export const UPLOAD_LIMITS = {
  /** Zip archive upload. */
  zipBytes: 10 * MiB,
  /** Files in a release. */
  files: 5_000,
  /** The JSON deploy request; text files go as is, binaries as base64 (about a third larger). */
  deployBodyBytes: 25 * MiB,
} as const;

/** A file picked or dropped in the browser: its name and, for folder uploads, its path inside the folder. */
export interface PickedFile {
  readonly name: string;
  readonly relativePath?: string;
  /** Bytes; unknown sizes count as 0. */
  readonly size?: number;
}

function formatLimit(bytes: number): string {
  return `${Math.round(bytes / MiB)} MB`;
}

/** Why a planned upload can't be deployed from the browser, or null when it fits the limits. */
export function uploadBudgetError(plan: UploadPlan<PickedFile>): string | null {
  if (plan.kind === "zip") {
    return (plan.file.size ?? 0) > UPLOAD_LIMITS.zipBytes
      ? `That .zip is over ${formatLimit(UPLOAD_LIMITS.zipBytes)}. Deploy it with the CLI instead.`
      : null;
  }
  if (plan.kind !== "files") return null;
  if (plan.files.size > UPLOAD_LIMITS.files) {
    return `That's ${plan.files.size} files; a release can have at most ${UPLOAD_LIMITS.files}. Deploy it with the CLI instead.`;
  }
  const bytes = [...plan.files.values()].reduce((n, f) => n + (f.size ?? 0), 0);
  return bytes > UPLOAD_LIMITS.deployBodyBytes
    ? `Those files are over ${formatLimit(UPLOAD_LIMITS.deployBodyBytes)}. Upload a .zip or deploy with the CLI instead.`
    : null;
}

/** Bytes of the JSON deploy request for these files (checked after encoding, before sending). */
export function deployBodyBytes(files: DeployFiles): number {
  return new TextEncoder().encode(JSON.stringify({ files })).byteLength;
}

export type UploadPlan<F extends PickedFile> =
  | { readonly kind: "zip"; readonly file: F; readonly suggestedName: string }
  | {
      readonly kind: "files";
      /** Deploy path → file. */
      readonly files: ReadonlyMap<string, F>;
      readonly skipped: number;
      readonly suggestedName: string;
    }
  | { readonly kind: "empty" };

/**
 * What a pick or drop deploys: a single .zip goes as is; otherwise the files, keyed by their path inside the picked
 * folder, without VCS/dependency folders and local env files (secrets never leave the machine this way). A lone HTML
 * file becomes index.html.
 */
export function planUpload<F extends PickedFile>(picked: readonly F[]): UploadPlan<F> {
  if (picked.length === 0) return { kind: "empty" };
  if (picked.length === 1 && picked[0]!.name.toLowerCase().endsWith(".zip")) {
    return { kind: "zip", file: picked[0]!, suggestedName: picked[0]!.name.replace(/\.zip$/i, "") };
  }
  const files = new Map<string, F>();
  let skipped = 0;
  let root = "";
  for (const file of picked) {
    const parts = (file.relativePath || file.name).split("/").filter(Boolean);
    if (parts.length > 1) root ||= parts[0]!;
    const isLocalEnv = file.name === ".env" || file.name.startsWith(".env.local") || file.name.endsWith(".local");
    if (parts.some((p) => SKIPPED_DIRS.has(p)) || isLocalEnv) {
      skipped++;
      continue;
    }
    const rel = parts.length > 1 ? parts.slice(1).join("/") : file.name;
    const key = picked.length === 1 && /\.html?$/i.test(file.name) ? "index.html" : rel;
    files.set(key, file);
  }
  if (files.size === 0) return { kind: "empty" };
  const suggestedName = root || (picked.length === 1 ? picked[0]!.name.replace(/\.[^.]+$/, "") : "");
  return { kind: "files", files, skipped, suggestedName };
}
