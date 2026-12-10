import { inflateRawSync } from "node:zlib";
import { DomainError } from "./errors.ts";
import { isIgnoredPath, ReleaseBudget, sanitizeRelPath, unwrapSingleRoot, type DeployFiles } from "./files.ts";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const FLAG_ENCRYPTED = 0x1;

const invalid = (message: string) => new DomainError("invalid_zip_archive", 400, message);

/**
 * Extracts a zip archive into memory, enforcing the release budget on the bytes actually produced.
 * Size fields in the archive are never trusted: each entry is inflated with a hard output cap equal to the
 * remaining budget, so forged headers can't exhaust memory or disk. Supports stored and deflated entries
 * (what every common zip tool emits); ZIP64, encryption and other methods are rejected.
 */
export function extractZip(zip: Uint8Array, budget: ReleaseBudget = new ReleaseBudget()): DeployFiles {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);

  // The end-of-central-directory record sits in the last 22 bytes + up to 64KB of comment.
  let eocd = -1;
  for (let i = zip.byteLength - 22; i >= Math.max(0, zip.byteLength - 22 - 0xffff); i--) {
    if (u32(i) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw invalid("Not a zip archive");
  const entryCount = u16(eocd + 10);
  const cdOffset = u32(eocd + 16);
  if (entryCount === 0xffff || cdOffset === 0xffffffff) throw invalid("ZIP64 archives are not supported");

  const files: Record<string, Uint8Array> = {};
  const decoder = new TextDecoder();
  let ptr = cdOffset;
  for (let n = 0; n < entryCount; n++) {
    if (ptr + 46 > zip.byteLength || u32(ptr) !== CENTRAL_SIGNATURE) throw invalid("Corrupt central directory");
    const flags = u16(ptr + 8);
    const method = u16(ptr + 10);
    const compressedSize = u32(ptr + 20);
    const nameLength = u16(ptr + 28);
    const entryEnd = ptr + 46 + nameLength + u16(ptr + 30) + u16(ptr + 32);
    const localOffset = u32(ptr + 42);
    const rawName = decoder.decode(zip.subarray(ptr + 46, ptr + 46 + nameLength));
    ptr = entryEnd;

    if (rawName.endsWith("/")) continue; // directory entry
    const path = sanitizeRelPath(rawName);
    if (!path || isIgnoredPath(path)) continue;
    if (flags & FLAG_ENCRYPTED) throw invalid(`Encrypted entries are not supported (${path})`);

    if (localOffset + 30 > zip.byteLength || u32(localOffset) !== LOCAL_SIGNATURE) {
      throw invalid(`Corrupt local header (${path})`);
    }
    const dataStart = localOffset + 30 + u16(localOffset + 26) + u16(localOffset + 28);
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zip.byteLength) throw invalid(`Truncated entry (${path})`);
    const data = zip.subarray(dataStart, dataEnd);

    let bytes: Uint8Array;
    if (method === METHOD_STORE) {
      bytes = data.slice();
    } else if (method === METHOD_DEFLATE) {
      try {
        // +1 so that "exactly the remaining budget" still fits and anything larger trips the cap.
        bytes = inflateRawSync(data, { maxOutputLength: Math.max(1, budget.remainingBytes + 1) });
      } catch (err) {
        if ((err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") budget.add(1, Number.MAX_SAFE_INTEGER);
        throw invalid(`Corrupt deflate stream (${path})`);
      }
    } else {
      throw invalid(`Unsupported compression method ${method} (${path})`);
    }
    budget.add(1, bytes.byteLength);
    files[path] = bytes;
  }
  return unwrapSingleRoot(files);
}
