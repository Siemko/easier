import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { GetObjectCommand, PutObjectCommand, type GetObjectCommandOutput } from "@aws-sdk/client-s3";
import { DomainError } from "../errors.ts";
import { formatBytes, LIMITS } from "../limits.ts";

export type DocumentMap = Record<string, string>;

/** A logical control document shared with the data plane: a flat JSON map of strings. */
export type ControlDocument =
  | { readonly kind: "app-secrets"; readonly appId: string }
  | { readonly kind: "app-config"; readonly appId: string }
  | { readonly kind: "connector-secrets" };

const SAFE_APP_ID = /^[A-Za-z0-9_-]+$/;

function appDocument(kind: "app-secrets" | "app-config", appId: string): ControlDocument {
  if (!SAFE_APP_ID.test(appId)) throw new Error(`invalid app id for control document: ${JSON.stringify(appId)}`);
  return { kind, appId };
}

export const ControlDocs = {
  /** Sensitive per-app values (webhook signing secrets, runtime env). */
  appSecrets: (appId: string): ControlDocument => appDocument("app-secrets", appId),
  /** Effective non-sensitive runtime config (schema defaults + overrides). */
  appConfig: (appId: string): ControlDocument => appDocument("app-config", appId),
  /** Connector name → upstream credential. */
  connectorSecrets: (): ControlDocument => ({ kind: "connector-secrets" }),
};

/**
 * Storage for documents both the control plane and the IAP must see. Local dev shares a directory;
 * production shares the environment's S3 bucket.
 */
export interface ControlDocuments {
  /** Missing documents read as `{}`. */
  read(doc: ControlDocument): Promise<DocumentMap>;
  /**
   * Atomic read-modify-write; concurrent updates never lose each other's keys. Returns the stored value.
   * `mutate` may run more than once (on write conflicts), so it must be a pure function of its input.
   */
  update(doc: ControlDocument, mutate: (current: DocumentMap) => DocumentMap): Promise<DocumentMap>;
  /** Unconditional full replace. */
  write(doc: ControlDocument, value: DocumentMap): Promise<void>;
}

/** Relative filesystem path under the storage dir (the layout the dev IAP and local runtime read). */
export function documentFsPath(doc: ControlDocument): string {
  switch (doc.kind) {
    case "app-secrets":
      return join("apps", doc.appId, "secrets.json");
    case "app-config":
      return join("apps", doc.appId, "config.json");
    case "connector-secrets":
      return join("_control", "connector-secrets.json");
  }
}

/** S3 key; kept outside the `apps/<id>/{static,releases}/` prefixes the IAP serves publicly. */
export function documentS3Key(doc: ControlDocument): string {
  switch (doc.kind) {
    case "app-secrets":
      return `control/apps/${doc.appId}/secrets.json`;
    case "app-config":
      return `control/apps/${doc.appId}/config.json`;
    case "connector-secrets":
      return "control/connector-secrets.json";
  }
}

function parseDocument(text: string, where: string): DocumentMap {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`control document ${where} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`control document ${where} is not a JSON object`);
  }
  const out: DocumentMap = {};
  for (const [k, v] of Object.entries(parsed)) if (typeof v === "string") out[k] = v;
  return out;
}

/**
 * Every write goes through here, so the size limit is enforced on the merged document before anything is
 * stored: an oversized write fails with 413 and the previous document stays intact.
 */
function serialize(value: DocumentMap): string {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text, "utf8") > LIMITS.controlDocumentBytes) {
    throw new DomainError(
      "document_too_large",
      413,
      `Stored values may total at most ${formatBytes(LIMITS.controlDocumentBytes)} per document`,
      { limit_bytes: LIMITS.controlDocumentBytes },
    );
  }
  return text;
}

/** Runs tasks for the same key one at a time, in call order. */
class KeyedQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const result = prev.then(task, task);
    const tail = result.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }
}

export class FsControlDocuments implements ControlDocuments {
  private readonly queue = new KeyedQueue();

  constructor(private readonly storageDir: string) {}

  read(doc: ControlDocument): Promise<DocumentMap> {
    return this.readPath(this.path(doc));
  }

  update(doc: ControlDocument, mutate: (current: DocumentMap) => DocumentMap): Promise<DocumentMap> {
    const path = this.path(doc);
    return this.queue.run(path, async () => {
      const next = mutate(await this.readPath(path));
      await this.writeAtomic(path, next);
      return next;
    });
  }

  write(doc: ControlDocument, value: DocumentMap): Promise<void> {
    const path = this.path(doc);
    return this.queue.run(path, () => this.writeAtomic(path, value));
  }

  private path(doc: ControlDocument): string {
    return join(this.storageDir, documentFsPath(doc));
  }

  private async readPath(path: string): Promise<DocumentMap> {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw err;
    }
    return parseDocument(text, path);
  }

  private async writeAtomic(path: string, value: DocumentMap): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, serialize(value), { mode: 0o600 });
      await rename(tmp, path);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }
}

/** The subset of `S3Client` the S3 adapter needs (lets tests inject a fake). */
export interface S3Sender {
  send(command: GetObjectCommand | PutObjectCommand): Promise<unknown>;
}

interface S3ErrorLike {
  readonly name?: string;
  readonly Code?: string;
  readonly $metadata?: { readonly httpStatusCode?: number };
}

function s3ErrorStatus(err: unknown): number | undefined {
  return (err as S3ErrorLike | null)?.$metadata?.httpStatusCode;
}

/** Only a missing key reads as an empty document; e.g. NoSuchBucket (also 404) is a misconfiguration and must fail. */
function isNotFound(err: unknown): boolean {
  const e = err as S3ErrorLike | null;
  return e?.name === "NoSuchKey" || e?.Code === "NoSuchKey";
}

function isWriteConflict(err: unknown): boolean {
  const e = err as S3ErrorLike | null;
  const status = s3ErrorStatus(err);
  return (
    status === 412 || status === 409 || e?.name === "PreconditionFailed" || e?.name === "ConditionalRequestConflict"
  );
}

export interface S3ControlDocumentsOptions {
  readonly maxAttempts?: number;
  readonly backoffMs?: number;
}

/**
 * Optimistic concurrency via S3 conditional writes: `IfMatch` on the ETag that was read, or `IfNoneMatch: *`
 * when the object did not exist. Encryption is left to the bucket's default SSE-KMS configuration.
 */
export class S3ControlDocuments implements ControlDocuments {
  private readonly queue = new KeyedQueue();
  private readonly maxAttempts: number;
  private readonly backoffMs: number;

  constructor(
    private readonly s3: S3Sender,
    private readonly bucket: string,
    options: S3ControlDocumentsOptions = {},
  ) {
    this.maxAttempts = options.maxAttempts ?? 5;
    this.backoffMs = options.backoffMs ?? 50;
  }

  async read(doc: ControlDocument): Promise<DocumentMap> {
    return (await this.readWithEtag(documentS3Key(doc))).value;
  }

  update(doc: ControlDocument, mutate: (current: DocumentMap) => DocumentMap): Promise<DocumentMap> {
    const key = documentS3Key(doc);
    // The in-process queue only avoids needless conflicts; correctness across tasks comes from the conditional put.
    return this.queue.run(key, async () => {
      for (let attempt = 1; ; attempt++) {
        const { value, etag } = await this.readWithEtag(key);
        const next = mutate({ ...value });
        try {
          await this.put(key, next, etag === undefined ? { IfNoneMatch: "*" } : { IfMatch: etag });
          return next;
        } catch (err) {
          if (!isWriteConflict(err) || attempt >= this.maxAttempts) throw err;
          await Bun.sleep(this.backoffMs * attempt * (0.5 + Math.random()));
        }
      }
    });
  }

  write(doc: ControlDocument, value: DocumentMap): Promise<void> {
    const key = documentS3Key(doc);
    return this.queue.run(key, () => this.put(key, value, {}));
  }

  private async readWithEtag(key: string): Promise<{ readonly value: DocumentMap; readonly etag?: string }> {
    let out: GetObjectCommandOutput;
    try {
      out = (await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }))) as GetObjectCommandOutput;
    } catch (err) {
      if (isNotFound(err)) return { value: {} };
      throw err;
    }
    // Without an ETag a later conditional write would be IfNoneMatch on an existing object and conflict forever.
    if (!out.ETag) throw new Error(`S3 returned no ETag for s3://${this.bucket}/${key}`);
    const text = (await out.Body?.transformToString("utf-8")) ?? "";
    return { value: text ? parseDocument(text, `s3://${this.bucket}/${key}`) : {}, etag: out.ETag };
  }

  private async put(
    key: string,
    value: DocumentMap,
    condition: { readonly IfMatch?: string; readonly IfNoneMatch?: string },
  ): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: serialize(value),
        ContentType: "application/json",
        ...condition,
      }),
    );
  }
}
