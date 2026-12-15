import { readJson, readText } from "../http/body.ts";
import type { AppContext, AppRouter } from "../http/context.ts";
import { jsonResponse } from "../http/respond.ts";

/** A Polar delivery is a few KB; anything far bigger isn't one. */
const WEBHOOK_BODY_BYTES = 1024 * 1024;

/**
 * Billing (billing.ts, docs/operations/billing.md): checkout and the customer portal for the signed-in person, and
 * Polar's webhook. All of it answers 404 `billing_off` while billing isn't configured (`EASIER_POLAR`).
 */
export function registerBillingRoutes(router: AppRouter, ctx: AppContext): void {
  const off = () => jsonResponse({ error: "billing_off", message: "Billing isn't set up on this deployment." }, 404);

  router.post("/v1/billing/checkout", "session", async ({ req, session }) => {
    const billing = ctx.config.billing;
    if (!billing) return off();
    if (session.actorType === "agent") {
      return jsonResponse({ error: "agents_cannot_manage_billing", message: "Only a person can change the plan." }, 403);
    }
    const body = await readJson<{ interval: unknown }>(req);
    const interval = body?.interval ?? "month";
    if (interval !== "month" && interval !== "year") {
      return jsonResponse({ error: "invalid_interval", message: 'interval must be "month" or "year"' }, 400);
    }
    return jsonResponse({ url: await billing.checkout(session.user, interval) });
  });

  router.post("/v1/billing/portal", "session", async ({ session }) => {
    const billing = ctx.config.billing;
    if (!billing) return off();
    if (session.actorType === "agent") {
      return jsonResponse({ error: "agents_cannot_manage_billing", message: "Only a person can change the plan." }, 403);
    }
    return jsonResponse({ url: await billing.portal(session.user) });
  });

  // Polar's deliveries: the signature is verified (by the SDK) against the raw body before anything is read from it.
  router.post("/v1/billing/polar/webhook", "public", async ({ req }) => {
    const billing = ctx.config.billing;
    if (!billing) return off();
    const body = await readText(req, WEBHOOK_BODY_BYTES);
    const outcome = await billing.handleWebhook(body, req.headers);
    return jsonResponse(outcome.body, outcome.status);
  });
}
