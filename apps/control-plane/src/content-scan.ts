import { extname } from "node:path";
import { fileText, type DeployFiles } from "./files.ts";

export interface ContentSignal {
  readonly id: string;
  readonly file: string;
  readonly detail: string;
  readonly weight: number;
}

export interface ContentScan {
  readonly flagged: boolean;
  readonly score: number;
  readonly signals: readonly ContentSignal[];
}

/**
 * Total signal weight required to flag a release as likely phishing / credential harvesting.
 *
 * Signal weights are calibrated so single benign signals never trip the threshold:
 * - password_input:        2 (never flags alone; needs exfil, brand impersonation, PHP kit, or obfuscation)
 * - payment_card:          3 (never flags alone; needs external action, brand, exfil, or obfuscation)
 * - seed_phrase:           4 (never flags alone; needs external action, brand, exfil, or password)
 * - exfil_endpoint:        5 (only counted when release has password, card, or seed-phrase input)
 * - external_form_action:  2 (only counted when release has password, card, or seed-phrase input)
 * - brand_impersonation:   3 (only counted when release has password, card, seed-phrase, or obfuscated HTML)
 * - php_kit:             4-5 (PHP mail/$_POST credential collector, kit filenames, or antibot cloakers)
 * - obfuscated_html:       3 (HTML atob/unescape/eval with >300-char encoded blob + form/credential/brand)
 */
export const FLAG_THRESHOLD = 5;

const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 2_000;
const BINARY_CHECK_BYTES = 4 * 1024;
const MAX_DESCRIPTION_LEN = 240;

const utf8Lenient = new TextDecoder("utf-8", { fatal: false });

const SCANNABLE_EXTS = new Set([
  ".html",
  ".htm",
  ".xhtml",
  ".shtml",
  ".php",
  ".phtml",
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".tsx",
  ".vue",
  ".svelte",
  ".astro",
  ".py",
  ".rb",
  ".ejs",
  ".hbs",
  ".njk",
  ".twig",
]);

const HTML_LIKE_EXTS = new Set([
  ".html",
  ".htm",
  ".xhtml",
  ".shtml",
  ".php",
  ".phtml",
  ".vue",
  ".svelte",
  ".astro",
  ".ejs",
  ".hbs",
  ".njk",
  ".twig",
]);

const PHP_EXTS = new Set([".php", ".phtml"]);

const SKIP_DIRS = new Set(["node_modules", ".git", "vendor"]);

const PHP_KIT_FILENAMES = new Set([
  "next.php",
  "post.php",
  "send.php",
  "login.php",
  "process.php",
  "blocker.php",
  "antibot.php",
]);

const PASSWORD_INPUT_RE =
  /\btype\s*=\s*(?:"password"|'password'|password(?=[\s/>]))|\btype\s*:\s*(?:"password"|'password'|`password`)|\.type\s*=\s*(?:"password"|'password'|`password`)|<input\b[^>]{0,200}\b(?:name|id)\s*=\s*(?:"(?:pass(?:word|wd)?|pwd)"|'(?:pass(?:word|wd)?|pwd)')/i;

/** `formBackend`: a hosted form service many ordinary sites post contact forms to (see `formBackendTakesCredential`). */
const EXFIL_ENDPOINTS: readonly { readonly label: string; readonly re: RegExp; readonly formBackend?: boolean }[] = [
  { label: "api.telegram.org", re: /api\.telegram\.org\/bot/i },
  { label: "discord.com/api/webhooks", re: /(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks/i },
  { label: "formspree.io", re: /(?<![a-z0-9-])formspree\.io\b/i, formBackend: true },
  { label: "getform.io", re: /(?<![a-z0-9-])getform\.io\b/i, formBackend: true },
  { label: "formsubmit.co", re: /(?<![a-z0-9-])formsubmit\.co\b/i, formBackend: true },
  { label: "submit-form.com", re: /(?<![a-z0-9-])submit-form\.com\b/i, formBackend: true },
  { label: "usebasin.com", re: /(?<![a-z0-9-])usebasin\.com\b/i, formBackend: true },
  { label: "api.web3forms.com", re: /(?<![a-z0-9-])api\.web3forms\.com\b/i, formBackend: true },
  { label: "api.emailjs.com", re: /(?<![a-z0-9-])api\.emailjs\.com\b/i, formBackend: true },
  { label: "script.google.com", re: /script\.google\.com\/macros\/s\//i },
];

const FORM_BLOCK_RE = /<form\b([^>]{0,1000})>([\s\S]{0,50000}?)<\/form>/gi;

function formBackendTakesCredential(text: string, endpoint: RegExp, fileHasCredential: boolean): boolean {
  let postedToByForm = false;
  FORM_BLOCK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FORM_BLOCK_RE.exec(text)) !== null) {
    if (!endpoint.test(m[1] ?? "")) continue;
    postedToByForm = true;
    const body = m[2] ?? "";
    if (PASSWORD_INPUT_RE.test(body) || hasPaymentCardInputs(body) || hasSeedPhraseInput(body)) return true;
  }
  return !postedToByForm && fileHasCredential;
}

const EXTERNAL_FORM_ACTION_RE =
  /<form\b[^>]{0,500}\baction\s*=\s*(?:"(https?:\/\/[^"\s>]{1,300})"|'(https?:\/\/[^'\s>]{1,300})'|(https?:\/\/[^\s>]{1,300}))/gi;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]"]);

const SEED_PHRASE_RE =
  /\b(?:secret\s+recovery\s+phrase|recovery\s+phrase|seed\s+phrase|mnemonic(?:\s+phrase)?|backup\s+phrase|(?:12|24)[\s/-]*(?:or\s+24\s+)?words?\s+(?:seed|recovery|mnemonic|phrase))\b/gi;
const SEED_TEXTAREA_RE = /<textarea\b/i;
const SEED_WORD_INPUT_RE =
  /<input\b[^>]{0,200}\b(?:name|id|placeholder)\s*=\s*(?:"[^"]{0,80}(?:word|seed|mnemonic|phrase|recovery)[^"]{0,80}"|'[^']{0,80}(?:word|seed|mnemonic|phrase|recovery)[^']{0,80}')/i;
const SEED_WORD_COUNT_RE = /\b(?:12|24)\s*[-]?\s*words?\b/i;
const ANY_INPUT_RE = /<input\b/i;
const ANY_FORM_RE = /<form\b/i;

const CARD_NUM_INPUT_RE =
  /<input\b[^>]{0,250}(?:autocomplete\s*=\s*["']cc-number["']|(?:name|id|placeholder)\s*=\s*["'][^"']{0,80}(?:card[\s_-]*num(?:ber)?|cc[\s_-]*num(?:ber)?|cardnumber|ccnumber|credit[\s_-]*card)[^"']{0,80}["'])/i;
const CARD_NUM_TEXT_RE = /\b(?:card\s+number|credit\s+card\s+number|debit\s+card\s+number)\b/i;
const CARD_CVV_INPUT_RE =
  /<input\b[^>]{0,250}(?:autocomplete\s*=\s*["']cc-csc["']|(?:name|id|placeholder)\s*=\s*["'][^"']{0,80}(?:cvv|cvc|csc|security[\s_-]*code)[^"']{0,80}["'])/i;
const CARD_CVV_TEXT_RE = /\b(?:cvv|cvc|security\s+code)\b/i;
const CARD_EXP_INPUT_RE =
  /<input\b[^>]{0,250}(?:autocomplete\s*=\s*["']cc-exp(?:-(?:month|year))?["']|(?:name|id|placeholder)\s*=\s*["'][^"']{0,80}(?:expir|exp[\s_-]*(?:date|month|year|mm|yy)|mm\s*\/\s*yy|cc[\s_-]*exp)[^"']{0,80}["'])/i;
const CARD_EXP_TEXT_RE = /\b(?:expir(?:y|ation)(?:\s+date)?|mm\s*\/\s*yy)\b/i;

const SIGNIN_WORDING_RE =
  /\b(?:sign\s*in|log\s*in|login|verify\s+your(?:\s+(?:account|identity|email|wallet|card|details))?|account\s+(?:has\s+been\s+)?(?:suspended|locked|limited|restricted|disabled)|suspended|confirm\s+your\s+(?:identity|account|details|information)|unlock\s+your(?:\s+(?:account|wallet))?|session\s+(?:has\s+)?expired|re-?authenticate|restore\s+(?:your\s+)?wallet|import\s+(?:your\s+)?wallet|recover\s+(?:your\s+)?wallet|secret\s+recovery\s+phrase|seed\s+phrase)\b/i;

const OAUTH_BUTTON_RE =
  /\b(?:sign\s*in|log\s*in|login|sign\s*up|continue|connect|authenticate|register)\s+(?:with|using|via)\s+(?:your\s+)?(?:[A-Za-z0-9]+\s+){0,3}[A-Za-z0-9]+/gi;

const HEADING_RE = /<(title|h[1-3]|legend)\b[^>]{0,200}>([\s\S]{1,300}?)<\/\1>/gi;
const DOC_TITLE_RE = /\bdocument\.title\s*=\s*(?:"([^"\r\n]{1,200})"|'([^'\r\n]{1,200})'|`([^`\r\n]{1,200})`)/gi;
const HTML_TAG_RE = /<[^>]{1,200}>/g;

interface BrandRule {
  readonly name: string;
  readonly headingRe: RegExp;
  readonly phraseRe: RegExp;
  readonly caseSensitiveToken?: RegExp;
}

function standardBrand(name: string, tokenExpr: string): BrandRule {
  return {
    name,
    headingRe: new RegExp(`\\b(?:${tokenExpr})\\b`, "i"),
    phraseRe: new RegExp(
      `(?:(?:sign\\s*in\\s+to|log\\s*in\\s+to|login\\s+to|verify\\s+your|confirm\\s+your|unlock\\s+your|restore\\s+your|recover\\s+your|update\\s+your|secure\\s+your|access\\s+your|import\\s+your)\\s+(?:your\\s+)?(?:${tokenExpr})\\b|\\b(?:${tokenExpr})\\s+(?:sign[\\s-]*in|log[\\s-]*in|login|security|verification|wallet|id|password|session|suspended|locked|express|delivery|package|banking)\\b)`,
      "i",
    ),
  };
}

const BRAND_RULES: readonly BrandRule[] = [
  standardBrand("Microsoft", "microsoft|office\\s*365|microsoft\\s*365|outlook|onedrive|sharepoint"),
  standardBrand("Google", "google|gmail"),
  {
    name: "Apple",
    headingRe:
      /\b(?:apple\s*id|icloud|apple\s+account)\b|^\s*apple\s*(?:[-–—|:]\s*(?:sign\s*in|log\s*in|account|support|verify)|$)/i,
    phraseRe:
      /\b(?:apple\s*id|icloud\s+(?:account|sign\s*in|log\s*in|login|mail|password)|apple\s+account|(?:sign\s*in\s+to|log\s*in\s+to|login\s+to|verify\s+your|confirm\s+your|unlock\s+your)\s+(?:your\s+)?(?:apple\s*id|icloud|apple(?:\s+account)?))\b/i,
  },
  standardBrand("PayPal", "paypal"),
  standardBrand("Netflix", "netflix"),
  standardBrand("Amazon", "amazon"),
  standardBrand("DHL", "dhl"),
  standardBrand("FedEx", "fedex"),
  {
    name: "UPS",
    caseSensitiveToken: /\bUPS\b/,
    headingRe: /\bUPS\b/,
    phraseRe:
      /\b(?:ups\s+(?:account|delivery|package|shipment|tracking|sign\s*in|log\s*in|login|billing)|(?:sign\s*in\s+to|log\s*in\s+to|verify\s+your|track\s+your)\s+(?:your\s+)?ups)\b/i,
  },
  standardBrand("DocuSign", "docusign"),
  standardBrand("Dropbox", "dropbox"),
  standardBrand("Adobe", "adobe"),
  standardBrand("Facebook", "facebook"),
  standardBrand("Instagram", "instagram"),
  {
    name: "Meta",
    headingRe: /\bmeta\s+(?:account|business|pay|verified|security|support|login|sign\s*in)\b/i,
    phraseRe:
      /\b(?:meta\s+(?:account|business|pay|verified|security|support|login|sign\s*in)|(?:sign\s*in\s+to|log\s*in\s+to|verify\s+your|confirm\s+your)\s+(?:your\s+)?meta\s+(?:account|business|pay))\b/i,
  },
  standardBrand("WhatsApp", "whatsapp"),
  standardBrand("Coinbase", "coinbase"),
  standardBrand("Binance", "binance"),
  standardBrand("MetaMask", "metamask"),
  standardBrand("Trust Wallet", "trust\\s*wallet"),
  {
    name: "Ledger",
    headingRe: /\bledger\s+(?:live|wallet|recover|nano)\b/i,
    phraseRe:
      /\b(?:ledger\s+(?:live|wallet|recover|nano)|(?:sign\s*in\s+to|verify\s+your|restore\s+your|recover\s+your|unlock\s+your)\s+(?:your\s+)?ledger(?:\s+(?:live|wallet|device))?)\b/i,
  },
  {
    name: "Chase",
    headingRe:
      /\b(?:chase\s+(?:bank|online|account|sign\s*in|log\s*in|login)|jpmorgan\s+chase)\b|^\s*chase\s*(?:[-–—|:]\s*(?:sign\s*in|log\s*in|online|bank)|$)/i,
    phraseRe:
      /\b(?:chase\s+(?:bank|online|account|sign\s*in|log\s*in|login|security)|jpmorgan\s+chase|(?:sign\s*in\s+to|log\s*in\s+to|verify\s+your|unlock\s+your)\s+(?:your\s+)?chase(?:\s+(?:bank|account|online))?)\b/i,
  },
  standardBrand("Wells Fargo", "wells\\s+fargo"),
  standardBrand("Bank of America", "bank\\s+of\\s+america"),
  standardBrand("HSBC", "hsbc"),
  standardBrand("Barclays", "barclays"),
  standardBrand("Santander", "santander"),
  {
    name: "ING",
    caseSensitiveToken: /\bING\b/,
    headingRe: /\b(?:ING\s+(?:Bank|Online|Account|Login|Sign\s*in)|Moje\s+ING)\b|^\s*ING\s*(?:[-–—|:]|$)/i,
    phraseRe:
      /\b(?:ing\s+(?:bank|online|account|login|sign\s*in)|moje\s+ing|(?:sign\s*in\s+to|log\s*in\s+to|verify\s+your|unlock\s+your)\s+(?:your\s+)?ing(?:\s+(?:bank|account|online))?)\b/i,
  },
  {
    name: "PKO",
    headingRe: /\b(?:ipko|pko\s*(?:bp|bank))\b|\bPKO\b/i,
    phraseRe: /\b(?:ipko|pko\s*(?:bp|bank|account|login|online))\b/i,
  },
];

const PHP_MAIL_RE = /\bmail\s*\(/i;
const PHP_POST_RE = /\$_(?:POST|REQUEST)\b/;
const PHP_WRITE_RE = /\b(?:mail|file_put_contents|fwrite)\s*\(/i;
const PHP_STRONG_CRED_KEY_RE =
  /\$_(?:POST|REQUEST)\s*\[\s*['"][^'"]{0,40}(?:pass|pwd|passwd|login|cc|cvv|cvc|card|pin|otp|seed|mnemonic)[^'"]{0,40}['"]\s*\]/i;
const PHP_MILD_CRED_KEY_RE = /\$_(?:POST|REQUEST)\s*\[\s*['"][^'"]{0,40}(?:email|user)[^'"]{0,40}['"]\s*\]/i;
const PHP_ANTIBOT_RE =
  /\$(?:banned_?ips?|blocked_?ips?|bot_?uas?)\b|\bbot_ua\b|\bantibot\b|\bphishtank\b|\bnetcraft\b|\bcrawler\b[\s\S]{0,400}(?:404\s+Not\s+Found|HTTP\/1\.[01]\s+40[34]|die\s*\(|exit\s*\(?|header\s*\(\s*['"]Location:)/i;

const OBFUSCATION_CALL_RE = /\b(?:atob|unescape|eval)\s*\(/i;
const LONG_BASE64_LITERAL_RE = /["'`][A-Za-z0-9+/=]{301,}["'`]/;
const LONG_PERCENT_LITERAL_RE = /["'`](?:[A-Za-z0-9._~-]*%[0-9a-fA-F]{2}){30,}[A-Za-z0-9._~%-]*["'`]/;
const LONG_HEX_LITERAL_RE = /["'`](?:\\x[0-9a-fA-F]{2}){80,}["'`]/;

function isSkippedPath(relPath: string): boolean {
  const parts = relPath.split("/");
  for (const part of parts) {
    if (SKIP_DIRS.has(part)) return true;
  }
  return false;
}

function decodeBoundedText(bytes: Uint8Array, maxBytes: number): string | null {
  if (bytes.byteLength === 0) return "";
  if (bytes.subarray(0, BINARY_CHECK_BYTES).includes(0)) return null;
  if (bytes.byteLength <= maxBytes) {
    return fileText(bytes);
  }
  const slice = bytes.subarray(0, maxBytes);
  return utf8Lenient.decode(slice);
}

function hasSeedPhraseInput(text: string): boolean {
  SEED_PHRASE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SEED_PHRASE_RE.exec(text)) !== null) {
    const start = Math.max(0, match.index - 2500);
    const end = Math.min(text.length, match.index + match[0].length + 2500);
    const window = text.slice(start, end);
    if (SEED_TEXTAREA_RE.test(window)) return true;
    if (SEED_WORD_INPUT_RE.test(window)) return true;
    if (SEED_WORD_COUNT_RE.test(window) && ANY_INPUT_RE.test(window)) return true;
  }
  return false;
}

function hasPaymentCardInputs(text: string): boolean {
  if (!ANY_INPUT_RE.test(text)) return false;
  const hasCardNum = CARD_NUM_INPUT_RE.test(text) || CARD_NUM_TEXT_RE.test(text);
  if (!hasCardNum) return false;
  const hasCvv = CARD_CVV_INPUT_RE.test(text) || CARD_CVV_TEXT_RE.test(text);
  if (!hasCvv) return false;
  return CARD_EXP_INPUT_RE.test(text) || CARD_EXP_TEXT_RE.test(text);
}

function extractHost(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function findExternalFormAction(text: string): { readonly url: string; readonly host: string } | null {
  EXTERNAL_FORM_ACTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EXTERNAL_FORM_ACTION_RE.exec(text)) !== null) {
    const url = match[1] ?? match[2] ?? match[3];
    if (!url) continue;
    const host = extractHost(url);
    if (!host || LOCAL_HOSTS.has(host)) continue;
    // Skip URLs already covered by exfil_endpoint so we don't double-report them.
    if (EXFIL_ENDPOINTS.some((ep) => ep.re.test(url))) continue;
    return { url, host };
  }
  return null;
}

function stripOAuthPhrases(text: string): string {
  return text.replace(OAUTH_BUTTON_RE, " ");
}

const SIGNIN_WORDING_ALL_RE = new RegExp(SIGNIN_WORDING_RE.source, "gi");
const HEADING_FILLER_RE =
  /\b(?:to|your|my|the|with|of|and|for|on|account|accounts|online|365|summary|home|portal|web|app|id|page|secure)\b/gi;

/**
 * A heading names a brand as the page's own: a sign-in-to-the-brand phrase ("Sign in to your Microsoft account"), or
 * nothing but the brand with sign-in or filler words ("Microsoft 365", "PayPal: Summary", "Wells Fargo Online") —
 * never one merely mentioning it ("Connect your Google Calendar", "Log in to sync your Google Calendar").
 */
function headingImpersonates(rule: BrandRule, heading: string): boolean {
  if (rule.caseSensitiveToken && !rule.caseSensitiveToken.test(heading)) return false;
  if (!rule.headingRe.test(heading)) return false;
  if (rule.phraseRe.test(heading)) return true;
  const brand = new RegExp(rule.headingRe.source, rule.headingRe.flags.includes("g") ? rule.headingRe.flags : `${rule.headingRe.flags}g`);
  const rest = heading.replace(brand, " ").replace(SIGNIN_WORDING_ALL_RE, " ").replace(HEADING_FILLER_RE, " ");
  return /^[^\p{L}]*$/u.test(rest);
}

interface BrandFinding {
  readonly brand: string;
  /**
   * Named by the page's own title (`<title>`, `<h1>`, `document.title`): the page presents itself as the brand, so a
   * credential field anywhere in the release counts with it (an app shell whose form is in its script bundle).
   */
  readonly viaTitle: boolean;
}

/** `htmlLike`: page text (phrases are only read there; scripts mention brands for many reasons). */
function detectBrandImpersonation(text: string, htmlLike: boolean): BrandFinding | null {
  const headings: { readonly text: string; readonly title: boolean }[] = [];
  HEADING_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HEADING_RE.exec(text)) !== null) {
    const raw = m[2];
    const tag = (m[1] ?? "").toLowerCase();
    if (raw) {
      headings.push({ text: stripOAuthPhrases(raw.replace(HTML_TAG_RE, " ")).trim(), title: tag === "title" || tag === "h1" });
    }
  }
  DOC_TITLE_RE.lastIndex = 0;
  while ((m = DOC_TITLE_RE.exec(text)) !== null) {
    const raw = m[1] ?? m[2] ?? m[3];
    if (raw) headings.push({ text: stripOAuthPhrases(raw).trim(), title: true });
  }

  for (const rule of BRAND_RULES) {
    for (const h of headings) {
      if (h.title && h.text && headingImpersonates(rule, h.text)) return { brand: rule.name, viaTitle: true };
    }
  }

  // Lower headings (an integrations page's "Google", "Microsoft 365") and page text only count on a page that asks
  // to sign in, and only with a credential field in the same file.
  if (!SIGNIN_WORDING_RE.test(text)) return null;
  for (const rule of BRAND_RULES) {
    for (const h of headings) {
      if (!h.title && h.text && headingImpersonates(rule, h.text)) return { brand: rule.name, viaTitle: false };
    }
  }

  if (!htmlLike) return null;
  const scrubbed = stripOAuthPhrases(text);
  for (const rule of BRAND_RULES) {
    if (rule.caseSensitiveToken && !rule.caseSensitiveToken.test(scrubbed)) continue;
    if (rule.phraseRe.test(scrubbed)) return { brand: rule.name, viaTitle: false };
  }

  return null;
}

function hasObfuscatedBlob(text: string): boolean {
  if (!OBFUSCATION_CALL_RE.test(text)) return false;
  if (LONG_BASE64_LITERAL_RE.test(text)) return true;
  if (LONG_PERCENT_LITERAL_RE.test(text)) return true;
  if (LONG_HEX_LITERAL_RE.test(text)) return true;
  return false;
}

interface PhpKitFinding {
  readonly file: string;
  readonly weight: number;
  readonly detail: string;
  readonly requiresCredentialContext: boolean;
}

const PHP_SERVER_CLIENT_RE = /\$_SERVER\s*\[\s*['"](?:HTTP_USER_AGENT|REMOTE_ADDR)['"]\s*\]/i;

function inspectPhpFile(path: string, text: string): PhpKitFinding | null {
  const baseName = (path.split("/").pop() ?? path).toLowerCase();
  const isKitName = PHP_KIT_FILENAMES.has(baseName);

  if (
    PHP_ANTIBOT_RE.test(text) ||
    ((baseName === "blocker.php" || baseName === "antibot.php") && PHP_SERVER_CLIENT_RE.test(text))
  ) {
    return {
      file: path,
      weight: 5,
      detail: "PHP phishing kit antibot/cloaking logic",
      requiresCredentialContext: false,
    };
  }

  const hasPost = PHP_POST_RE.test(text);
  if (hasPost && PHP_MAIL_RE.test(text)) {
    if (PHP_STRONG_CRED_KEY_RE.test(text)) {
      return {
        file: path,
        weight: 5,
        detail: "PHP credential mailer (mail + $_POST)",
        requiresCredentialContext: false,
      };
    }
    if (isKitName) {
      return {
        file: path,
        weight: 4,
        detail: `PHP collector script ${baseName} (mail + $_POST)`,
        requiresCredentialContext: false,
      };
    }
    if (PHP_MILD_CRED_KEY_RE.test(text)) {
      return {
        file: path,
        weight: 4,
        detail: "PHP form mailer referencing $_POST email/user",
        requiresCredentialContext: true,
      };
    }
  }

  if (isKitName && hasPost && PHP_WRITE_RE.test(text)) {
    const hasStrong = PHP_STRONG_CRED_KEY_RE.test(text);
    return {
      file: path,
      weight: hasStrong ? 5 : 4,
      detail: `PHP collector script ${baseName} ($_POST exfiltration)`,
      requiresCredentialContext: false,
    };
  }

  return null;
}

/**
 * Pure, synchronous static scan for common phishing kits and credential-harvesting forms.
 * Bounded to 512 KiB per file, 8 MiB total, and 2,000 files.
 */
export function scanForPhishing(files: DeployFiles): ContentScan {
  const paths = Object.keys(files).sort();

  let filesScanned = 0;
  let bytesScanned = 0;

  let passwordFile: string | null = null;
  let seedFile: string | null = null;
  let cardFile: string | null = null;
  let exfilMatch: { readonly file: string; readonly label: string } | null = null;
  let externalActionMatch: { readonly file: string; readonly host: string } | null = null;
  let brandMatch: { readonly file: string; readonly brand: string } | null = null;
  let headingBrandMatch: { readonly file: string; readonly brand: string } | null = null;
  let phpKitMatch: PhpKitFinding | null = null;
  let obfuscatedHtmlFile: string | null = null;

  for (const path of paths) {
    if (filesScanned >= MAX_FILES || bytesScanned >= MAX_TOTAL_BYTES) break;
    if (isSkippedPath(path)) continue;

    const ext = extname(path).toLowerCase();
    if (!SCANNABLE_EXTS.has(ext)) continue;

    const bytes = files[path];
    if (!bytes) continue;

    const remaining = MAX_TOTAL_BYTES - bytesScanned;
    if (remaining <= 0) break;

    const maxForFile = Math.min(MAX_FILE_BYTES, remaining);
    const text = decodeBoundedText(bytes, maxForFile);
    if (text === null) continue;

    filesScanned += 1;
    bytesScanned += Math.min(bytes.byteLength, maxForFile);
    if (!text) continue;

    const fileHasPassword = PASSWORD_INPUT_RE.test(text);
    if (fileHasPassword && !passwordFile) passwordFile = path;

    const fileHasSeed = hasSeedPhraseInput(text);
    if (fileHasSeed && !seedFile) seedFile = path;

    const fileHasCard = hasPaymentCardInputs(text);
    if (fileHasCard && !cardFile) cardFile = path;

    const fileHasCredential = fileHasPassword || fileHasSeed || fileHasCard;
    let fileHasExfil = false;
    for (const ep of EXFIL_ENDPOINTS) {
      if (!ep.re.test(text)) continue;
      fileHasExfil = true;
      // A form backend counts only when it receives a credential: a <form> posting to it carries one, or (no form
      // posts to it here) a script sending to it sits with one. A contact form beside a login form is no exfiltration.
      const counts = ep.formBackend ? formBackendTakesCredential(text, ep.re, fileHasCredential) : true;
      if (counts && !exfilMatch) exfilMatch = { file: path, label: ep.label };
      if (counts) break;
    }

    if (!externalActionMatch) {
      const action = findExternalFormAction(text);
      if (action) externalActionMatch = { file: path, host: action.host };
    }

    const fileBrand = detectBrandImpersonation(text, HTML_LIKE_EXTS.has(ext));
    const fileObfuscated = HTML_LIKE_EXTS.has(ext) && hasObfuscatedBlob(text);
    // Impersonation is a page asking for credentials as the brand. Named in page text or a lower heading, the brand
    // needs the credential field (or an obfuscated payload) in the same file; named by the page's own title, a
    // credential field anywhere in the release will do (an app shell whose form is in its script bundle).
    if (fileBrand && !brandMatch && (fileHasCredential || fileObfuscated)) {
      brandMatch = { file: path, brand: fileBrand.brand };
    }
    if (fileBrand?.viaTitle && !headingBrandMatch) headingBrandMatch = { file: path, brand: fileBrand.brand };

    if (PHP_EXTS.has(ext)) {
      const phpFinding = inspectPhpFile(path, text);
      if (phpFinding && (!phpKitMatch || phpFinding.weight > phpKitMatch.weight)) {
        phpKitMatch = phpFinding;
      }
    }

    if (
      !obfuscatedHtmlFile &&
      fileObfuscated &&
      (fileHasCredential || fileBrand !== null || fileHasExfil || ANY_FORM_RE.test(text))
    ) {
      obfuscatedHtmlFile = path;
    }
  }

  const hasCredentialField = passwordFile !== null || seedFile !== null || cardFile !== null;

  const signals: ContentSignal[] = [];

  if (passwordFile) {
    signals.push({
      id: "password_input",
      file: passwordFile,
      detail: "password input",
      weight: 2,
    });
  }

  if (seedFile) {
    signals.push({
      id: "seed_phrase",
      file: seedFile,
      detail: "crypto wallet seed-phrase input",
      weight: 4,
    });
  }

  if (cardFile) {
    signals.push({
      id: "payment_card",
      file: cardFile,
      detail: "payment card input fields",
      weight: 3,
    });
  }

  if (exfilMatch && hasCredentialField) {
    signals.push({
      id: "exfil_endpoint",
      file: exfilMatch.file,
      detail: `exfiltration endpoint ${exfilMatch.label}`,
      weight: 5,
    });
  }

  if (externalActionMatch && hasCredentialField) {
    signals.push({
      id: "external_form_action",
      file: externalActionMatch.file,
      detail: `external form action to ${externalActionMatch.host}`,
      weight: 2,
    });
  }

  if (!brandMatch && headingBrandMatch && (hasCredentialField || obfuscatedHtmlFile !== null)) brandMatch = headingBrandMatch;
  if (brandMatch) {
    signals.push({
      id: "brand_impersonation",
      file: brandMatch.file,
      detail: `brand impersonation: ${brandMatch.brand}`,
      weight: 3,
    });
  }

  if (phpKitMatch && (!phpKitMatch.requiresCredentialContext || hasCredentialField)) {
    signals.push({
      id: "php_kit",
      file: phpKitMatch.file,
      detail: phpKitMatch.detail,
      weight: phpKitMatch.weight,
    });
  }

  if (obfuscatedHtmlFile) {
    signals.push({
      id: "obfuscated_html",
      file: obfuscatedHtmlFile,
      detail: "obfuscated HTML script payload",
      weight: 3,
    });
  }

  let score = 0;
  for (const signal of signals) score += signal.weight;

  return {
    flagged: score >= FLAG_THRESHOLD,
    score,
    signals,
  };
}

/**
 * The findings themselves, without file paths (a bundler renames files whenever their content changes): what a flag is
 * for, and what an operator's clearance covers.
 */
export function scanFingerprint(scan: ContentScan): string {
  return [...new Set(scan.signals.map((s) => `${s.id}:${s.detail}`))].sort().join("|");
}

/** One-line summary for people, e.g. "a password form posting to api.telegram.org (index.html); brand impersonation: Microsoft (index.html)". */
export function describeScan(scan: ContentScan): string {
  if (scan.signals.length === 0) return "";

  const ordered = [...scan.signals].sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id));
  const parts: string[] = [];

  const exfil = ordered.find((s) => s.id === "exfil_endpoint");
  const password = ordered.find((s) => s.id === "password_input");

  for (const signal of ordered) {
    if (exfil && password && signal.id === "password_input") continue;
    if (exfil && password && signal.id === "exfil_endpoint") {
      const host = signal.detail.replace(/^exfiltration endpoint\s+/i, "");
      const fileNote = exfil.file === password.file ? exfil.file : `${password.file}, ${exfil.file}`;
      parts.push(`a password form posting to ${host} (${fileNote})`);
      continue;
    }
    parts.push(`${signal.detail} (${signal.file})`);
  }

  const singleLine = parts.join("; ").replace(/\s+/g, " ").trim();
  if (singleLine.length <= MAX_DESCRIPTION_LEN) return singleLine;
  return `${singleLine.slice(0, MAX_DESCRIPTION_LEN - 3).trimEnd()}...`;
}
