/**
 * Billing's configuration (docs/operations/billing.md): `EASIER_POLAR`, the control-plane stack's Polar secret injected
 * whole (one JSON value, so the token, the webhook secret and the products always come from the same secret version):
 *
 *   {"server":"sandbox","access_token":"polar_oat_...","webhook_secret":"...",
 *    "pro_monthly_product_id":"<uuid>","pro_yearly_product_id":"<uuid>","legacy_product_ids":["<uuid>"]}
 *
 * `pro_yearly_product_id` is optional: without it only the monthly price is offered. `legacy_product_ids` (optional):
 * products that were Pro's before and still give Pro to the subscriptions on them (never offered at checkout).
 * Changing a product id without listing the old one here moves everyone subscribed to it to Free. Unset or empty: billing is off
 * (no checkout, the webhook answers 404, plan-limit refusals point at EASIER_UPGRADE_URL as before).
 */

export type PolarServer = "sandbox" | "production";

export interface PolarConfig {
  readonly server: PolarServer;
  readonly accessToken: string;
  readonly webhookSecret: string;
  readonly products: { readonly month: string; readonly year?: string; readonly legacy?: readonly string[] };
}

/** The products that give Pro, by billing interval. */
export type BillingInterval = "month" | "year";

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** Parses `EASIER_POLAR`: null when unset or empty; throws (a message without any secret) when malformed. */
export function parsePolarConfig(raw: string | undefined): PolarConfig | null {
  if (!raw || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("must be a JSON object (docs/operations/billing.md)");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("must be a JSON object (docs/operations/billing.md)");
  }
  const o = parsed as Record<string, unknown>;
  const server = str(o["server"]) || "production";
  if (server !== "sandbox" && server !== "production") throw new Error('server must be "sandbox" or "production"');
  const accessToken = str(o["access_token"]);
  const webhookSecret = str(o["webhook_secret"]);
  const month = str(o["pro_monthly_product_id"]);
  const year = str(o["pro_yearly_product_id"]);
  if (!accessToken) throw new Error("access_token is required");
  if (!webhookSecret) throw new Error("webhook_secret is required");
  if (!month) throw new Error("pro_monthly_product_id is required");
  if (year && year === month) throw new Error("pro_yearly_product_id must differ from pro_monthly_product_id");
  const rawLegacy = o["legacy_product_ids"] ?? [];
  if (!Array.isArray(rawLegacy) || rawLegacy.some((v) => typeof v !== "string")) {
    throw new Error("legacy_product_ids must be a list of product ids");
  }
  const legacy = [...new Set(rawLegacy.map(str).filter((v) => v && v !== month && v !== year))];
  return {
    server,
    accessToken,
    webhookSecret,
    products: { month, ...(year ? { year } : {}), ...(legacy.length > 0 ? { legacy } : {}) },
  };
}

/** Whether billing is on (`EASIER_POLAR` set); read on every call, like EASIER_UPGRADE_URL. */
export function billingConfigured(): boolean {
  return !!process.env["EASIER_POLAR"]?.trim();
}

/** The dashboard page where people upgrade and manage their plan (`WEB_ORIGIN` + Settings, the plan card). */
export function billingPageUrl(): string {
  const origin = (process.env["WEB_ORIGIN"] ?? "http://localhost:3000").split(",")[0]!.trim().replace(/\/+$/, "");
  return `${origin}/settings#plan`;
}
