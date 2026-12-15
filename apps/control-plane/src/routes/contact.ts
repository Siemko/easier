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
import { sendEmail } from "../mailer.ts";
import { reporterAddressKey } from "./abuse.ts";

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
    // Looks like success to the bot; nothing is sent or counted.
    if (isHoneypotFilled(body)) return jsonResponse({ ok: true });
    const parsed = parseDesignPartner(body);
    if (!parsed.ok) {
      return jsonResponse({ error: "invalid_field", field: parsed.field, message: parsed.message }, 400);
    }
    const allowed = limiter.take(reporterAddressKey(req));
    if (!allowed.ok) {
      return jsonResponse(
        {
          error: "rate_limited",
          message: "Too many requests from here. Try again later.",
          retry_after_s: allowed.retryAfterS,
        },
        429,
        { "Retry-After": String(allowed.retryAfterS) },
      );
    }

    const email = designPartnerEmail(parsed.value, recipients);
    try {
      const provider = await send(email);
      // Local development without a mail provider: nothing to send to (production throws instead).
      if (!provider) console.log(`[contact] no email provider configured; "${email.subject}" was not sent`);
    } catch (err) {
      // Never the message: it's the visitor's. The error says why (throttled, rejected, timed out).
      const why = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      console.error(`[contact] sending a design-partner request failed: ${why}`);
      return jsonResponse(
        { error: "send_failed", message: "We couldn't send your message. Try again in a minute." },
        502,
      );
    }
    return jsonResponse({ ok: true });
  });
}
