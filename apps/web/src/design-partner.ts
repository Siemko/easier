import { isEmailAddress } from "@easier/schema/email";
import { ApiError, apiRequest } from "./api.ts";

/**
 * The landing page's design-partner form: its fields, the checks it makes before sending, and what the API's answers
 * mean for the visitor. The API (apps/control-plane/src/contact.ts) checks the same limits and team sizes; keep the
 * two in step.
 */

export const DESIGN_PARTNER_PATH = "/v1/contact/design-partner";

/** Where the form points people when it's off, and the Company card's secondary link. */
export const SETUP_GUIDE_URL = "https://github.com/Siemko/easier/tree/main/infra/byoc/cloudformation";

export const FIELD_LIMITS = { name: 100, email: 254, company: 120, message: 2000 } as const;

export const TEAM_SIZES: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: "1-10", label: "1–10 people" },
  { value: "11-50", label: "11–50 people" },
  { value: "51-200", label: "51–200 people" },
  { value: "201-1000", label: "201–1,000 people" },
  { value: "1000+", label: "More than 1,000 people" },
];

export interface DesignPartnerForm {
  readonly name: string;
  readonly email: string;
  readonly company: string;
  readonly teamSize: string;
  readonly message: string;
  /** The hidden honeypot (`hp_contact_url`, a name autofill doesn't know): people leave it empty. */
  readonly hpContactUrl: string;
}

export type FormField = "name" | "email" | "company" | "teamSize" | "message";

export const EMPTY_FORM: DesignPartnerForm = { name: "", email: "", company: "", teamSize: "", message: "", hpContactUrl: "" };

/** How long a send may take before the form gives up and offers a retry. */
export const SUBMIT_TIMEOUT_MS = 20_000;

/** The first problem with the form, for people, or null when it can be sent. */
export function validateDesignPartner(form: DesignPartnerForm): { readonly field: FormField; readonly message: string } | null {
  if (!form.name.trim()) return { field: "name", message: "Enter your name." };
  const email = form.email.trim();
  // The API's own check (packages/schema/src/email.ts): no display names, quotes, commas or spaces.
  if (!email || email.length > FIELD_LIMITS.email || !isEmailAddress(email)) {
    return { field: "email", message: "Enter a valid work email address, like you@company.com." };
  }
  if (!form.company.trim()) return { field: "company", message: "Enter your company's name." };
  if (!TEAM_SIZES.some((s) => s.value === form.teamSize)) return { field: "teamSize", message: "Choose your team size." };
  if (!form.message.trim()) return { field: "message", message: "Tell us what your teams would build." };
  return null;
}

export type SubmitResult =
  | { readonly kind: "sent" }
  /** No recipient is configured: the form is off. */
  | { readonly kind: "unavailable" }
  | { readonly kind: "error"; readonly message: string; readonly field?: FormField };

const API_FIELDS: Readonly<Record<string, FormField>> = {
  name: "name",
  email: "email",
  company: "company",
  team_size: "teamSize",
  message: "message",
};

/** An abort signal that fires after `ms`: `AbortSignal.timeout` where the browser has it (Safari 16+), else a timer. */
function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

/** Sends the form, giving up after `timeoutMs`; never throws. */
export async function submitDesignPartner(
  form: DesignPartnerForm,
  request: typeof apiRequest = apiRequest,
  timeoutMs: number = SUBMIT_TIMEOUT_MS,
): Promise<SubmitResult> {
  try {
    await request(DESIGN_PARTNER_PATH, {
      method: "POST",
      signal: timeoutSignal(timeoutMs),
      body: JSON.stringify({
        name: form.name.trim(),
        email: form.email.trim(),
        company: form.company.trim(),
        team_size: form.teamSize,
        message: form.message.trim(),
        hp_contact_url: form.hpContactUrl,
      }),
    });
    return { kind: "sent" };
  } catch (err) {
    return describeSubmitError(err);
  }
}

const isTimeout = (err: unknown): boolean =>
  typeof err === "object" && err !== null && ["TimeoutError", "AbortError"].includes((err as { name?: unknown }).name as string);

export function describeSubmitError(err: unknown): SubmitResult {
  if (isTimeout(err)) {
    return { kind: "error", message: "Sending is taking too long. Check your connection and try again." };
  }
  if (!(err instanceof ApiError)) {
    return { kind: "error", message: "We couldn't reach Easier. Check your connection and try again." };
  }
  // Only the API's own "no recipient configured" means the form is off; any other 503 (a deploy, a busy load
  // balancer) is worth retrying.
  if (err.status === 503 && err.code === "contact_unavailable") return { kind: "unavailable" };
  if (err.status === 429) {
    const body = err.body as { retry_after_s?: unknown; scope?: unknown } | null;
    const seconds = Number(body?.retry_after_s);
    const minutes = Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds / 60) : 0;
    const when = minutes > 1 ? `in ${minutes} minutes` : minutes === 1 ? "in a minute" : "later";
    if (body?.scope === "global") {
      return { kind: "error", message: `We're getting a lot of requests right now — try again ${when}.` };
    }
    return { kind: "error", message: `Too many requests from your network. Try again ${when}.` };
  }
  if (err.status === 400 && err.code === "invalid_field") {
    const field = API_FIELDS[String((err.body as { field?: unknown } | null)?.field)];
    return { kind: "error", message: err.message, ...(field ? { field } : {}) };
  }
  if (err.status === 502) return { kind: "error", message: "We couldn't send your message. Try again in a minute." };
  return { kind: "error", message: "Something went wrong on our side. Try again in a minute." };
}
