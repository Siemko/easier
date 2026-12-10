import { DomainError } from "../errors.ts";
import { formatBytes, LIMITS } from "../limits.ts";

function tooLarge(limit: number): DomainError {
  return new DomainError("payload_too_large", 413, `Request body exceeds the ${formatBytes(limit)} limit`, {
    limit_bytes: limit,
  });
}

/**
 * Reads the request body, failing with 413 as soon as more than `limit` bytes have arrived. The declared
 * Content-Length is only used to reject early; chunked bodies are counted as they stream in.
 */
export async function readBody(req: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(req.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > limit) throw tooLarge(limit);
  if (!req.body) return new Uint8Array(0);

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw tooLarge(limit);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function readText(req: Request, limit: number): Promise<string> {
  return new TextDecoder().decode(await readBody(req, limit));
}

/** Parses a JSON object body; returns null for empty, invalid or non-object JSON. Oversized bodies throw 413. */
export async function readJson<T extends object>(
  req: Request,
  limit: number = LIMITS.jsonBodyBytes,
): Promise<Partial<T> | null> {
  const text = await readText(req, limit);
  if (!text) return null;
  try {
    const body = JSON.parse(text) as unknown;
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Partial<T>) : null;
  } catch {
    return null;
  }
}

/** `value` if it is a string, else undefined. JSON bodies are untrusted: use this instead of trusting `readJson<T>`. */
export function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** `value` if it is an array of strings, else undefined. */
export function optionalStringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : undefined;
}

/** Parses a urlencoded/multipart form; returns null when the body isn't a valid form. Oversized bodies throw 413. */
export async function readForm(
  req: Request,
  limit: number = LIMITS.formBodyBytes,
): Promise<Awaited<ReturnType<Request["formData"]>> | null> {
  const bytes = await readBody(req, limit);
  const contentType = req.headers.get("content-type") ?? "";
  return new Response(bytes, { headers: { "Content-Type": contentType } }).formData().catch(() => null);
}
