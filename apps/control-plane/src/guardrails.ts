import type { Visibility } from "@easier/schema";
import { DomainError } from "./errors.ts";
import { DEFAULT_PLAN, isBilledPlan, isPlanId, type PlanId } from "./plans.ts";

/**
 * Consumer / free email domains where sharing an app with "org" (`Anyone at <domain>`) effectively makes it reachable
 * by anyone on the internet who creates a free mailbox there. Kept lowercase; checked against `org_domain`.
 */
export const CONSUMER_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  // Google
  "gmail.com",
  "googlemail.com",
  // Microsoft
  "outlook.com",
  "hotmail.com",
  "hotmail.co.uk",
  "hotmail.fr",
  "hotmail.de",
  "hotmail.es",
  "hotmail.it",
  "live.com",
  "live.co.uk",
  "live.fr",
  "live.de",
  "msn.com",
  // Yahoo / AOL
  "yahoo.com",
  "yahoo.co.uk",
  "yahoo.fr",
  "yahoo.de",
  "yahoo.es",
  "yahoo.it",
  "yahoo.co.jp",
  "yahoo.ca",
  "yahoo.com.au",
  "ymail.com",
  "rocketmail.com",
  "aol.com",
  // Apple
  "icloud.com",
  "me.com",
  "mac.com",
  // Privacy / webmail providers
  "proton.me",
  "protonmail.com",
  "protonmail.ch",
  "pm.me",
  "tuta.io",
  "tuta.com",
  "tutanota.com",
  "tutanota.de",
  "fastmail.com",
  "fastmail.fm",
  "hey.com",
  "duck.com",
  "zoho.com",
  "zohomail.com",
  "gmx.com",
  "gmx.de",
  "gmx.net",
  "web.de",
  "mail.com",
  "yandex.com",
  "yandex.ru",
  "mail.ru",
  "inbox.ru",
  "bk.ru",
  "list.ru",
  // Regional large consumer domains
  "qq.com",
  "163.com",
  "126.com",
  "naver.com",
  "wp.pl",
  "o2.pl",
  "onet.pl",
  "interia.pl",
  "seznam.cz",
  "orange.fr",
  "free.fr",
  "laposte.net",
  "sfr.fr",
  "libero.it",
  "virgilio.it",
  "t-online.de",
  "freenet.de",
  "comcast.net",
  "verizon.net",
  "att.net",
  "sbcglobal.net",
  "cox.net",
  "charter.net",
  "btinternet.com",
  "sky.com",
  "virginmedia.com",
]);

export function isConsumerEmailDomain(domain: string): boolean {
  return CONSUMER_EMAIL_DOMAINS.has(domain.trim().toLowerCase());
}

/** Whether `visibility` on an app with `orgDomain` exposes it to strangers (public, or org-wide on a consumer domain). */
export function isPublicLikeVisibility(visibility: Visibility, orgDomain: string): boolean {
  return visibility === "public" || (visibility === "org" && isConsumerEmailDomain(orgDomain));
}

export type PublicSharingBlockReason = "public" | "consumer_org_domain";

/**
 * Returns why changing an app from `current` to `next` triggers the public-sharing guardrail, or null when it doesn't
 * (narrowing, staying at the same visibility, or org-wide sharing on a company domain).
 */
export function publicSharingGuardrailReason(
  current: Visibility,
  next: Visibility | undefined,
  orgDomain: string,
): PublicSharingBlockReason | null {
  if (!next || next === current) return null;
  if (next === "public") return "public";
  if (next === "org" && current === "restricted" && isConsumerEmailDomain(orgDomain)) {
    return "consumer_org_domain";
  }
  return null;
}

export interface PublicSharingEligibility {
  readonly allowed: boolean;
  readonly reason: "plan" | "approved" | "suspended" | "review_required";
  readonly plan: PlanId;
  readonly approved_at: string | null;
  readonly requested_at: string | null;
  readonly consumer_org_domain: boolean;
}

/**
 * Evaluates whether an account may make apps public (or org-wide on a consumer email domain). Operators' plans
 * (internal) pass automatically; on the self-serve plans (Free and Pro alike: paying isn't a review, the owner's
 * decision) the account needs an operator's approval. Suspended accounts never pass.
 */
export function evaluatePublicSharingEligibility(row: {
  readonly plan: string;
  readonly org_domain: string;
  readonly public_sharing_approved_at: number;
  readonly public_sharing_requested_at: number;
  readonly suspended_at: number;
}): PublicSharingEligibility {
  const plan: PlanId = isPlanId(row.plan) ? row.plan : DEFAULT_PLAN;
  const approved_at = row.public_sharing_approved_at > 0 ? new Date(row.public_sharing_approved_at).toISOString() : null;
  const requested_at =
    row.public_sharing_requested_at > 0 ? new Date(row.public_sharing_requested_at).toISOString() : null;
  const consumer_org_domain = isConsumerEmailDomain(row.org_domain);

  if (row.suspended_at > 0) {
    return { allowed: false, reason: "suspended", plan, approved_at, requested_at, consumer_org_domain };
  }
  if (!isBilledPlan(plan)) {
    return { allowed: true, reason: "plan", plan, approved_at, requested_at, consumer_org_domain };
  }
  if (row.public_sharing_approved_at > 0) {
    return { allowed: true, reason: "approved", plan, approved_at, requested_at, consumer_org_domain };
  }
  return { allowed: false, reason: "review_required", plan, approved_at, requested_at, consumer_org_domain };
}

export function publicSharingRefusedError(input: {
  readonly blockReason: PublicSharingBlockReason;
  readonly orgDomain: string;
  readonly self: boolean;
  readonly reviewRequested: boolean;
  readonly suspended?: boolean;
}): DomainError {
  if (input.suspended) {
    return new DomainError(
      "account_suspended",
      403,
      input.self ? "Your account is suspended and cannot widen sharing." : "This app's owner account is suspended.",
    );
  }
  const pendingNote = input.reviewRequested
    ? " Your review request is already pending."
    : " Request a review in the dashboard (Share dialog or Settings) or via POST /v1/me/public-sharing-review.";
  const message =
    input.blockReason === "consumer_org_domain"
      ? input.self
        ? `Sharing with everyone at ${input.orgDomain} opens the app to anyone with a ${input.orgDomain} address. New accounts need a quick operator review before sharing this widely. Share with specific people by email in the meantime.${pendingNote}`
        : `Sharing with everyone at ${input.orgDomain} opens the app to anyone with a ${input.orgDomain} address. This app's owner needs an operator review before sharing this widely.`
      : input.self
        ? `New accounts need a quick operator review before making apps public. Share with specific people by email in the meantime.${pendingNote}`
        : "This app's owner needs an operator review before making apps public.";

  return new DomainError("public_sharing_requires_review", 403, message, {
    reason: input.blockReason,
    ...(input.blockReason === "consumer_org_domain" ? { org_domain: input.orgDomain } : {}),
    review_requested: input.reviewRequested,
    request_review_path: "/v1/me/public-sharing-review",
  });
}

export function contentFlaggedError(input: {
  readonly summary: string;
  readonly context: "deploy" | "share";
  readonly reportId?: string;
}): DomainError {
  const detail = input.summary ? ` (${input.summary})` : "";
  const message =
    input.context === "deploy"
      ? `This release was refused by our automated safety scan${detail} and cannot go live on a public app. Remove the flagged content and redeploy, or contact the Easier team if this is a false positive.`
      : `This app's latest release was flagged by our automated safety scan${detail} and cannot be made public. Remove the flagged content and redeploy, or contact the Easier team if this is a false positive.`;
  return new DomainError("content_flagged", 422, message, {
    summary: input.summary,
    ...(input.reportId ? { report_id: input.reportId } : {}),
  });
}
