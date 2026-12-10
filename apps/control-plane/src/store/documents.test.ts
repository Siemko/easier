import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { LIMITS } from "../limits.ts";
import { ControlDocs, documentS3Key, FsControlDocuments, S3ControlDocuments, type S3Sender } from "./documents.ts";

describe("control document keys", () => {
  test("map to the control/ prefix in S3, away from served app prefixes", () => {
    expect(documentS3Key(ControlDocs.appSecrets("app_1"))).toBe("control/apps/app_1/secrets.json");
    expect(documentS3Key(ControlDocs.appConfig("app_1"))).toBe("control/apps/app_1/config.json");
    expect(documentS3Key(ControlDocs.connectorSecrets())).toBe("control/connector-secrets.json");
  });

  test("reject app ids that could escape their prefix", () => {
    expect(() => ControlDocs.appSecrets("../x")).toThrow();
    expect(() => ControlDocs.appConfig("a/b")).toThrow();
  });
});

describe("FsControlDocuments", () => {
  let dir: string;
  let docs: FsControlDocuments;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "easier-docs-test-"));
    docs = new FsControlDocuments(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("missing documents read as empty; writes land at the legacy paths with mode 0600", async () => {
    expect(await docs.read(ControlDocs.appSecrets("app_1"))).toEqual({});
    await docs.update(ControlDocs.appSecrets("app_1"), (cur) => ({ ...cur, A: "1" }));
    await docs.write(ControlDocs.appConfig("app_1"), { B: "2" });
    await docs.update(ControlDocs.connectorSecrets(), (cur) => ({ ...cur, gh: "tok" }));

    const secretsPath = join(dir, "apps", "app_1", "secrets.json");
    expect(JSON.parse(readFileSync(secretsPath, "utf8"))).toEqual({ A: "1" });
    expect(statSync(secretsPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(dir, "apps", "app_1", "config.json"), "utf8"))).toEqual({ B: "2" });
    expect(JSON.parse(readFileSync(join(dir, "_control", "connector-secrets.json"), "utf8"))).toEqual({ gh: "tok" });
    expect(readdirSync(join(dir, "apps", "app_1")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("concurrent updates never lose keys", async () => {
    const doc = ControlDocs.appSecrets("app_1");
    await Promise.all(
      Array.from({ length: 25 }, (_, i) => docs.update(doc, (cur) => ({ ...cur, [`K${i}`]: String(i) }))),
    );
    const final = await docs.read(doc);
    expect(Object.keys(final)).toHaveLength(25);
    expect(final["K7"]).toBe("7");
  });

  test("a failed mutation leaves the document intact and does not block later updates", async () => {
    const doc = ControlDocs.appSecrets("app_1");
    await docs.write(doc, { A: "1" });
    const failed = docs.update(doc, () => {
      throw new Error("boom");
    });
    const next = docs.update(doc, (cur) => ({ ...cur, B: "2" }));
    await expect(failed).rejects.toThrow("boom");
    expect(await next).toEqual({ A: "1", B: "2" });
  });

  test("corrupt documents fail loudly instead of being silently replaced", async () => {
    mkdirSync(join(dir, "apps", "app_1"), { recursive: true });
    writeFileSync(join(dir, "apps", "app_1", "secrets.json"), "{not json");
    await expect(docs.update(ControlDocs.appSecrets("app_1"), (cur) => cur)).rejects.toThrow("not valid JSON");
  });
});

interface FakeObject {
  body: string;
  etag: string;
}

/** In-memory S3 honouring IfMatch / IfNoneMatch, with hooks to inject conflicts. */
class FakeS3 implements S3Sender {
  readonly objects = new Map<string, FakeObject>();
  readonly puts: Array<PutObjectCommand["input"]> = [];
  private version = 0;
  /** Called before each conditional put is evaluated (simulate a concurrent writer). */
  beforePut: ((key: string) => void) | null = null;

  async send(command: GetObjectCommand | PutObjectCommand): Promise<unknown> {
    if (command instanceof GetObjectCommand) {
      const obj = this.objects.get(command.input.Key!);
      if (!obj) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });
      return { ETag: obj.etag, Body: { transformToString: async () => obj.body } };
    }
    const input = command.input;
    this.puts.push(input);
    const key = input.Key!;
    this.beforePut?.(key);
    const existing = this.objects.get(key);
    if (input.IfNoneMatch === "*" && existing) throw this.preconditionFailed();
    if (input.IfMatch !== undefined && existing?.etag !== input.IfMatch) throw this.preconditionFailed();
    this.store(key, String(input.Body));
    return { ETag: this.objects.get(key)!.etag };
  }

  store(key: string, body: string): void {
    this.version += 1;
    this.objects.set(key, { body, etag: `"v${this.version}"` });
  }

  private preconditionFailed(): Error {
    return Object.assign(new Error("At least one of the pre-conditions you specified did not hold"), {
      name: "PreconditionFailed",
      $metadata: { httpStatusCode: 412 },
    });
  }
}

describe("S3ControlDocuments", () => {
  const doc = ControlDocs.appSecrets("app_1");
  const key = "control/apps/app_1/secrets.json";

  test("creates with IfNoneMatch:* and updates with IfMatch on the read ETag", async () => {
    const s3 = new FakeS3();
    const docs = new S3ControlDocuments(s3, "bucket", { backoffMs: 0 });
    expect(await docs.read(doc)).toEqual({});

    await docs.update(doc, (cur) => ({ ...cur, A: "1" }));
    expect(s3.puts[0]).toMatchObject({ Bucket: "bucket", Key: key, IfNoneMatch: "*", ContentType: "application/json" });
    expect(s3.puts[0]!.IfMatch).toBeUndefined();
    expect(s3.puts[0]!.ServerSideEncryption).toBeUndefined();

    const etag = s3.objects.get(key)!.etag;
    await docs.update(doc, (cur) => ({ ...cur, B: "2" }));
    expect(s3.puts[1]).toMatchObject({ Key: key, IfMatch: etag });
    expect(s3.puts[1]!.IfNoneMatch).toBeUndefined();
    expect(await docs.read(doc)).toEqual({ A: "1", B: "2" });
  });

  test("only NoSuchKey reads as empty: a missing bucket or ETag-less response fails loudly", async () => {
    const noBucket: S3Sender = {
      send: async () => {
        throw Object.assign(new Error("NoSuchBucket"), { name: "NoSuchBucket", $metadata: { httpStatusCode: 404 } });
      },
    };
    await expect(new S3ControlDocuments(noBucket, "missing").read(doc)).rejects.toThrow("NoSuchBucket");

    const noEtag: S3Sender = { send: async () => ({ Body: { transformToString: async () => "{}" } }) };
    await expect(new S3ControlDocuments(noEtag, "bucket").read(doc)).rejects.toThrow(/no ETag/);
  });

  test("documents that would exceed the IAP's read limit are refused (413) and the previous value is kept", async () => {
    const big = "x".repeat(600 * 1024);
    const s3Docs = new S3ControlDocuments(new FakeS3(), "bucket", { backoffMs: 0 });
    const fsDir = mkdtempSync(join(tmpdir(), "easier-docs-size-"));
    try {
      for (const docs of [s3Docs, new FsControlDocuments(fsDir)]) {
        await docs.update(doc, (cur) => ({ ...cur, A: big }));
        await expect(docs.update(doc, (cur) => ({ ...cur, B: big }))).rejects.toMatchObject({
          code: "document_too_large",
          status: 413,
        });
        expect(Object.keys(await docs.read(doc))).toEqual(["A"]);
        await expect(docs.write(doc, { A: big, B: big })).rejects.toMatchObject({ code: "document_too_large" });
        // Exactly at the limit is fine: {"A":"…"} is 8 bytes of JSON overhead.
        await docs.write(doc, { A: "y".repeat(LIMITS.controlDocumentBytes - 8) });
      }
    } finally {
      rmSync(fsDir, { recursive: true, force: true });
    }
  });

  test("retries a 409 ConditionalRequestConflict like a 412", async () => {
    const s3 = new FakeS3();
    const docs = new S3ControlDocuments(s3, "bucket", { backoffMs: 0 });
    let conflicts = 1;
    s3.beforePut = () => {
      if (conflicts-- > 0) {
        throw Object.assign(new Error("conflict"), {
          name: "ConditionalRequestConflict",
          $metadata: { httpStatusCode: 409 },
        });
      }
    };
    await docs.update(doc, (cur) => ({ ...cur, A: "1" }));
    expect(await docs.read(doc)).toEqual({ A: "1" });
    expect(s3.puts).toHaveLength(2);
  });

  test("retries on 412 by re-reading, so a concurrent writer's keys survive", async () => {
    const s3 = new FakeS3();
    const docs = new S3ControlDocuments(s3, "bucket", { backoffMs: 0 });
    await docs.update(doc, () => ({ A: "1" }));

    let raced = false;
    s3.beforePut = (k) => {
      if (raced) return;
      raced = true;
      s3.store(k, JSON.stringify({ A: "1", OTHER: "x" }));
    };
    const result = await docs.update(doc, (cur) => ({ ...cur, B: "2" }));
    expect(result).toEqual({ A: "1", OTHER: "x", B: "2" });
    expect(s3.puts).toHaveLength(3);
    expect(JSON.parse(s3.objects.get(key)!.body)).toEqual({ A: "1", OTHER: "x", B: "2" });
  });

  test("retries a create that loses the race (IfNoneMatch -> 412 -> IfMatch)", async () => {
    const s3 = new FakeS3();
    const docs = new S3ControlDocuments(s3, "bucket", { backoffMs: 0 });
    let raced = false;
    s3.beforePut = (k) => {
      if (raced) return;
      raced = true;
      s3.store(k, JSON.stringify({ FIRST: "1" }));
    };
    await docs.update(doc, (cur) => ({ ...cur, B: "2" }));
    expect(s3.puts[0]!.IfNoneMatch).toBe("*");
    expect(s3.puts[1]!.IfMatch).toBe('"v1"');
    expect(await docs.read(doc)).toEqual({ FIRST: "1", B: "2" });
  });

  test("gives up after maxAttempts and rethrows non-conflict errors immediately", async () => {
    const s3 = new FakeS3();
    const docs = new S3ControlDocuments(s3, "bucket", { backoffMs: 0, maxAttempts: 3 });
    s3.beforePut = (k) => s3.store(k, "{}");
    await expect(docs.update(doc, (cur) => ({ ...cur, A: "1" }))).rejects.toMatchObject({ name: "PreconditionFailed" });
    expect(s3.puts).toHaveLength(3);

    s3.beforePut = () => {
      throw Object.assign(new Error("denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
    };
    s3.puts.length = 0;
    await expect(docs.update(doc, (cur) => cur)).rejects.toMatchObject({ name: "AccessDenied" });
    expect(s3.puts).toHaveLength(1);
  });

  test("write replaces unconditionally", async () => {
    const s3 = new FakeS3();
    const docs = new S3ControlDocuments(s3, "bucket");
    await docs.write(ControlDocs.connectorSecrets(), { gh: "tok" });
    expect(s3.puts[0]).toMatchObject({ Key: "control/connector-secrets.json", ContentType: "application/json" });
    expect(s3.puts[0]!.IfMatch).toBeUndefined();
    expect(s3.puts[0]!.IfNoneMatch).toBeUndefined();
    expect(await docs.read(ControlDocs.connectorSecrets())).toEqual({ gh: "tok" });
  });
});
