import { CONTROL_PLANE_URL } from "./apps.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;

  constructor(status: number, code: string, message: string, body: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

let getToken: () => string = () => "";
let unauthorizedHandler: () => void = () => {};

export function configureApi(options: { readonly getToken: () => string; readonly onUnauthorized: () => void }): void {
  getToken = options.getToken;
  unauthorizedHandler = options.onUnauthorized;
}

async function parseBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

export function toApiError(status: number, body: unknown): ApiError {
  const b = (body ?? {}) as { error?: unknown; message?: unknown; raw?: unknown };
  const code = typeof b.error === "string" ? b.error : `http_${status}`;
  const message =
    typeof b.message === "string"
      ? b.message
      : typeof b.error === "string"
        ? b.error
        : typeof b.raw === "string" && b.raw
          ? b.raw
          : `Request failed (${status})`;
  return new ApiError(status, code, message, body);
}

/** Authenticated fetch against the Control Plane; throws ApiError on non-2xx responses. */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = getToken();
  const res = await fetch(`${CONTROL_PLANE_URL}${path}`, {
    credentials: "include",
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  if (res.ok) return res;
  const error = toApiError(res.status, await parseBody(res));
  if (res.status === 401) unauthorizedHandler();
  throw error;
}

export async function apiRequest<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(path, init);
  return (await parseBody(res)) as T;
}

export function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    const findings = (err.body as { findings?: Array<{ file: string; line: number }> } | null)?.findings;
    if (Array.isArray(findings) && findings.length > 0) {
      return `${err.message} (${findings.map((f) => `${f.file}:${f.line}`).join(", ")})`;
    }
    return err.message;
  }
  if (err instanceof Error && !(err instanceof TypeError)) return err.message;
  return `Cannot reach Control Plane at ${CONTROL_PLANE_URL}.`;
}
