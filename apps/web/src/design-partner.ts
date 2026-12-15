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
  /** The hidden honeypot: people leave it empty. */
  readonly website: string;
}

export type FormField = "name" | "email" | "company" | "teamSize" | "message";

export const EMPTY_FORM: DesignPartnerForm = { name: "", email: "", company: "", teamSize: "", message: "", website: "" };

const EMAIL_RE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

/** The first problem with the form, for people, or null when it can be sent. */
export function validateDesignPartner(form: DesignPartnerForm): { readonly field: FormField; readonly message: string } | null {
  if (!form.name.trim()) return { field: "name", message: "Enter your name." };
  const email = form.email.trim();
  if (!email || email.length > FIELD_LIMITS.email || !EMAIL_RE.test(email)) {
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

/** Sends the form; never throws. */
export async function submitDesignPartner(
  form: DesignPartnerForm,
  request: typeof apiRequest = apiRequest,
): Promise<SubmitResult> {
  try {
    await request(DESIGN_PARTNER_PATH, {
      method: "POST",
      body: JSON.stringify({
        name: form.name.trim(),
        email: form.email.trim(),
        company: form.company.trim(),
        team_size: form.teamSize,
        message: form.message.trim(),
        website: form.website,
      }),
    });
    return { kind: "sent" };
  } catch (err) {
    return describeSubmitError(err);
  }
}

export function describeSubmitError(err: unknown): SubmitResult {
  if (!(err instanceof ApiError)) {
    return { kind: "error", message: "We couldn't reach Easier. Check your connection and try again." };
  }
  if (err.status === 503) return { kind: "unavailable" };
  if (err.status === 429) {
    const seconds = Number((err.body as { retry_after_s?: unknown } | null)?.retry_after_s);
    const minutes = Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds / 60) : 0;
    const when = minutes > 1 ? `in ${minutes} minutes` : minutes === 1 ? "in a minute" : "later";
    return { kind: "error", message: `You've sent this form a few times already. Try again ${when}.` };
  }
  if (err.status === 400 && err.code === "invalid_field") {
    const field = API_FIELDS[String((err.body as { field?: unknown } | null)?.field)];
    return { kind: "error", message: err.message, ...(field ? { field } : {}) };
  }
  if (err.status === 502) return { kind: "error", message: "We couldn't send your message. Try again in a minute." };
  return { kind: "error", message: "Something went wrong on our side. Try again in a minute." };
}
