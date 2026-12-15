/**
 * One definition of "an email address we accept from a form", shared by the control plane (contact.ts) and the web
 * form (apps/web/src/design-partner.ts). No dependencies, so the landing page can import it without the rest of the
 * schema package.
 *
 * Stricter than RFC 5322 on purpose: a dot-atom local part (atext only, no quoted strings) and an LDH domain with at
 * least two labels. That rules out `<`, `>`, `"`, `,`, `;`, whitespace and comments, so the value can't smuggle a
 * display name or a second address into a header such as Reply-To.
 */

const ATEXT = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]";
const LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";

export const EMAIL_ADDRESS_RE = new RegExp(`^${ATEXT}+(?:\\.${ATEXT}+)*@${LABEL}(?:\\.${LABEL})+$`);

/** Longest address accepted (RFC 5321's path limit, less the angle brackets). */
export const EMAIL_ADDRESS_MAX = 254;

export function isEmailAddress(s: string): boolean {
  if (s.length > EMAIL_ADDRESS_MAX || !EMAIL_ADDRESS_RE.test(s)) return false;
  return s.indexOf("@") <= 64;
}
