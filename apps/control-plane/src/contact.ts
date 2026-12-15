import { isEmailAddress as isAcceptedAddress } from "@easier/schema/email";
import { escapeHtml, type Email } from "./mailer.ts";

/**
 * The landing page's design-partner form (`POST /v1/contact/design-partner`, docs/operations/contact-form.md): what a
 * submission may contain, the email it becomes, and its rate limits. The web form (apps/web/src/design-partner.ts)
 * mirrors the field limits and team sizes, so keep the two in step.
 */

/** Longest accepted value per field, in characters (UTF-16 code units, as the browser's `maxlength` counts). */
export const DESIGN_PARTNER_FIELD_LIMITS = {
  name: 100,
  email: 254,
  company: 120,
  message: 2000,
} as const;

export const TEAM_SIZES = ["1-10", "11-50", "51-200", "201-1000", "1000+"] as const;
export type TeamSize = (typeof TEAM_SIZES)[number];

/**
 * The form's hidden field: people never see or fill it, form-filling bots do. A name no browser autofill or password
 * manager recognises (unlike "website" or "url"), so a person's browser never fills it in for them.
 */
export const HONEYPOT_FIELD = "hp_contact_url";

export interface DesignPartnerRequest {
  readonly name: string;
  readonly email: string;
  readonly company: string;
  readonly teamSize: TeamSize;
  readonly message: string;
}

export type DesignPartnerField = "name" | "email" | "company" | "team_size" | "message";

export type ParsedDesignPartner =
  | { readonly ok: true; readonly value: DesignPartnerRequest }
  | { readonly ok: false; readonly field: DesignPartnerField; readonly message: string };

/** Control characters and bidi overrides: never wanted in a one-line value (it ends up in the subject). */
const ONE_LINE_JUNK = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g;
/** The same in a multi-line value, except newlines and tabs. */
const MULTI_LINE_JUNK = /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g;

const oneLine = (raw: unknown): string => (typeof raw === "string" ? raw.replace(ONE_LINE_JUNK, " ").trim() : "");
const multiLine = (raw: unknown): string =>
  typeof raw === "string" ? raw.replace(/\r\n?/g, "\n").replace(MULTI_LINE_JUNK, "").trim() : "";

/**
 * A dot-atom local part and an LDH domain (packages/schema/src/email.ts, shared with the web form): no quotes, angle
 * brackets, commas, semicolons or whitespace, so the visitor's address can't add a display name or a second address
 * to the Reply-To header.
 */
export const isEmailAddress = (s: string): boolean => s.length <= DESIGN_PARTNER_FIELD_LIMITS.email && isAcceptedAddress(s);

/** Whether the hidden field came back filled in (a bot): the caller pretends it worked and sends nothing. */
export function isHoneypotFilled(body: Readonly<Record<string, unknown>>): boolean {
  const value = body[HONEYPOT_FIELD];
  return typeof value === "string" ? value.trim() !== "" : value !== undefined && value !== null;
}

/**
 * Validates a submission's JSON body (`name`, `email`, `company`, `team_size`, `message`), with a message for people
 * naming the first field that's wrong. Over-long values are refused rather than cut: the form caps them already, so
 * only a hand-made request gets here.
 */
export function parseDesignPartner(body: Readonly<Record<string, unknown>>): ParsedDesignPartner {
  const L = DESIGN_PARTNER_FIELD_LIMITS;
  const fail = (field: DesignPartnerField, message: string): ParsedDesignPartner => ({ ok: false, field, message });
  const name = oneLine(body["name"]);
  if (!name) return fail("name", "Enter your name.");
  if (name.length > L.name) return fail("name", `Keep your name under ${L.name} characters.`);
  const email = oneLine(body["email"]).toLowerCase();
  if (!isEmailAddress(email)) return fail("email", "Enter a valid work email address, like you@company.com.");
  const company = oneLine(body["company"]);
  if (!company) return fail("company", "Enter your company's name.");
  if (company.length > L.company) return fail("company", `Keep the company name under ${L.company} characters.`);
  const teamSize = body["team_size"];
  if (typeof teamSize !== "string" || !(TEAM_SIZES as readonly string[]).includes(teamSize)) {
    return fail("team_size", "Choose your team size.");
  }
  const message = multiLine(body["message"]);
  if (!message) return fail("message", "Tell us what your teams would build.");
  if (message.length > L.message) {
    return fail("message", `Keep it under ${L.message.toLocaleString("en-US")} characters.`);
  }
  return { ok: true, value: { name, email, company, teamSize: teamSize as TeamSize, message } };
}

/**
 * `EASIER_CONTACT_EMAIL`: where submissions go (comma-separated for several). Read on every request; empty (or no
 * valid address): the form is off and the endpoint answers 503. Never committed: the repository is public.
 */
export function contactRecipients(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  return (env["EASIER_CONTACT_EMAIL"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(isEmailAddress);
}

/** The email to the team: plain text and simple HTML, every field escaped, replies going to the visitor. */
export function designPartnerEmail(req: DesignPartnerRequest, to: readonly string[]): Email {
  const rows: ReadonlyArray<readonly [string, string]> = [
    ["Name", req.name],
    ["Work email", req.email],
    ["Company", req.company],
    ["Team size", req.teamSize],
  ];
  const text = [
    "A design-partner request from the landing page.",
    "",
    ...rows.map(([k, v]) => `${k}: ${v}`),
    "",
    "What would your teams build?",
    req.message,
    "",
    `Reply to this email to answer ${req.name} directly.`,
  ].join("\n");
  const cell = "padding:4px 12px 4px 0;color:#6b7280;vertical-align:top;";
  const html = `
    <div style="font-family:system-ui,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#111827;">
      <h2 style="margin:0 0 12px;">Design-partner request</h2>
      <table style="border-collapse:collapse;width:100%;font-size:14px;margin-bottom:16px;">
        ${rows.map(([k, v]) => `<tr><td style="${cell}">${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`).join("\n        ")}
      </table>
      <p style="margin:0 0 6px;color:#6b7280;font-size:14px;">What would your teams build?</p>
      <div style="background:#f3f4f6;border-radius:8px;padding:12px 14px;font-size:14px;white-space:pre-wrap;">${escapeHtml(req.message)}</div>
      <p style="margin:16px 0 0;color:#6b7280;font-size:12px;">Reply to this email to answer ${escapeHtml(req.name)} directly.</p>
    </div>
  `;
  return { to, subject: `Design partner: ${req.company}`, text, html, replyTo: [req.email] };
}

export interface RateLimits {
  /** Submissions one address (an IPv4 address or IPv6 /64) may make per window. */
  readonly perAddress: number;
  /** Submissions everyone together may make per window. */
  readonly global: number;
  readonly windowMs: number;
}

/** A few tries per visitor, and a ceiling on the team's inbox, per hour. */
export const DESIGN_PARTNER_RATE_LIMITS: RateLimits = { perAddress: 5, global: 30, windowMs: 60 * 60_000 };

/** Addresses remembered at most; past this, ones with no recent hit go first, then the oldest. */
const MAX_TRACKED_ADDRESSES = 10_000;

/**
 * Sliding-window limits per address and overall, in memory: they're per control-plane task (with N tasks the overall
 * ceiling is N times `global`) and start over when a task restarts. Enough for a contact form whose worst case is
 * mail to the team; anything that needs a shared count should use the database, like abuse reports.
 */
export class SlidingWindowLimiter {
  private readonly byAddress = new Map<string, number[]>();
  private all: number[] = [];

  constructor(
    private readonly limits: RateLimits,
    private readonly now: () => number = Date.now,
  ) {}

  /** Counts an attempt from `address` unless it's over a limit; otherwise says when to try again (seconds). */
  take(
    address: string,
  ): { readonly ok: true } | { readonly ok: false; readonly scope: "address" | "global"; readonly retryAfterS: number } {
    const now = this.now();
    const since = now - this.limits.windowMs;
    const mine = (this.byAddress.get(address) ?? []).filter((t) => t > since);
    this.all = this.all.filter((t) => t > since);
    const retryAfter = (hits: readonly number[]) =>
      Math.max(1, Math.ceil((hits[0]! + this.limits.windowMs - now) / 1000));
    if (mine.length >= this.limits.perAddress) {
      this.byAddress.set(address, mine);
      return { ok: false, scope: "address", retryAfterS: retryAfter(mine) };
    }
    if (this.all.length >= this.limits.global) return { ok: false, scope: "global", retryAfterS: retryAfter(this.all) };
    mine.push(now);
    this.all.push(now);
    this.byAddress.delete(address); // re-inserted last: Map order is then least recently used first
    this.byAddress.set(address, mine);
    if (this.byAddress.size > MAX_TRACKED_ADDRESSES) this.prune(since);
    return { ok: true };
  }

  private prune(since: number): void {
    for (const [key, hits] of this.byAddress) if (hits[hits.length - 1]! <= since) this.byAddress.delete(key);
    for (const key of this.byAddress.keys()) {
      if (this.byAddress.size <= MAX_TRACKED_ADDRESSES) break;
      this.byAddress.delete(key);
    }
  }
}
