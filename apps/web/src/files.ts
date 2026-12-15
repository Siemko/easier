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
  | {
      /** Two picked files would deploy to the same path (`path`). */
      readonly kind: "clash";
      readonly path: string;
    }
  | { readonly kind: "empty" };

/**
 * What a pick or drop deploys: a single .zip goes as is; otherwise the files, without VCS/dependency folders and local
 * env files (secrets never leave the machine this way). One picked or dropped folder deploys from inside it (its name
 * is dropped from the paths and suggested as the app's); anything else (loose files, several folders, files and
 * folders) keeps the paths as picked. A lone HTML file becomes index.html. Two files with the same deploy path make a
 * `clash`.
 */
export function planUpload<F extends PickedFile>(picked: readonly F[]): UploadPlan<F> {
  if (picked.length === 0) return { kind: "empty" };
  if (picked.length === 1 && picked[0]!.name.toLowerCase().endsWith(".zip")) {
    return { kind: "zip", file: picked[0]!, suggestedName: picked[0]!.name.replace(/\.zip$/i, "") };
  }
  const paths = picked.map((file) => (file.relativePath || file.name).split("/").filter(Boolean));
  // A root folder is stripped only when every file sits inside the same one.
  const first = paths[0]![0];
  const root = first && paths.every((parts) => parts.length > 1 && parts[0] === first) ? first : "";
  const files = new Map<string, F>();
  let skipped = 0;
  for (const [i, file] of picked.entries()) {
    const parts = paths[i]!;
    const isLocalEnv = file.name === ".env" || file.name.startsWith(".env.local") || file.name.endsWith(".local");
    if (parts.some((p) => SKIPPED_DIRS.has(p)) || isLocalEnv) {
      skipped++;
      continue;
    }
    const rel = (root ? parts.slice(1) : parts).join("/") || file.name;
    const key = picked.length === 1 && /\.html?$/i.test(file.name) ? "index.html" : rel;
    if (files.has(key)) return { kind: "clash", path: key };
    files.set(key, file);
  }
  if (files.size === 0) return { kind: "empty" };
  const suggestedName = root || (picked.length === 1 ? picked[0]!.name.replace(/\.[^.]+$/, "") : "");
  return { kind: "files", files, skipped, suggestedName };
}

/**
 * The parts of a dropped item's FileSystemEntry (`DataTransferItem.webkitGetAsEntry()`) a drop needs: a dropped folder
 * only shows its contents this way (`DataTransfer.files` holds the folder itself, with no bytes). Generic over the file
 * type so tests can walk a fake tree.
 */
export interface DropEntry<F> {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
  /** "/my-app/src/index.html" */
  readonly fullPath: string;
  file?(success: (file: F) => void, error?: (err: unknown) => void): void;
  createReader?(): { readEntries(success: (entries: DropEntry<F>[]) => void, error?: (err: unknown) => void): void };
}

/**
 * Every file under the dropped entries, each with its path from the drop ("my-app/src/index.html") so `planUpload` sees
 * the same thing as a picked folder. Folders `planUpload` would skip anyway (.git, node_modules…) aren't walked (each
 * counts as one skipped item), and the walk stops just past the files limit and says so (`truncated`): what it read
 * then isn't everything, whatever the plan leaves out of it.
 */
export async function readDropEntries<F extends object>(entries: readonly DropEntry<F>[]): Promise<DroppedEntries<F>> {
  const files: (F & { relativePath: string })[] = [];
  let skipped = 0;
  let truncated = false;
  const walk = async (entry: DropEntry<F>): Promise<void> => {
    if (files.length > UPLOAD_LIMITS.files) {
      truncated = true;
      return;
    }
    const path = entry.fullPath.replace(/^\/+/, "") || entry.name;
    if (entry.isDirectory && entry.createReader) {
      if (SKIPPED_DIRS.has(entry.name)) {
        skipped++;
        return;
      }
      const reader = entry.createReader();
      // readEntries answers in batches (100 in Chromium) until it answers with none.
      for (;;) {
        const batch = await new Promise<DropEntry<F>[]>((resolve, reject) => reader.readEntries(resolve, reject));
        if (batch.length === 0) break;
        for (const child of batch) await walk(child);
      }
    } else if (entry.isFile && entry.file) {
      const file = await new Promise<F>((resolve, reject) => entry.file!(resolve, reject));
      files.push(Object.assign(file, { relativePath: path }));
    }
  };
  for (const entry of entries) await walk(entry);
  return { files, skipped, truncated: truncated || files.length > UPLOAD_LIMITS.files };
}

export interface DroppedEntries<F> {
  readonly files: (F & { readonly relativePath?: string })[];
  /** Folders not walked (.git, node_modules…). */
  readonly skipped: number;
  /** The walk stopped at the files limit: more files were dropped than `files` holds. */
  readonly truncated: boolean;
}

/**
 * What a drop holds: folders walked through their entries, loose files as they are. Reads the items synchronously
 * (they're emptied once the drop event returns), then walks. Without the entries API, falls back to the file list.
 */
export function droppedFiles(dt: DataTransfer | null): Promise<DroppedEntries<File>> {
  if (!dt) return Promise.resolve({ files: [], skipped: 0, truncated: false });
  const entries: DropEntry<File>[] = [];
  for (const item of Array.from(dt.items ?? [])) {
    if (item.kind !== "file") continue;
    const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => unknown }).webkitGetAsEntry?.();
    if (entry) entries.push(entry as DropEntry<File>);
  }
  const loose = Array.from(dt.files ?? []);
  if (entries.length === 0) return Promise.resolve({ files: loose, skipped: 0, truncated: false });
  return readDropEntries(entries);
}

/** True for a drag that carries files (not text or a link dragged from the page). */
export function dragHasFiles(dt: DataTransfer | null): boolean {
  return !!dt && Array.from(dt.types ?? []).includes("Files");
}
