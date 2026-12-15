import {
  contactRecipients,
  DESIGN_PARTNER_RATE_LIMITS,
  designPartnerEmail,
  isHoneypotFilled,
  parseDesignPartner,
  SlidingWindowLimiter,
} from "../contact.ts";
import { readJson } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";
import { EmailRejectedError, sendEmail } from "../mailer.ts";
import { reporterAddressKey } from "./abuse.ts";

/**
 * What a failed send's log line says: the provider error's name, code and HTTP status, never its message (providers
 * echo addresses and the subject, i.e. what the visitor wrote, in theirs).
 */
export function describeSendError(err: unknown): string {
  if (err instanceof EmailRejectedError) {
    return [`${err.name} provider=${err.provider}`, err.code && `code=${err.code}`, err.status && `status=${err.status}`]
      .filter(Boolean)
      .join(" ");
  }
  if (!err || typeof err !== "object") return typeof err;
  const e = err as { name?: unknown; code?: unknown; $metadata?: { httpStatusCode?: unknown } };
  const parts = [typeof e.name === "string" ? e.name : "Error"];
  if (typeof e.code === "string" || typeof e.code === "number") parts.push(`code=${e.code}`);
  if (typeof e.$metadata?.httpStatusCode === "number") parts.push(`status=${e.$metadata.httpStatusCode}`);
  return parts.join(" ");
}

/**
 * The landing page's contact forms (docs/operations/contact-form.md). Public: the web app calls it cross-origin like
 * the magic-link request, with the same Origin rule.
 */
export function registerContactRoutes(router: AppRouter, ctx: AppContext): void {
  const limiter = new SlidingWindowLimiter(ctx.config.designPartnerRateLimits ?? DESIGN_PARTNER_RATE_LIMITS);
  // One attempt per send: the SDK's retry after a timeout could deliver it twice, and the visitor can retry.
  const send = ctx.config.emailSender ?? ((msg) => sendEmail(msg, { once: true }));

  router.post("/v1/contact/design-partner", "public", async ({ req }) => {
    // As /v1/auth/magic-link/request: other sites' pages may not post it; callers without an Origin (scripts) may.
    if (req.headers.get("origin") !== null && !ctx.isTrustedFormOrigin(req)) {
      return jsonResponse({ error: "forbidden_origin" }, 403);
    }
    const recipients = contactRecipients();
    if (recipients.length === 0) {
      return jsonResponse(
        { error: "contact_unavailable", message: "The design-partner form isn't available right now." },
        503,
      );
    }
    const body = await readJson<Record<string, unknown>>(req);
    if (!body) return jsonResponse({ error: "invalid_json", message: "Send the form as a JSON object." }, 400);
    // Looks like success to the bot; nothing is sent or counted. A count line only: nothing the bot sent.
    if (isHoneypotFilled(body)) {
      console.log("[contact] design-partner honeypot hit; dropped");
      return jsonResponse({ ok: true });
    }
    const parsed = parseDesignPartner(body);
    if (!parsed.ok) {
      return jsonResponse({ error: "invalid_field", field: parsed.field, message: parsed.message }, 400);
    }
    const allowed = limiter.take(reporterAddressKey(req));
    if (!allowed.ok) {
      // The overall ceiling means a flood (or real demand): worth a line to count. No address or field values.
      if (allowed.scope === "global") console.warn("[contact] design-partner global rate limit reached; refused");
      return jsonResponse(
        {
          error: "rate_limited",
          scope: allowed.scope,
          message:
            allowed.scope === "global"
              ? "We're getting a lot of requests right now. Try again later."
              : "Too many requests from here. Try again later.",
          retry_after_s: allowed.retryAfterS,
        },
        429,
        { "Retry-After": String(allowed.retryAfterS) },
      );
    }

    const email = designPartnerEmail(parsed.value, recipients);
    try {
      const provider = await send(email);
      // Local development without a mail provider: nothing to send to (production throws instead). No subject: it
      // carries the visitor's company.
      if (!provider) console.log("[contact] no email provider configured; a design-partner request was not sent");
    } catch (err) {
      console.error(`[contact] sending a design-partner request failed: ${describeSendError(err)}`);
      return jsonResponse(
        { error: "send_failed", message: "We couldn't send your message. Try again in a minute." },
        502,
      );
    }
    return jsonResponse({ ok: true });
  });
}
