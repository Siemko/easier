import { describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { ReleaseBudget } from "./files.ts";
import { LIMITS } from "./limits.ts";
import { createZip, extractZip } from "./zip.ts";

interface Entry {
  readonly name: string;
  readonly data?: Uint8Array;
  readonly method?: 0 | 8;
  /** Lie about the uncompressed size in both headers. */
  readonly forgedSize?: number;
  readonly flags?: number;
}

/** Minimal zip writer for tests (stored/deflated entries, optional forged size fields). */
export function buildZip(entries: readonly Entry[]): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = e.data ?? new Uint8Array(0);
    const method = e.method ?? 8;
    const body = method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
    const name = enc.encode(e.name);
    const size = e.forgedSize ?? raw.byteLength;
    const crc = Bun.hash.crc32(raw);

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, e.flags ?? 0, true);
    local.setUint16(8, method, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, body.byteLength, true);
    local.setUint32(22, size, true);
    local.setUint16(26, name.byteLength, true);
    locals.push(new Uint8Array(local.buffer), name, body);

    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    central.setUint16(6, 20, true);
    central.setUint16(8, e.flags ?? 0, true);
    central.setUint16(10, method, true);
    central.setUint32(16, crc, true);
    central.setUint32(20, body.byteLength, true);
    central.setUint32(24, size, true);
    central.setUint16(28, name.byteLength, true);
    central.setUint32(42, offset, true);
    centrals.push(new Uint8Array(central.buffer), name);

    offset += 30 + name.byteLength + body.byteLength;
  }
  const cdSize = centrals.reduce((n, c) => n + c.byteLength, 0);
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, entries.length, true);
  eocd.setUint16(10, entries.length, true);
  eocd.setUint32(12, cdSize, true);
  eocd.setUint32(16, offset, true);
  return Buffer.concat([...locals, ...centrals, new Uint8Array(eocd.buffer)]);
}

const text = (s: string) => new TextEncoder().encode(s);

describe("extractZip", () => {
  test("extracts stored and deflated entries, skipping directories, junk and local env files", () => {
    const files = extractZip(
      buildZip([
        { name: "site/" },
        { name: "site/index.html", data: text("<h1>hi</h1>") },
        { name: "site/logo.png", data: new Uint8Array([0x89, 0x50, 0x00, 0xff]), method: 0 },
        { name: "__MACOSX/site/._index.html", data: text("junk") },
        { name: "site/node_modules/x/index.js", data: text("x") },
        { name: "site/.env", data: text("SECRET=1") },
      ]),
    );
    expect(Object.keys(files).sort()).toEqual(["index.html", "logo.png"]);
    expect(new TextDecoder().decode(files["index.html"])).toBe("<h1>hi</h1>");
    expect(files["logo.png"]).toEqual(new Uint8Array([0x89, 0x50, 0x00, 0xff]));
  });

  test("path traversal is neutralized: entries stay inside the release", () => {
    const files = extractZip(
      buildZip([
        { name: "../../etc/passwd", data: text("root") },
        { name: "/abs/file.txt", data: text("x") },
        { name: "ok.txt", data: text("x") },
      ]),
    );
    expect(Object.keys(files).sort()).toEqual(["abs/file.txt", "etc/passwd", "ok.txt"]);
  });

  test("forged size headers can't exceed the budget: output is capped while inflating", () => {
    const bomb = buildZip([{ name: "zeros.bin", data: new Uint8Array(LIMITS.releaseBytes + 1024), forgedSize: 1 }]);
    expect(bomb.byteLength).toBeLessThan(LIMITS.zipBytes);
    expect(() => extractZip(bomb)).toThrow(/uncompressed/);
  });

  test("the budget spans entries", () => {
    const zip = buildZip([
      { name: "a.bin", data: new Uint8Array(600) },
      { name: "b.bin", data: new Uint8Array(600) },
    ]);
    expect(() => extractZip(zip, new ReleaseBudget(10, 1000))).toThrow(/uncompressed/);
    expect(Object.keys(extractZip(zip, new ReleaseBudget(10, 1200)))).toHaveLength(2);
  });

  test("only real files count toward the file limit", () => {
    const zip = buildZip([
      { name: "d/" },
      { name: "__MACOSX/a", data: text("x") },
      { name: "d/a.txt", data: text("x") },
    ]);
    expect(Object.keys(extractZip(zip, new ReleaseBudget(1, 100)))).toEqual(["a.txt"]);
  });

  test("rejects malformed, encrypted and unsupported archives with 400", () => {
    expect(() => extractZip(text("definitely not a zip"))).toThrow(/Not a zip archive/);
    expect(() => extractZip(buildZip([{ name: "a", data: text("x"), flags: 1 }]))).toThrow(/Encrypted/);
    const truncated = buildZip([{ name: "a.txt", data: text("hello world") }]);
    const view = new DataView(truncated.buffer, truncated.byteOffset);
    const cdOffset = view.getUint32(truncated.byteLength - 6, true);
    view.setUint32(cdOffset + 20, 10_000, true); // compressed size past the end of the archive
    expect(() => extractZip(truncated)).toThrow(/Truncated/);
  });
});

describe("createZip", () => {
  test("round-trips through extractZip (stored, deflated, empty and non-ASCII entries)", () => {
    const enc = new TextEncoder();
    const files = {
      "server.ts": enc.encode("Bun.serve({ port: 8080 });\n".repeat(40)),
      "public/ü.txt": enc.encode("x"),
      "empty.txt": new Uint8Array(0),
      "bin.dat": new Uint8Array([0, 255, 1, 254]),
    };
    expect(extractZip(createZip(files))).toEqual(files);
  });
});
