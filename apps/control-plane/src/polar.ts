import { createPolar, errors, webhooks } from "@polar-sh/sdk/2026-10";
import type { PolarConfig } from "./billing-config.ts";

/**
 * What billing asks of Polar (docs/operations/billing.md), through Polar's official SDK (`@polar-sh/sdk`, API version
 * 2026-10). Tests use a fake (testing/fake-polar.ts) with the same shape; webhook signatures are always verified by the
 * SDK's `validateEvent` (Standard Webhooks: HMAC-SHA256 over `id.timestamp.body`, 5 minutes of tolerance).
 */
export interface PolarApi {
  /** A checkout session for one of our products, tied to our user id (the Polar customer's external id). */
  createCheckout(input: {
    readonly productId: string;
    readonly externalCustomerId: string;
    readonly email: string;
    readonly successUrl: string;
    readonly returnUrl: string;
  }): Promise<{ readonly url: string }>;
  /** A short-lived customer portal session (cancel, invoices, payment method) of the customer with that external id. */
  createPortalSession(input: {
    readonly externalCustomerId: string;
    readonly returnUrl: string;
  }): Promise<{ readonly url: string }>;
  /** Every active subscription of the products, as Polar's API returns them (raw objects; billing.ts parses them). */
  listActiveSubscriptions(productIds: readonly string[]): AsyncIterable<unknown>;
  /** One subscription (raw), or null when Polar doesn't know it. */
  getSubscription(id: string): Promise<unknown | null>;
}

/** The SDK's client, created once per process. */
export function createPolarApi(config: PolarConfig): PolarApi {
  const polar = createPolar({ accessToken: config.accessToken, environment: config.server, timeout: 15 });
  return {
    async createCheckout(input) {
      const checkout = await polar.checkouts.create({
        products: [input.productId],
        external_customer_id: input.externalCustomerId,
        customer_email: input.email,
        success_url: input.successUrl,
        return_url: input.returnUrl,
      });
      return { url: checkout.url };
    },
    async createPortalSession(input) {
      const session = await polar.customerSessions.create({
        external_customer_id: input.externalCustomerId,
        return_url: input.returnUrl,
      });
      return { url: session.customer_portal_url };
    },
    listActiveSubscriptions(productIds) {
      return polar.subscriptions.iterList({ active: true, product_id: [...productIds], limit: 100 });
    },
    async getSubscription(id) {
      try {
        return await polar.subscriptions.get(id);
      } catch (err) {
        if (err instanceof errors.ResourceNotFound) return null;
        throw err;
      }
    },
  };
}

export type WebhookVerdict =
  | { readonly kind: "event"; readonly event: { readonly type: string; readonly data: unknown } }
  /** A bad or missing signature, or a timestamp more than 5 minutes off (403). */
  | { readonly kind: "unverified"; readonly reason: string }
  /** Signed, but of a type this SDK version doesn't know (202: Polar mustn't retry it). */
  | { readonly kind: "unknown_type"; readonly type: string | null }
  /** Signed, but not JSON (400). */
  | { readonly kind: "malformed" };

/** Verifies a delivery with the SDK (`webhooks.validateEvent`) against the raw body and the `webhook-*` headers. */
export async function verifyPolarWebhook(body: string, headers: Headers, secret: string): Promise<WebhookVerdict> {
  const signed = {
    "webhook-id": headers.get("webhook-id") ?? "",
    "webhook-timestamp": headers.get("webhook-timestamp") ?? "",
    "webhook-signature": headers.get("webhook-signature") ?? "",
  };
  try {
    const event = (await webhooks.validateEvent(body, signed, secret)) as { type: string; data: unknown };
    return { kind: "event", event };
  } catch (err) {
    if (err instanceof webhooks.PolarWebhookVerificationError) return { kind: "unverified", reason: err.message };
    if (err instanceof webhooks.PolarWebhookUnknownTypeError) {
      return { kind: "unknown_type", type: typeof err.eventType === "string" ? err.eventType : null };
    }
    if (err instanceof webhooks.PolarWebhookError) return { kind: "malformed" };
    throw err;
  }
}
