import { deflateRawSync, inflateRawSync } from "node:zlib";
import { DomainError } from "./errors.ts";
import { isIgnoredPath, ReleaseBudget, sanitizeRelPath, unwrapSingleRoot, type DeployFiles } from "./files.ts";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const FLAG_ENCRYPTED = 0x1;
const FLAG_UTF8 = 0x800;
const DOS_DATE_1980 = 0x21; // 1980-01-01, the earliest DOS date (entries carry no meaningful mtime)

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

/** Builds a zip archive (deflated entries, UTF-8 names) of `files`; the inverse of `extractZip`. */
export function createZip(files: DeployFiles): Uint8Array {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [path, data] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    const name = encoder.encode(path);
    const deflated = deflateRawSync(data);
    const stored = deflated.byteLength >= data.byteLength;
    const body = stored ? data : deflated;
    const crc = Bun.hash.crc32(data);
    if (offset + 30 + name.byteLength + body.byteLength > 0xffffffff) throw new Error("archive too large for zip32");

    const local = new Uint8Array(30 + name.byteLength);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, LOCAL_SIGNATURE, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, FLAG_UTF8, true);
    lv.setUint16(8, stored ? METHOD_STORE : METHOD_DEFLATE, true);
    lv.setUint16(12, DOS_DATE_1980, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, body.byteLength, true);
    lv.setUint32(22, data.byteLength, true);
    lv.setUint16(26, name.byteLength, true);
    local.set(name, 30);

    const central = new Uint8Array(46 + name.byteLength);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, CENTRAL_SIGNATURE, true);
    cv.setUint16(4, (3 << 8) | 20, true); // made by Unix, so the external attributes carry file permissions
    cv.setUint16(6, 20, true);
    cv.setUint16(8, FLAG_UTF8, true);
    cv.setUint16(10, stored ? METHOD_STORE : METHOD_DEFLATE, true);
    cv.setUint16(14, DOS_DATE_1980, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, body.byteLength, true);
    cv.setUint32(24, data.byteLength, true);
    cv.setUint16(28, name.byteLength, true);
    cv.setUint32(38, (0o100644 << 16) >>> 0, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);

    locals.push(local, body);
    centrals.push(central);
    offset += local.byteLength + body.byteLength;
  }
  const cdSize = centrals.reduce((n, c) => n + c.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, EOCD_SIGNATURE, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + eocd.byteLength);
  let pos = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}
