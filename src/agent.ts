/**
 * Generic browser agent that runs inside the user's own Chrome tab (through the extension).
 * It is deterministic: the local server plans each step from a page snapshot, and the extension
 * executes one visible action at a time. No model is called.
 *
 * Safety: it never fills password or payment fields, asks before any write action, and requires
 * an explicit confirmation before a final purchase button. Writes are keyed so a click is sent
 * at most once. Every click can be checked by accessibility plus two OCR passes before it runs.
 */
import { PAYMENT_FIELD_SOURCE } from "./pilot-parse.js";

export const DEFAULT_SEARCH_URL = "https://www.google.com/search?q={q}";
export const MAX_AGENT_STEPS = 45;

export interface AgentRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type AgentElementRole =
  | "link"
  | "button"
  | "textbox"
  | "searchbox"
  | "combobox"
  | "checkbox"
  | "radio"
  | "tab"
  | "menuitem"
  | "option"
  | "other";

export interface AgentElement {
  id: string;
  role: AgentElementRole | string;
  tag: string;
  name: string;
  type?: string;
  href?: string;
  filled?: boolean;
  disabled?: boolean;
  checked?: boolean;
  autocomplete?: string;
  placeholder?: string;
  options?: string[];
  rect: AgentRect;
  inViewport?: boolean;
  context?: string;
  sensitive?: boolean;
}

export interface AgentItem {
  elementId?: string;
  title: string;
  text: string;
  href?: string;
  price?: number;
  currency?: string;
  distanceMiles?: number;
  sponsored?: boolean;
}

export interface AgentViewport {
  width: number;
  height: number;
  dpr?: number;
}

export interface AgentPage {
  url: string;
  title: string;
  text: string;
  viewport: AgentViewport;
  elements: AgentElement[];
  items?: AgentItem[];
}

export type AgentTaskAction = "search" | "find" | "add_to_cart" | "buy" | "open" | "unknown";

export interface AgentTask {
  text: string;
  action: AgentTaskAction;
  query: string;
  rawQuery: string;
  site?: string;
  siteUrl?: string;
  siteName?: string;
  cheapest?: boolean;
  fastest?: boolean;
  maxPrice?: number;
  withinMiles?: number;
  size?: string;
  wantsCheckout?: boolean;
  informational?: boolean;
  shoppingIntent?: boolean;
}

export interface AgentHistoryEntry {
  type: "action" | "answer" | "verification" | "note";
  action?: string;
  key?: string;
  elementId?: string;
  expectedName?: string;
  detail?: string;
  text?: string;
  url?: string;
  urlAfter?: string;
  ok?: boolean;
  questionId?: string;
  optionId?: string;
  label?: string;
  verdict?: string;
}

export type AgentQuestionKind = "choice" | "text" | "login" | "payment" | "confirm" | "purchase";

export interface AgentQuestionOption {
  id: string;
  label: string;
  description?: string;
}

export interface AgentQuestion {
  id: string;
  kind: AgentQuestionKind;
  prompt: string;
  options: AgentQuestionOption[];
  allowText?: boolean;
  placeholder?: string;
}

export type AgentAction =
  | { kind: "navigate"; url: string; key?: string; say?: string }
  | {
      kind: "click";
      elementId: string;
      expectedName: string;
      rect?: AgentRect;
      key?: string;
      say?: string;
    }
  | {
      kind: "fill";
      elementId: string;
      text: string;
      expectedName?: string;
      submit?: boolean;
      key?: string;
      say?: string;
    }
  | { kind: "select"; elementId: string; value: string; expectedName?: string; key?: string; say?: string }
  | { kind: "press"; keyName: string; key?: string; say?: string }
  | { kind: "scroll"; direction: "down" | "up"; amount?: number; key?: string; say?: string }
  | { kind: "wait"; ms: number; key?: string; say?: string }
  | { kind: "back"; key?: string; say?: string };

export type AgentDecision =
  | { type: "action"; action: AgentAction; say: string; note?: string }
  | { type: "question"; question: AgentQuestion; say: string; note?: string }
  | { type: "done"; summary: string; say: string; note?: string }
  | { type: "error"; message: string; say: string };

export interface ResolvedSite {
  name: string;
  title?: string;
  baseUrl: string;
  hosts: string[];
  domain: string;
  searchUrl?: string;
  opName?: string;
}

export interface AgentPlanInput {
  task: AgentTask;
  page: AgentPage;
  history: AgentHistoryEntry[];
  resolved?: ResolvedSite;
  searchUrl?: string;
}

export interface AgentVerification {
  verdict: "match" | "mismatch" | "unavailable" | "no-text";
  engine: string;
  accessibleName: string;
  pageOcr: string;
  cropOcr: string;
  score: number;
  summary: string;
}

/* ------------------------------------------------------------------ text */

const cleanText = (value: string | undefined | null): string =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();

export function normalizeLabel(value: string): string {
  return cleanText(value)
    .toLowerCase()
    .replace(/[\u2122\u00ae\u00a9]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const STOP_QUERY_WORDS = new Set([
  "a",
  "an",
  "the",
  "for",
  "with",
  "in",
  "on",
  "of",
  "and",
  "or",
  "to",
  "from",
  "me",
  "my",
  "please",
  "find",
  "search",
  "look",
  "show",
  "get",
  "compare",
  "cheapest",
  "lowest",
  "least",
  "expensive",
  "fastest",
  "quickest",
  "best",
  "good",
  "within",
  "miles",
  "mile",
  "mi",
  "under",
  "below",
  "less",
  "than",
  "max",
  "maximum",
  "budget",
  "up",
  "around",
  "near",
  "that",
  "this",
  "it",
  "them",
  "these",
  "those",
  "size",
  "and",
  "then",
  "all",
  "way",
  "checkout",
  "cart",
  "bag",
  "basket",
]);

export function queryTokens(query: string): string[] {
  return normalizeLabel(query)
    .split(" ")
    .filter((w) => w.length > 0 && !STOP_QUERY_WORDS.has(w));
}

const escapeRe = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function hasToken(haystack: string, token: string): boolean {
  if (!token) return false;
  if (/^\d+$/.test(token)) {
    if (token.length >= 4) return haystack.includes(token);
    return new RegExp(`(?:^|\\D)${escapeRe(token)}(?:\\D|$)`).test(haystack);
  }
  return new RegExp(`(?:^|[^a-z0-9])${escapeRe(token)}s?(?:[^a-z0-9]|$)`, "i").test(haystack);
}

function tokenScore(tokens: string[], text: string): number {
  if (!tokens.length) return 0;
  const hay = normalizeLabel(text);
  if (!hay) return 0;
  let hit = 0;
  for (const token of tokens) if (hasToken(hay, token)) hit++;
  return hit / tokens.length;
}

function shortHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    for (const key of [...parsed.searchParams.keys()]) {
      if (/^(utm_|gclid|fbclid|ref_|pd_rd_|pf_rd_|psc|th|keywords)/i.test(key)) parsed.searchParams.delete(key);
    }
    let out = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "") || "/"}`;
    const qs = parsed.searchParams.toString();
    if (qs) out += `?${qs}`;
    return out.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

function hostMatches(host: string, target: string): boolean {
  const h = host.toLowerCase().replace(/^www\./, "");
  const t = target.toLowerCase().replace(/^www\./, "");
  return h === t || h.endsWith(`.${t}`) || t.endsWith(`.${h}`);
}

function baseDomain(host: string): string {
  const parts = host
    .toLowerCase()
    .replace(/^www\./, "")
    .split(".");
  return parts.length > 2 ? parts.slice(-2).join(".") : parts.join(".");
}

/* ------------------------------------------------------------------ parsing */

const SITE_STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "my",
  "this",
  "that",
  "it",
  "them",
  "me",
  "us",
  "here",
  "there",
  "home",
  "work",
  "shop",
  "store",
  "site",
  "website",
  "page",
  "app",
  "search",
  "google",
  "web",
  "online",
  "sale",
  "budget",
  "sale",
]);

function stripSitePhrase(text: string): { site?: string; siteUrl?: string; rest: string } {
  let rest = ` ${cleanText(text)} `;
  const urlMatch = /https?:\/\/[^\s<>"']+/i.exec(rest);
  if (urlMatch) {
    const raw = urlMatch[0].replace(/[),.;]+$/, "");
    try {
      const parsed = new URL(raw);
      rest = `${rest.slice(0, urlMatch.index)} ${rest.slice(urlMatch.index + raw.length)} `.replace(/\s+/g, " ");
      return { site: hostOf(parsed.href), siteUrl: parsed.origin, rest: cleanText(rest) };
    } catch {
      // fall through to domain/phrase parsing
    }
  }

  const domain = /\b((?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+)\b/i.exec(rest);
  if (domain && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(domain[1]!) && !/^\d{4}-\d/.test(domain[1]!)) {
    const raw = domain[1]!.replace(/^www\./i, "").toLowerCase();
    const before = rest.slice(0, domain.index);
    const verb = /(?:go to|open|visit|navigate to|using|via|on|at)\s+$/i.exec(before);
    const start = verb ? domain.index - verb[0].length : domain.index;
    rest = `${rest.slice(0, start)} ${rest.slice(domain.index + domain[0].length)} `.replace(/\s+/g, " ");
    return { site: raw, siteUrl: `https://${raw}`, rest: cleanText(rest) };
  }

  const patterns: RegExp[] = [
    /\b(?:go to|open|visit|navigate to)\s+(?:my\s+)?([a-z][a-z0-9-]{1,30})\b/i,
    /\b(?:to|in|into)\s+my\s+([a-z][a-z0-9-]{1,30})\s+(?:account|cart|bag|basket|wishlist|list)\b/i,
    /\b(?:on|at|using|via|through)\s+(?:my\s+)?([a-z][a-z0-9-]{2,30})(?=\s*$|[,.;]|\s+(?:and|to|for|with|now)\b)/i,
  ];
  for (const pattern of patterns) {
    const hit = pattern.exec(rest);
    const candidate = hit?.[1]?.toLowerCase();
    if (!hit || !candidate || candidate.length < 2) continue;
    if (SITE_STOP_WORDS.has(candidate)) {
      if (candidate === "google" || candidate === "search") continue;
      // "go to checkout" is an action, not a site.
      continue;
    }
    rest = `${rest.slice(0, hit.index)} ${rest.slice(hit.index + hit[0].length)} `.replace(/\s+/g, " ");
    return { site: candidate, rest: cleanText(rest) };
  }
  return { rest: cleanText(rest) };
}

function cleanQuery(raw: string): string {
  let q = ` ${cleanText(raw)} `;
  const remove = (re: RegExp) => {
    q = q.replace(re, " ");
  };
  remove(/\b(?:please\s+)?(?:find|search(?:\s+for)?|look(?:ing)?\s+for|look\s+up|show\s+me|compare|get\s+me)\b/gi);
  remove(/\b(?:cheapest|lowest\s+price|least\s+expensive|fastest|quickest)\b/gi);
  remove(/\b(?:within|under|below|less\s+than|up\s+to|at\s+most)\s+\$?\d[\d,]*(?:\s*(?:miles?|mi))?\b/gi);
  remove(/\b(?:and\s+)?(?:add|put)\b[\s\S]*$/i);
  remove(/\b(?:take\s+)?(?:all\s+the\s+way\s+)?to\s+checkout\b/gi);
  remove(/\b(?:near\s+me|nearby|in\s+my\s+area)\b/gi);
  remove(/\b(?:and\s+)?(?:go\s+to|open|visit)\s+[a-z0-9.-]+\b/gi);
  q = cleanText(q)
    .replace(/^(?:(?:the|a|an|me|some|any|please|and|then)\s+)+/i, "")
    .replace(/(?:\s+(?:the|a|an|me|please|and|then))+\s*$/i, "")
    .replace(/^[,.;:-\s]+|[,.;:-\s]+$/g, "");
  return cleanText(q);
}

/** Turn a natural-language request into the small structured task the planner uses. */
export function parseAgentTask(text: string, _opts: { now?: Date } = {}): AgentTask {
  const original = cleanText(text);
  const lower = original.toLowerCase();
  const siteInfo = stripSitePhrase(original);
  const rest = siteInfo.rest;

  const withinMatch =
    /\bwithin\s+(\d+(?:\.\d+)?)\s*(?:miles?|mi)\b/i.exec(rest) ??
    /\b(\d+(?:\.\d+)?)\s*(?:miles?|mi)\s+(?:away|radius|of\s+me)\b/i.exec(rest);
  const withinMiles = withinMatch ? Number(withinMatch[1]) : undefined;

  const budgetMatch =
    /\b(?:under|below|less\s+than|max(?:imum)?|up\s+to|budget(?:\s+of)?|at\s+most)\s*\$?\s*(\d[\d,]*(?:\.\d{1,2})?)/i.exec(
      rest,
    ) ?? /\$\s*(\d[\d,]*(?:\.\d{1,2})?)\s*(?:or\s+less|max(?:imum)?)\b/i.exec(rest);
  const maxPrice = budgetMatch ? Number(budgetMatch[1]!.replace(/,/g, "")) : undefined;

  // Keep the size phrase in the search query; it is a product attribute too.
  const sizeMatch = /\b(?:size|sz)\s*[:#]?\s*(\d+(?:\.\d+)?(?:\s*[a-z]{1,4})?)\b/i.exec(rest);
  const size = sizeMatch ? cleanText(sizeMatch[1]!) : undefined;

  const cheapest = /\b(?:cheapest|lowest\s+price|least\s+expensive|most\s+affordable)\b/i.test(lower);
  const fastest = /\b(?:fastest|quickest)\b/i.test(lower);

  const cartTarget = "(?:cart|bag|basket|account|trolley|list)";
  const addToCartRe = new RegExp(
    `\\b(?:add|put)\\b[\\s\\S]{0,90}\\b(?:to|into|in)\\s+(?:my\\s+)?(?:[a-z0-9-]+\\s+){0,2}${cartTarget}\\b`,
    "i",
  );
  const addToCart = addToCartRe.test(original) || /\badd\s+to\s+(?:cart|bag|basket)\b/i.test(original);
  const wantsCheckout =
    /\b(?:checkout|check\s+out|payment|pay|take\s+(?:it|them|me)?\s*(?:all\s+the\s+way)?\s*to|all\s+the\s+way)\b/i.test(
      original,
    );
  const buyVerb =
    /\b(?:buy|purchase|order|reserve)\b/i.test(original) ||
    /\bbook\s+(?:me|a|an|the|cheapest|fastest|flight|flights|hotel|hotels|tickets?|now)\b/i.test(original);
  const findVerb = /\b(?:find|search|look\s+for|look\s+up|show\s+me|compare|get\s+me|what(?:'s|\s+is)|where)\b/i.test(
    original,
  );
  const openVerb = /^(?:please\s+)?(?:go\s+to|open|visit|navigate\s+to)\b/i.test(original);

  let action: AgentTaskAction = "search";
  if (addToCart) action = "add_to_cart";
  else if (buyVerb) action = "buy";
  else if (findVerb) action = "find";
  else if (openVerb) action = "open";
  else if (siteInfo.site || siteInfo.siteUrl) action = "search";

  let query = cleanQuery(rest);
  if (action === "buy" || action === "add_to_cart") {
    query = cleanQuery(rest.replace(/\b(?:buy|purchase|order|reserve)\b/gi, " ").replace(/\bbook\b/gi, " "));
  }
  // "add <item> to my cart": the item follows the verb, not the site phrase.
  if (!query && action === "add_to_cart") {
    const itemAfterAdd = new RegExp(
      `\\b(?:add|put)\\s+(.+?)\\s+(?:to|into|in)\\s+(?:my\\s+)?(?:[a-z0-9-]+\\s+){0,2}${cartTarget}\\b`,
      "i",
    ).exec(rest);
    if (itemAfterAdd?.[1]) query = cleanQuery(itemAfterAdd[1]);
  }
  // Remove the site phrase itself if a pattern did not cover the whole clause.
  if (!query) query = cleanQuery(original.replace(/\b(?:add|put)\b[\s\S]*$/i, " "));
  if (!query) query = cleanQuery(original);
  const rawQuery = query;

  const shoppingIntent = Boolean(
    action === "add_to_cart" ||
      action === "buy" ||
      wantsCheckout ||
      cheapest ||
      maxPrice !== undefined ||
      size ||
      withinMiles !== undefined ||
      /\b(?:buy|price|cheap|deal|shop|store|cart|order|for\s+sale|under\s+\$)\b/i.test(original) ||
      /\b\d{3,}\b/.test(query),
  );
  const informational = Boolean(
    action === "find" &&
      !shoppingIntent &&
      !siteInfo.site &&
      /\b(?:vacation|holiday|trip|things\s+to\s+do|places\s+to\s+visit|ideas?|fun|restaurants?|attractions?)\b/i.test(
        query,
      ),
  );

  return {
    text: original,
    action,
    query,
    rawQuery,
    ...(siteInfo.site ? { site: siteInfo.site } : {}),
    ...(siteInfo.siteUrl ? { siteUrl: siteInfo.siteUrl } : {}),
    ...(cheapest ? { cheapest: true } : {}),
    ...(fastest ? { fastest: true } : {}),
    ...(maxPrice !== undefined && Number.isFinite(maxPrice) ? { maxPrice } : {}),
    ...(withinMiles !== undefined && Number.isFinite(withinMiles) ? { withinMiles } : {}),
    ...(size ? { size } : {}),
    ...(wantsCheckout ? { wantsCheckout: true } : {}),
    ...(informational ? { informational: true } : {}),
    ...(shoppingIntent ? { shoppingIntent: true } : {}),
  };
}

/* --------------------------------------------------------------- OCR text */

/**
 * Score how well an OCR string matches an accessible label. OCR is noisy, so containment
 * and token overlap count; different text scores low.
 */
export function labelMatchScore(label: string, ocrText: string): number {
  const a = normalizeLabel(label);
  const b = normalizeLabel(ocrText);
  if (!a || !b) return 0;
  if (a === b) return 1;
  // OCR often drops the space between words ("AddtoCart").
  const ac = a.replace(/ /g, "");
  const bc = b.replace(/ /g, "");
  if (ac && ac === bc) return 1;
  if (ac.length >= 4 && bc.length >= 4 && (ac.includes(bc) || bc.includes(ac))) {
    const ratio = Math.min(ac.length, bc.length) / Math.max(ac.length, bc.length);
    return Math.max(0.72, 0.95 * ratio);
  }
  if (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))) {
    const ratio = Math.min(a.length, b.length) / Math.max(a.length, b.length);
    return Math.max(0.72, 0.95 * ratio);
  }
  const at = a.split(" ").filter(Boolean);
  const bt = b.split(" ").filter((t) => t.length > 1);
  let hit = 0;
  for (const token of at) {
    if (bt.includes(token)) hit += 1;
  }
  const tokenPart = at.length ? hit / at.length : 0;
  const bigrams = (s: string) => {
    const out = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      out.set(g, (out.get(g) ?? 0) + 1);
    }
    return out;
  };
  const ga = bigrams(a);
  const gb = bigrams(b);
  let overlap = 0;
  let totalA = 0;
  let totalB = 0;
  for (const n of ga.values()) totalA += n;
  for (const n of gb.values()) totalB += n;
  for (const [g, n] of ga) overlap += Math.min(n, gb.get(g) ?? 0);
  const dice = totalA + totalB ? (2 * overlap) / (totalA + totalB) : 0;
  return Math.max(tokenPart * 0.85, dice * 0.75);
}

export function decideVerification(
  accessibleName: string,
  pageOcr: string,
  cropOcr: string,
): { verdict: AgentVerification["verdict"]; score: number } {
  const label = cleanText(accessibleName);
  const full = cleanText(pageOcr);
  const crop = cleanText(cropOcr);
  const fullScore = labelMatchScore(label, full);
  const cropScore = labelMatchScore(label, crop);
  const score = Math.max(fullScore, cropScore);
  if (!full && !crop) {
    return { verdict: label ? "no-text" : "mismatch", score: 0 };
  }
  if (crop && cropScore >= 0.62) {
    if (!full || fullScore >= 0.35) return { verdict: "match", score };
    if (cropScore >= 0.8) return { verdict: "match", score };
    return { verdict: "mismatch", score };
  }
  if (!crop && full && fullScore >= 0.72) return { verdict: "match", score };
  return { verdict: "mismatch", score };
}

/* ------------------------------------------------------------ page analysis */

function elementsOf(page: AgentPage): AgentElement[] {
  return Array.isArray(page.elements) ? page.elements : [];
}

function visibleEnabled(el: AgentElement): boolean {
  return el.disabled !== true && el.rect.width > 0 && el.rect.height > 0;
}

const PAYMENT_RE = new RegExp(PAYMENT_FIELD_SOURCE, "i");

export function isSensitiveElement(el: AgentElement): boolean {
  if (el.sensitive) return true;
  if ((el.type ?? "").toLowerCase() === "password") return true;
  if ((el.autocomplete ?? "").toLowerCase().startsWith("cc-")) return true;
  return PAYMENT_RE.test(`${el.name ?? ""} ${el.placeholder ?? ""} ${el.type ?? ""}`);
}

export function isLoginPage(page: AgentPage): boolean {
  if (
    elementsOf(page).some(
      (el) => (el.type ?? "").toLowerCase() === "password" || /current-password/i.test(el.autocomplete ?? ""),
    )
  )
    return true;
  let path = "";
  try {
    path = new URL(page.url).pathname;
  } catch {
    // keep empty path
  }
  if (/\/(?:login|signin|sign-in|auth|account\/login|accounts\/login)(?:\/|$|\?)/i.test(path)) return true;
  return /^(?:sign in|log in|login)\b/i.test(cleanText(page.title));
}

export function isPaymentPage(page: AgentPage): boolean {
  const fields = elementsOf(page).filter((el) => {
    const tag = (el.tag ?? "").toLowerCase();
    const type = (el.type ?? "").toLowerCase();
    if (tag !== "input" && tag !== "select" && tag !== "textarea") return false;
    if (["password", "hidden", "submit", "button", "reset", "file", "checkbox", "radio"].includes(type)) return false;
    return isSensitiveElement(el);
  });
  if (fields.length > 0) return true;
  let path = "";
  try {
    path = new URL(page.url).pathname;
  } catch {
    // keep empty path
  }
  const head = `${page.title ?? ""} ${(page.text ?? "").slice(0, 8000)}`;
  const cardWords =
    /\b(?:card\s*number|cvv|cvc|security\s*code|expir(?:y|ation)\s*date|name\s+on\s+card|billing\s+address|credit\s+or\s+debit\s+card|payment\s+method)\b/i.test(
      head,
    );
  const checkoutContext = /\b(?:checkout|payment|billing|order|pay)\b/i.test(`${path} ${page.title ?? ""}`);
  // A banner that mentions a payment method on a search or home page is not a payment page.
  if (!checkoutContext) return false;
  return cardWords || /\b(?:payment|credit\s+card|debit\s+card)\b/i.test(head);
}

export function isSecurityCheck(page: AgentPage): boolean {
  // The challenge text can sit below a long header or skip-link block, so scan the whole snapshot text.
  const hay = `${page.title ?? ""} ${page.text ?? ""} ${page.url}`;
  return /\b(?:captcha|verify\s+(?:that\s+)?you\s+are\s+(?:a\s+)?human|confirm\s+you\s+are\s+(?:a\s+)?human|are\s+you\s+a\s+robot|unusual\s+traffic|robot\s+check|security\s+check|just\s+a\s+moment|access\s+denied|enter\s+the\s+characters\s+you\s+see|type\s+the\s+characters|check\s+the\s+box\s+to\s+continue|i(?:\s+am|'m)\s+human)\b/i.test(
    hay,
  );
}

function parsePriceAndCurrency(text: string): { price?: number; currency?: string } {
  const m =
    /(?:US\$|USD\s*|\$|€|£)\s*([\d,]+(?:\.\d{1,2})?)/i.exec(text) ??
    /([\d,]+(?:\.\d{1,2})?)\s*(USD|EUR|GBP|CAD|AUD)/i.exec(text);
  if (!m) return {};
  const price = Number(m[1]!.replace(/,/g, ""));
  if (!Number.isFinite(price)) return {};
  let currency = "USD";
  const token = m[0];
  if (token.includes("€") || /EUR/i.test(token)) currency = "EUR";
  else if (token.includes("£") || /GBP/i.test(token)) currency = "GBP";
  else if (/CAD/i.test(token)) currency = "CAD";
  else if (/AUD/i.test(token)) currency = "AUD";
  return { price, currency };
}

function parseDistance(text: string): number | undefined {
  const m = /\b(\d+(?:\.\d+)?)\s*(?:mi|miles?)\b/i.exec(text);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

function formatPrice(price: number, currency = "USD"): string {
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: currency || "USD",
      maximumFractionDigits: Math.round(price * 100) % 100 === 0 ? 0 : 2,
    }).format(price);
  } catch {
    return `$${price}`;
  }
}

function itemFromElement(el: AgentElement, pageHost: string): AgentItem | undefined {
  const hay = `${el.context ?? ""} ${el.name ?? ""}`;
  const parsed = parsePriceAndCurrency(hay);
  if (parsed.price === undefined) return undefined;
  const rawHref = el.href ? unwrapRedirectUrl(el.href, pageHost) : "";
  const href = /^https?:\/\//i.test(rawHref) ? rawHref : undefined;
  const title = cleanText(el.name || el.context || "").slice(0, 180);
  const context = cleanText(el.context ?? "");
  if (!title && !context) return undefined;
  return {
    ...(el.id ? { elementId: el.id } : {}),
    title: title || context.slice(0, 120),
    text: context || title,
    ...(href ? { href } : {}),
    price: parsed.price,
    currency: parsed.currency,
    ...(parseDistance(context) !== undefined ? { distanceMiles: parseDistance(context) } : {}),
    ...(/\bsponsored\b/i.test(hay) ? { sponsored: true } : {}),
  };
}

function candidatesOf(page: AgentPage): AgentItem[] {
  const out: AgentItem[] = [];
  const seen = new Set<string>();
  const add = (item: AgentItem | undefined) => {
    if (!item) return;
    if (!item.href && !item.elementId) return;
    const key = `${normalizeUrl(item.href ?? "")}|${cleanText(item.title).slice(0, 60)}|${item.price ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };
  const pageHost = hostOf(page.url);
  for (const item of Array.isArray(page.items) ? page.items : []) {
    const rawHref = item.href ? unwrapRedirectUrl(item.href, pageHost) : "";
    const safe: AgentItem = {
      ...item,
      title: cleanText(item.title) || cleanText(item.text).slice(0, 120),
      text: cleanText(item.text) || cleanText(item.title),
    };
    if (/^https?:\/\//i.test(rawHref)) safe.href = rawHref;
    else delete safe.href;
    add(safe);
  }
  for (const el of elementsOf(page)) {
    if (el.role !== "link" && el.role !== "button" && el.role !== "option") continue;
    add(itemFromElement(el, pageHost));
  }
  return out;
}

function relevantItems(page: AgentPage, task: AgentTask, history: AgentHistoryEntry[]): AgentItem[] {
  const tokens = queryTokens(task.query);
  const visited = new Set<string>();
  for (const entry of history) {
    if (entry.type !== "action") continue;
    if (entry.urlAfter) visited.add(normalizeUrl(entry.urlAfter));
    if (entry.action === "navigate" && entry.detail) {
      const u = /https?:\/\/\S+/i.exec(entry.detail);
      if (u) visited.add(normalizeUrl(u[0]));
    }
  }
  const current = normalizeUrl(page.url);
  let cands = candidatesOf(page)
    .map((item) => ({
      item,
      relevance: tokens.length ? tokenScore(tokens, `${item.title} ${item.text}`) : 0.5,
    }))
    .filter(({ relevance }) => relevance >= 0.5 || tokens.length === 0);

  if (task.withinMiles !== undefined) {
    const withKnown = cands.filter(({ item }) => item.distanceMiles !== undefined);
    if (withKnown.length > 0) {
      cands = cands.filter(({ item }) => item.distanceMiles === undefined || item.distanceMiles <= task.withinMiles!);
      const inRange = cands.filter(({ item }) => item.distanceMiles !== undefined);
      if (inRange.length > 0) cands = inRange;
    }
  }
  if (task.maxPrice !== undefined) {
    cands = cands.filter(({ item }) => item.price === undefined || item.price <= task.maxPrice!);
  }
  if (task.size) {
    const s = task.size;
    const sized = cands.filter(
      ({ item }) =>
        hasToken(normalizeLabel(`${item.title} ${item.text}`), s) ||
        normalizeLabel(`${item.title} ${item.text}`).includes(`size ${s}`),
    );
    if (sized.length > 0) cands = sized;
  }

  cands = cands.filter(({ item }) => {
    if (item.href && normalizeUrl(item.href) === current) return false;
    if (item.href && visited.has(normalizeUrl(item.href))) return false;
    return true;
  });

  const sortKey = (x: (typeof cands)[number]) => {
    const item = x.item;
    const price = item.price ?? Number.POSITIVE_INFINITY;
    if (task.cheapest) return [item.sponsored ? 1 : 0, price, -x.relevance] as const;
    if (task.fastest) return [-x.relevance, item.sponsored ? 1 : 0, price] as const;
    return [item.sponsored ? 1 : 0, -x.relevance, price] as const;
  };
  cands.sort((a, b) => {
    const ka = sortKey(a);
    const kb = sortKey(b);
    for (let i = 0; i < ka.length; i++) {
      if (ka[i]! !== kb[i]!) return ka[i]! < kb[i]! ? -1 : 1;
    }
    return 0;
  });
  return cands.map(({ item }) => item);
}

function isCartActionName(name: string): boolean {
  const t = cleanText(name);
  if (/\b(?:wish\s*list|registry|compare|gift|list|reorder)\b/i.test(t)) return false;
  return /\badd\s+to\s+(?:cart|bag|basket|trolley)\b/i.test(t) || /\badd\s+to\s+cart\b/i.test(t);
}

export function isFinalActionName(name: string): boolean {
  const t = cleanText(name).toLowerCase();
  if (!t) return false;
  if (
    /\b(?:place\s+(?:your\s+|the\s+)?order|confirm\s+(?:and|&)?\s*(?:pay|purchase|order|booking|reservation)|complete\s+(?:booking|purchase|order|payment)|finish\s+(?:booking|order|purchase|payment)|pay\s+now|pay\s+total|pay\s+with|purchase|submit\s+(?:order|payment|booking)|place\s+booking|order\s+now)\b/.test(
      t,
    ) ||
    /\bpay\b(?:\s*[:$€£]\s*[\d.,]+|\s+\d[\d.,]*(?:\s*(?:usd|eur|gbp))?|\s+(?:now|total|today|securely)\b)/i.test(t) ||
    /^(?:pay|pay\s+now|order\s+now|place\s+order|complete\s+order|buy\s+now|buy\s+it\s+now|purchase\s+now|book\s+now|reserve\s+now)$/.test(
      t,
    )
  )
    return true;
  return false;
}

function isBuyNowName(name: string): boolean {
  return /\b(?:buy\s+now|buy\s+it\s+now|purchase\s+now|order\s+now)\b/i.test(cleanText(name));
}

function isSearchField(el: AgentElement): boolean {
  if (el.disabled === true || el.sensitive === true || isSensitiveElement(el)) return false;
  const role = (el.role ?? "").toLowerCase();
  if (role === "searchbox") return true;
  if (el.tag === "input") {
    const type = (el.type ?? "text").toLowerCase();
    if (["hidden", "password", "email", "checkbox", "radio", "submit", "button", "file"].includes(type)) return false;
  }
  if (el.tag === "select" || el.tag === "textarea") return false;
  const hay = normalizeLabel(`${el.name} ${el.placeholder ?? ""} ${el.context ?? ""}`);
  const nameAttr = normalizeLabel(`${el.id} ${el.type ?? ""}`);
  if (/\b(?:search|search products|search site|search for)\b/.test(hay)) return true;
  if (/(?:^| )q(?: |$)/.test(nameAttr) || /\bquery\b/.test(hay)) return true;
  return false;
}

function findSearchField(page: AgentPage): AgentElement | undefined {
  const els = elementsOf(page).filter((el) => visibleEnabled(el) && isSearchField(el));
  return (
    els.find((el) => /searchbox/i.test(el.role)) ??
    els.find((el) => /search/i.test(el.name)) ??
    els.find((el) => /^q$/i.test(el.id) || el.type === "search") ??
    els[0]
  );
}

function findSearchButton(page: AgentPage, field: AgentElement): AgentElement | undefined {
  const candidates = elementsOf(page).filter(
    (el) =>
      visibleEnabled(el) &&
      (el.role === "button" || el.role === "link") &&
      /^(?:search|go|submit|find|search now|search site)$/i.test(cleanText(el.name)),
  );
  if (!candidates.length) return undefined;
  // Prefer a button close to the field vertically.
  candidates.sort((a, b) => Math.abs(a.rect.y - field.rect.y) - Math.abs(b.rect.y - field.rect.y));
  return candidates[0];
}

function findConsentButton(page: AgentPage): AgentElement | undefined {
  const head = (page.text ?? "").slice(0, 5000);
  if (!/\b(?:cookie|cookies|consent|privacy|gdpr|tracking)\b/i.test(head)) return undefined;
  const buttons = elementsOf(page).filter(
    (el) => (el.role === "button" || el.role === "link") && visibleEnabled(el) && cleanText(el.name).length <= 40,
  );
  const pref = [
    /^(?:reject|decline)(?:\s+(?:all|optional|non-essential|unnecessary))?(?:\s+cookies)?$/i,
    /^(?:accept|allow)(?:\s+(?:all|optional))?(?:\s+cookies)?$/i,
    /^(?:only\s+)?(?:allow|accept)\s+(?:essential|necessary|required)(?:\s+cookies)?$/i,
    /^(?:i agree|agree)$/i,
    /^(?:close|dismiss|got it|ok|no thanks)$/i,
  ];
  for (const re of pref) {
    const hit = buttons.find((el) => re.test(cleanText(el.name)));
    if (hit) return hit;
  }
  return undefined;
}

function isSearchPage(page: AgentPage, searchUrl: string): boolean {
  const sh = hostOf(searchUrl);
  const ph = hostOf(page.url);
  if (!sh || !ph || !hostMatches(ph, sh)) return false;
  let path = "";
  try {
    path = new URL(page.url).pathname;
  } catch {
    // ignore
  }
  return /^\/search\b/i.test(path) || /[?&](?:q|query|p)=/i.test(page.url);
}

function unwrapRedirectUrl(href: string, currentHost: string): string {
  const raw = cleanText(href);
  if (!/^https?:\/\//i.test(raw)) return raw;
  try {
    const u = new URL(raw);
    if (!hostMatches(u.hostname, currentHost)) return u.href;
    for (const key of ["q", "url", "u", "target", "dest"]) {
      const value = u.searchParams.get(key);
      if (value && /^https?:\/\//i.test(value)) {
        try {
          return new URL(value).href;
        } catch {
          // keep looking
        }
      }
    }
    return u.href;
  } catch {
    return raw;
  }
}

export interface SearchResult {
  title: string;
  url: string;
  context: string;
  score: number;
}

function searchResults(page: AgentPage, searchUrl: string, task: AgentTask): SearchResult[] {
  const sh = hostOf(searchUrl);
  const sd = baseDomain(sh);
  const tokens = queryTokens(task.query);
  const out: SearchResult[] = [];
  const seen = new Set<string>();
  for (const el of elementsOf(page)) {
    if (el.role !== "link" || !el.href) continue;
    const href = unwrapRedirectUrl(el.href, hostOf(page.url));
    if (!/^https?:\/\//i.test(href)) continue;
    const h = hostOf(href);
    if (!h || hostMatches(h, sh) || hostMatches(h, sd)) continue;
    const title = cleanText(el.name || el.context || "");
    if (title.length < 4) continue;
    if (
      /^(?:sign in|log in|settings|privacy|terms|help|about|images|videos|news|maps|shopping|more|tools|web|all|next|previous)$/i.test(
        title,
      )
    )
      continue;
    const context = cleanText(el.context ?? "");
    const key = normalizeUrl(href);
    if (seen.has(key)) continue;
    seen.add(key);
    const hay = `${title} ${context}`;
    let score = tokens.length ? tokenScore(tokens, hay) * 10 : 0;
    if (/\$\s*\d|\d[\d,]*\s*(?:USD|EUR|GBP)/i.test(hay)) score += 2.5;
    if (/\b(?:buy|price|shop|deal|store|cart|order|cheap|sale)\b/i.test(hay)) score += 1.5;
    if (task.site && task.siteUrl) {
      const targetHost = hostOf(task.siteUrl);
      if (targetHost && (hostMatches(h, targetHost) || h.includes(normalizeLabel(task.site).replace(/ /g, ""))))
        score += 12;
    }
    if (/\/(?:watch|video|news|reel|reels)\b/i.test(href)) score -= 2;
    out.push({ title, url: href, context, score });
  }
  return out.sort((a, b) => b.score - a.score);
}

function resultsQuestionId(page: AgentPage, results: SearchResult[]): string {
  return `results:${shortHash(
    `${normalizeUrl(page.url)}|${results
      .slice(0, 4)
      .map((r) => normalizeUrl(r.url))
      .join("|")}`,
  )}`;
}

function findPrimaryCartAction(page: AgentPage, history: AgentHistoryEntry[]): AgentElement | undefined {
  const blacklisted = new Set(
    history
      .filter((h) => h.type === "verification" && h.ok === false && h.url === page.url && h.expectedName)
      .map((h) => normalizeLabel(h.expectedName!)),
  );
  const buttons = elementsOf(page).filter(
    (el) =>
      (el.role === "button" || el.role === "link") &&
      visibleEnabled(el) &&
      isCartActionName(el.name) &&
      !blacklisted.has(normalizeLabel(el.name)),
  );
  if (!buttons.length) return undefined;
  buttons.sort(
    (a, b) =>
      Number(b.inViewport === true) - Number(a.inViewport === true) ||
      a.rect.width * a.rect.height - b.rect.width * b.rect.height,
  );
  return buttons[0];
}

function findFinalActions(page: AgentPage, history: AgentHistoryEntry[]): AgentElement[] {
  const blacklisted = new Set(
    history
      .filter((h) => h.type === "verification" && h.ok === false && h.url === page.url && h.expectedName)
      .map((h) => normalizeLabel(h.expectedName!)),
  );
  return elementsOf(page)
    .filter(
      (el) =>
        (el.role === "button" || el.role === "link") &&
        visibleEnabled(el) &&
        (isFinalActionName(el.name) || isBuyNowName(el.name)) &&
        !blacklisted.has(normalizeLabel(el.name)),
    )
    .sort((a, b) => Number(b.inViewport === true) - Number(a.inViewport === true));
}

function hasSizeControls(page: AgentPage): boolean {
  return elementsOf(page).some((el) => {
    if (!visibleEnabled(el)) return false;
    const name = normalizeLabel(el.name);
    if (name.includes("size") && (el.tag === "select" || el.role === "combobox")) return true;
    if ((el.options?.length ?? 0) >= 2 && /size/.test(normalizeLabel(`${el.name} ${el.context ?? ""}`))) return true;
    if (
      (el.role === "button" || el.role === "radio" || el.role === "option" || el.role === "link") &&
      /^(?:size )?\d{1,2}(?:\.\d)?(?:\s*[a-z]{1,3})?(?:\s*[-/]\s*\d{1,2}(?:\s*[a-z]{1,3})?)?$/.test(name)
    )
      return true;
    return false;
  });
}

function sizeOptionMatch(text: string, size: string): boolean {
  const n = normalizeLabel(text);
  const s = normalizeLabel(size);
  if (!n || !s) return false;
  if (n === s || n === `us ${s}` || n === `us size ${s}` || n === `size ${s}`) return true;
  return new RegExp(`(?:^|\\s)(?:us\\s+|size\\s+)?${escapeRe(s)}(?:$|\\s|[/-])`).test(n);
}

// A clickable size option must be a size label by itself, not a product title that happens to end in the size.
function isSizeOptionLabel(text: string, size: string): boolean {
  const n = normalizeLabel(text);
  const s = normalizeLabel(size);
  if (!n || !s) return false;
  return new RegExp(
    `^(?:(?:us|uk|eu)\\s+)?(?:size\\s+)?${escapeRe(s)}(?:\\s*(?:us|uk|eu))?(?:\\s*[-/]\\s*\\d{1,2}(?:\\.\\d)?(?:\\s*[a-z]{1,3})?)?$`,
  ).test(n);
}

function findSizeAction(
  page: AgentPage,
  task: AgentTask,
  attempted: (key: string) => boolean,
  blocked: (key: string) => boolean = () => false,
): { action?: AgentAction; unavailable?: boolean } {
  if (!task.size) return {};
  const size = task.size;
  const pageKey = normalizeUrl(page.url);
  for (const el of elementsOf(page)) {
    if (!visibleEnabled(el) || el.sensitive) continue;
    const hay = normalizeLabel(`${el.name} ${el.context ?? ""} ${(el.options ?? []).join(" ")}`);
    if (!hay.includes("size") && !/(?:^| )\d{1,2}(?:\.\d)?(?: |$)/.test(normalizeLabel(el.name))) continue;
    if (el.tag === "select" || el.role === "combobox") {
      const options = el.options ?? [];
      if (!options.length) continue;
      const labelLooksSize = /size/.test(normalizeLabel(`${el.name} ${el.context ?? ""}`));
      if (!labelLooksSize) continue;
      const match = options.find((o) => sizeOptionMatch(o, size));
      const key = `select:${pageKey}:${normalizeLabel(el.name)}:${size}`;
      if (match && !attempted(key)) {
        return {
          action: {
            kind: "select",
            elementId: el.id,
            value: match,
            expectedName: el.name,
            key,
            say: `Choosing size ${match}.`,
          },
        };
      }
      if (match) return {};
      return { unavailable: true };
    }
    if (el.role === "button" || el.role === "radio" || el.role === "option" || el.role === "link") {
      const nm = cleanText(el.name);
      if (nm.length > 42 || /\$|\badd to\b|\bbuy\b|\breviews?\b/i.test(nm)) continue;
      if (!isSizeOptionLabel(nm, size)) continue;
      if (el.checked === true) return {};
      const key = `click:${pageKey}:${normalizeLabel(nm)}:size`;
      if (blocked(key)) return { unavailable: true };
      if (attempted(key)) return {};
      return {
        action: {
          kind: "click",
          elementId: el.id,
          expectedName: nm,
          rect: el.rect,
          key,
          say: `Choosing size ${nm}.`,
        },
      };
    }
  }
  if (hasSizeControls(page)) return { unavailable: true };
  return {};
}

function paymentHandled(page: AgentPage, history: AgentHistoryEntry[]): boolean {
  const qid = `payment:${page.url}`;
  return history.some((h) => h.type === "answer" && h.questionId === qid && h.optionId === "payment-done");
}

function cartSuccess(page: AgentPage): boolean {
  const t = `${page.title ?? ""} ${page.text ?? ""}`;
  if (
    /\b(?:added\s+to\s+(?:your\s+)?(?:cart|bag|basket|trolley)|added\s+to\s+cart|item\s+added|successfully\s+added)\b/i.test(
      t,
    )
  )
    return true;
  let path = "";
  try {
    path = new URL(page.url).pathname;
  } catch {
    // ignore
  }
  if (/\/(?:cart|basket|bag)(?:\/|$|\?)/i.test(path) && /\b(?:subtotal|cart|bag|basket|quantity|checkout)\b/i.test(t))
    return true;
  return /\bsubtotal\s*\(?\s*\d+\s*items?\b/i.test(t) || /\bshopping\s+cart\s*\(\d+\)/i.test(t);
}

function findCheckoutAdvance(page: AgentPage, history: AgentHistoryEntry[]): AgentElement | undefined {
  const blacklisted = new Set(
    history
      .filter((h) => h.type === "verification" && h.ok === false && h.url === page.url && h.expectedName)
      .map((h) => normalizeLabel(h.expectedName!)),
  );
  let path = "";
  try {
    path = new URL(page.url).pathname;
  } catch {
    // ignore
  }
  const checkoutContext = /\b(?:cart|checkout|payment|order|bag|basket)\b/i.test(`${path} ${page.title ?? ""}`);
  const els = elementsOf(page).filter(
    (el) =>
      (el.role === "button" || el.role === "link") &&
      visibleEnabled(el) &&
      !blacklisted.has(normalizeLabel(el.name)) &&
      !isFinalActionName(el.name),
  );
  const direct = els.find((el) =>
    /\b(?:proceed\s+to\s+checkout|continue\s+to\s+checkout|secure\s+checkout|go\s+to\s+checkout|checkout\s+now|view\s+cart|go\s+to\s+cart|view\s+bag|go\s+to\s+bag|shopping\s+cart|view\s+basket)\b/i.test(
      el.name,
    ),
  );
  if (direct) return direct;
  if (!checkoutContext) return undefined;
  return els.find((el) =>
    /^(?:continue|next|save\s+and\s+continue|continue\s+to\s+payment|continue\s+to\s+shipping|review\s+order)$/i.test(
      cleanText(el.name),
    ),
  );
}

function buildGoogleUrl(template: string, query: string): string {
  return template.replace(/\{q\}/g, encodeURIComponent(query));
}

function searchQueryFor(task: AgentTask): string {
  let q = task.query || task.rawQuery || task.text;
  if (task.cheapest && !/\bcheap/i.test(q)) q = `cheapest ${q}`;
  if (task.maxPrice !== undefined && !/\bunder\b/i.test(q)) q += ` under $${task.maxPrice}`;
  return cleanText(q);
}

function baseDecisionFromHistory(
  page: AgentPage,
  task: AgentTask,
  history: AgentHistoryEntry[],
): AgentDecision | undefined {
  const actions = history.filter((h) => h.type === "action");
  const last = history[history.length - 1];
  const finalClicked = actions.find((a) => a.action === "click" && a.ok && a.key?.startsWith("final:"));
  if (finalClicked) {
    const confirmed =
      /\b(?:order\s+(?:number|confirmed|placed)|thank\s+you\s+for\s+(?:your\s+)?order|confirmation|receipt|booking\s+confirmed|purchase\s+complete)\b/i.test(
        `${page.title ?? ""} ${page.text ?? ""}`,
      );
    return {
      type: "done",
      summary: confirmed
        ? "The site shows an order confirmation. Nothing else was clicked."
        : "The final action was sent once. Check the page for the site's confirmation. I will not click it again.",
      say: confirmed
        ? "The site shows an order confirmation."
        : "The final action was sent once. Check the page for confirmation.",
    };
  }
  if (last?.type === "verification" && last.ok === false && last.key?.startsWith("final:")) {
    return {
      type: "done",
      summary: "OCR and accessibility did not agree on the final button. Nothing was ordered.",
      say: "I did not place the order because the final button did not pass the OCR check.",
    };
  }
  if (last?.type === "verification" && last.ok === false && last.key?.endsWith(":cart")) {
    return {
      type: "done",
      summary: "OCR and accessibility did not agree on the Add to Cart button. Nothing was added.",
      say: "I did not click Add to Cart because the button did not pass the OCR check. Nothing was added.",
    };
  }
  const clickedCart = actions.find(
    (a) => a.action === "click" && a.ok && /^click:.*\b(?:add to (?:cart|bag|basket)|buy now)\b/i.test(a.key ?? ""),
  );
  if (clickedCart && task.action === "add_to_cart" && !task.wantsCheckout) {
    if (cartSuccess(page)) {
      return {
        type: "done",
        summary: `Added to cart. ${page.title ? `Page: ${page.title}.` : ""} Nothing was purchased.`.trim(),
        say: "Added to your cart. I stopped before checkout.",
      };
    }
    if (last?.type === "action" && last.key === clickedCart.key) {
      return {
        type: "done",
        summary: `I clicked the cart button once. Check the page to confirm the item was added. I did not click it again.`,
        say: "I clicked the cart button once. Check the page to confirm.",
      };
    }
  }
  return undefined;
}

/** Pick the next visible action, question, or final answer from the current page. */
export function planAgentStep(input: AgentPlanInput): AgentDecision {
  const { task, page, history, resolved } = input;
  const searchUrlTemplate = input.searchUrl ?? DEFAULT_SEARCH_URL;
  const actions = history.filter((h) => h.type === "action");
  const answers = history.filter((h) => h.type === "answer");
  const last = history[history.length - 1];
  const lastAnswer = answers[answers.length - 1];
  const blocked = (key: string): boolean =>
    history.some((h) => h.type === "verification" && h.ok === false && h.key === key);
  const attempted = (key: string): boolean => actions.some((a) => a.key === key) || blocked(key);
  const pageHost = hostOf(page.url);
  const onSearch = isSearchPage(page, searchUrlTemplate);
  const onSite = Boolean(
    resolved &&
      (hostMatches(pageHost, hostOf(resolved.baseUrl)) || resolved.hosts.some((h) => hostMatches(pageHost, h))),
  );

  const early = baseDecisionFromHistory(page, task, history);
  if (early) return early;

  /* 1. Login pause */
  if (isLoginPage(page)) {
    const prefix = `login:${normalizeUrl(page.url)}:`;
    const count = answers.filter((a) => a.questionId?.startsWith(prefix)).length;
    const prompt =
      count === 0
        ? "Sign in in this Chrome tab. When you are done, choose “I have logged in” and I will continue. I never type passwords."
        : "The page still shows a sign-in form. Finish signing in in this tab, then choose “I have logged in” again.";
    return {
      type: "question",
      question: {
        id: `${prefix}${count + 1}`,
        kind: "login",
        prompt,
        options: [{ id: "logged-in", label: "I have logged in" }],
        allowText: false,
      },
      say: count === 0 ? "Please sign in in this tab, then tell me when you are done." : "I still see a sign-in form.",
    };
  }

  /* 2. Security check / CAPTCHA pause */
  if (isSecurityCheck(page)) {
    const prefix = `check:${normalizeUrl(page.url)}:`;
    const count = answers.filter((a) => a.questionId?.startsWith(prefix)).length;
    return {
      type: "question",
      question: {
        id: `${prefix}${count + 1}`,
        kind: "choice",
        prompt:
          "The site shows a security check. Complete it in this Chrome tab, then choose “I cleared it” and I will continue.",
        options: [
          { id: "cleared", label: "I cleared it" },
          { id: "stop", label: "Stop" },
        ],
        allowText: false,
      },
      say: "The site shows a security check. Please clear it in this tab, then tell me to continue.",
    };
  }

  /* 3. Payment pause: never type card data */
  if (isPaymentPage(page) && !paymentHandled(page, history)) {
    return {
      type: "question",
      question: {
        id: `payment:${page.url}`,
        kind: "payment",
        prompt:
          "Complete the payment details in this Chrome tab. I never type card numbers or security codes. When the payment details are ready, choose “I have finished payment”. I will still ask before any final order button.",
        options: [
          { id: "payment-done", label: "I have finished payment" },
          { id: "stop", label: "Stop" },
        ],
        allowText: false,
      },
      say: "This is the payment step. Please fill in the payment details in this tab. I will not type card numbers.",
    };
  }

  /* 4. First navigation: named site or Google */
  if (resolved && !onSite) {
    const directSearch = resolved.searchUrl && task.query && task.action !== "open";
    const target = directSearch ? resolved.searchUrl! : resolved.baseUrl;
    const navKey = directSearch ? `site-search:${resolved.name}:${task.query}` : `site:${resolved.baseUrl}`;
    const triedSiteNav = actions.some(
      (a) => a.action === "navigate" && (a.key?.startsWith("site:") || a.key?.startsWith("site-search:")) && a.ok,
    );
    if (!attempted(navKey) && !(triedSiteNav && onSite)) {
      return {
        type: "action",
        action: { kind: "navigate", url: target, key: navKey, say: `Opening ${resolved.title ?? resolved.name}.` },
        say: `Opening ${resolved.title ?? resolved.name}.`,
        ...(directSearch
          ? { note: `Using api-anything spec ${resolved.name}.${resolved.opName} to go straight to the results.` }
          : {}),
      };
    }
    // Site navigation did not land us there (or already failed): use the search engine as fallback.
    if (!onSearch) {
      const q = cleanText(`site:${resolved.domain} ${task.query}`);
      const url = buildGoogleUrl(searchUrlTemplate, q);
      const key = `xray:${resolved.domain}:${task.query}`;
      if (!attempted(key)) {
        return {
          type: "action",
          action: { kind: "navigate", url, key, say: `Searching for ${task.query} on ${resolved.domain}.` },
          say: `Searching for ${task.query} on ${resolved.domain}.`,
          note: `The site did not open directly, so I am searching ${resolved.domain} through the search engine.`,
        };
      }
    }
  }
  if (!resolved && !onSearch) {
    const q = searchQueryFor(task);
    const url = buildGoogleUrl(searchUrlTemplate, q);
    const key = `search:${q}`;
    if (!attempted(key)) {
      return {
        type: "action",
        action: { kind: "navigate", url, key, say: `Searching for ${q}.` },
        say: `Searching for ${q}.`,
      };
    }
    // Already sent a search and still not on a search page? Try the tab's current page below.
  }

  /* 5. Google/search results page */
  if (onSearch) {
    const results = searchResults(page, searchUrlTemplate, task);
    if (results.length === 0) {
      const field = findSearchField(page);
      if (field) {
        const q = searchQueryFor(task);
        const key = `fill-search:${pageHost}:${q}`;
        if (!attempted(key)) {
          return {
            type: "action",
            action: {
              kind: "fill",
              elementId: field.id,
              text: q,
              expectedName: field.name,
              submit: true,
              key,
              say: `Searching for ${q}.`,
            },
            say: `Searching for ${q}.`,
          };
        }
      }
      const waitKey = `wait:search:${normalizeUrl(page.url)}`;
      if (!attempted(waitKey)) {
        return { type: "action", action: { kind: "wait", ms: 1100, key: waitKey }, say: "Waiting for search results." };
      }
      return {
        type: "error",
        message: "I could not read any results on the search page. Check the page in Chrome.",
        say: "I could not read results on the search page.",
      };
    }
    const qid = resultsQuestionId(page, results);
    if (last?.type === "answer" && last.questionId === qid) {
      if (last.optionId === "stop") {
        return { type: "done", summary: "Stopped. Nothing was opened.", say: "Stopped." };
      }
      if (last.optionId?.startsWith("result-")) {
        const idx = Number(last.optionId.replace(/^result-/, ""));
        const picked = results.slice(0, 4)[idx - 1];
        if (picked) {
          const key = `nav:${picked.url}`;
          return {
            type: "action",
            action: { kind: "navigate", url: picked.url, key, say: `Opening ${picked.title}.` },
            say: `Opening ${picked.title}.`,
          };
        }
      }
    }
    const siteScoped = Boolean(resolved && task.site);
    let pool = results;
    if (siteScoped) {
      const targetHosts = [hostOf(resolved!.baseUrl), ...resolved!.hosts];
      const scoped = results.filter((r) => targetHosts.some((h) => hostMatches(hostOf(r.url), h)));
      if (scoped.length > 0) pool = scoped;
      else pool = [];
    }

    const takeTop = (): SearchResult | undefined => {
      const visited = new Set(history.map((h) => (h.urlAfter ? normalizeUrl(h.urlAfter) : "")).filter(Boolean));
      const current = normalizeUrl(page.url);
      for (const r of pool) {
        const u = normalizeUrl(r.url);
        if (u === current || visited.has(u)) continue;
        if (actions.some((a) => a.key === `nav:${r.url}` || a.key === `result:${u}`)) continue;
        return r;
      }
      return undefined;
    };

    if (siteScoped) {
      const top = takeTop();
      if (top) {
        return {
          type: "action",
          action: { kind: "navigate", url: top.url, key: `nav:${top.url}`, say: `Opening ${top.title}.` },
          say: `Opening ${top.title}.`,
          note: `Search results limited to ${resolved!.domain}.`,
        };
      }
      return {
        type: "done",
        summary: `I could not find another ${resolved!.domain} result for “${task.query}” on the search page.`,
        say: "I could not find another matching result for that site.",
      };
    }

    if (
      task.informational ||
      (!task.shoppingIntent &&
        pool.every((r) => !/\$\s*\d|\b(?:buy|price|shop|deal|store|cart)\b/i.test(`${r.title} ${r.context}`)))
    ) {
      if (!lastAnswer || lastAnswer.questionId !== qid) {
        return {
          type: "question",
          question: {
            id: qid,
            kind: "choice",
            prompt: `I found some results for “${task.query}”. Which one should I open?`,
            options: [
              ...results.slice(0, 4).map((r, i) => ({
                id: `result-${i + 1}`,
                label: r.title.slice(0, 100),
                description: [hostOf(r.url), r.context.slice(0, 100)].filter(Boolean).join(" · "),
              })),
              { id: "stop", label: "Stop" },
            ],
            allowText: false,
          },
          say: `I found a few results for ${task.query}. Which one should I open?`,
        };
      }
    }

    const top = takeTop();
    if (top) {
      return {
        type: "action",
        action: { kind: "navigate", url: top.url, key: `nav:${top.url}`, say: `Opening ${top.title}.` },
        say: `Opening ${top.title}.`,
      };
    }
    return {
      type: "done",
      summary: `I could not open another result for “${task.query}”.`,
      say: "I could not find another result to open.",
    };
  }

  /* 6. Added-to-cart success and checkout continuation */
  const clickedCart = actions.some(
    (a) =>
      a.action === "click" &&
      a.ok &&
      /^click:/.test(a.key ?? "") &&
      /\b(?:add to (?:cart|bag|basket|trolley)|buy now)\b/i.test(a.expectedName ?? ""),
  );
  if (clickedCart && task.action === "add_to_cart" && !task.wantsCheckout && cartSuccess(page)) {
    return {
      type: "done",
      summary: `Added to cart. ${page.title ? `Page: ${page.title}.` : ""} Nothing was purchased.`.trim(),
      say: "Added to your cart. I stopped before checkout.",
    };
  }

  /* 7. Consent banner */
  const consent = findConsentButton(page);
  if (consent) {
    const key = `click:${normalizeUrl(page.url)}:${normalizeLabel(consent.name)}:consent`;
    if (!attempted(key)) {
      return {
        type: "action",
        action: {
          kind: "click",
          elementId: consent.id,
          expectedName: consent.name,
          rect: consent.rect,
          key,
          say: `Closing the cookie notice with ${consent.name}.`,
        },
        say: `Choosing ${consent.name} on the cookie notice.`,
      };
    }
  }

  /* 8. Product page */
  const cartButton = findPrimaryCartAction(page, history);
  const buyNow = elementsOf(page).find(
    (el) => (el.role === "button" || el.role === "link") && visibleEnabled(el) && isBuyNowName(el.name),
  );
  const finalActions = findFinalActions(page, history);
  const tokens = queryTokens(task.query);
  const relevant =
    tokens.length === 0 || tokenScore(tokens, `${page.title ?? ""} ${(page.text ?? "").slice(0, 4000)}`) >= 0.5;
  const onOrderContext = /\b(?:checkout|payment|order|cart|bag|basket)\b/i.test(`${page.url} ${page.title ?? ""}`);
  // A results page can also show Add to Cart buttons in its cards. Treat it as a listing
  // (compare the candidates first) when the URL is a search/browse route with several priced results.
  let listingPath = "";
  try {
    listingPath = new URL(page.url).pathname;
  } catch {
    // keep empty
  }
  const pricedCandidates = (page.items ?? []).filter((i) => i.price !== undefined && (i.href || i.elementId));
  const distinctItemLinks = new Set(pricedCandidates.map((i) => normalizeUrl(i.href ?? "")).filter(Boolean));
  const listingRoute =
    /(?:^|\/)(?:s|search|results|browse|category|catalog|collections?|shop|store)(?:\/|$)/i.test(listingPath) ||
    /[?&](?:k|q|query|search|keywords?)=/i.test(page.url);
  const looksLikeListing = listingRoute && pricedCandidates.length >= 1 && distinctItemLinks.size >= 1;

  if (
    !looksLikeListing &&
    (cartButton || buyNow) &&
    relevant &&
    (task.action === "add_to_cart" || task.action === "buy" || task.wantsCheckout)
  ) {
    // Variant (size) selection comes before adding to cart.
    const size = findSizeAction(page, task, attempted, blocked);
    if (size.unavailable) {
      const backKey = `back:${normalizeUrl(page.url)}`;
      if (!attempted(backKey)) {
        return {
          type: "action",
          action: { kind: "back", key: backKey, say: `Size ${task.size} is not shown here. Going back.` },
          say: `Size ${task.size} is not available here. Going back to try another result.`,
        };
      }
      return {
        type: "done",
        summary: `This item does not show size ${task.size}. Nothing was added.`,
        say: `This item does not show size ${task.size}.`,
      };
    }
    if (size.action) {
      return { type: "action", action: size.action, say: size.action.say ?? `Choosing size ${task.size}.` };
    }

    const target = cartButton ?? buyNow!;
    const isFinalTarget = !cartButton && Boolean(buyNow);
    if (isFinalTarget) {
      // A Buy Now button (or a buy task with a final button) still needs explicit confirmation.
      const qid = `purchase:${shortHash(`${normalizeUrl(page.url)}|${normalizeLabel(target.name)}|${task.text}`)}`;
      if (last?.type === "answer" && last.questionId === qid) {
        if (last.optionId === "confirm") {
          const key = `final:${normalizeUrl(page.url)}:${normalizeLabel(target.name)}`;
          if (attempted(key)) {
            return {
              type: "done",
              summary:
                "The final action was sent once. Check the page for the site's confirmation. I will not click it again.",
              say: "The final action was sent once.",
            };
          }
          return {
            type: "action",
            action: {
              kind: "click",
              elementId: target.id,
              expectedName: target.name,
              rect: target.rect,
              key,
              say: `Clicking ${target.name} once.`,
            },
            say: `Clicking ${target.name}.`,
          };
        }
        return {
          type: "done",
          summary: "Stopped before purchase. Nothing was ordered.",
          say: "Stopped before purchase. Nothing was ordered.",
        };
      }
      const prompt = `Ready to continue with “${page.title || task.query}” via “${target.name}”. This can start checkout or place the order. Choose “Confirm and place order” to continue, or stop before buying.`;
      return {
        type: "question",
        question: {
          id: qid,
          kind: "purchase",
          prompt,
          options: [
            { id: "confirm", label: "Confirm and place order", description: target.name },
            {
              id: "stop",
              label: "Stop before purchase",
              description: "Leave the page open without placing the order.",
            },
          ],
          allowText: false,
        },
        say: "This is a final purchase step. Tell me to confirm, or say stop.",
      };
    }

    // Add to Cart: explicit confirmation before the write, then OCR verification and one click.
    const qid = `confirm:${shortHash(`${normalizeUrl(page.url)}|${normalizeLabel(target.name)}|${task.text}`)}`;
    const confirmAnswer = [...history].reverse().find((h) => h.type === "answer" && h.questionId === qid);
    if (confirmAnswer) {
      if (confirmAnswer.optionId === "confirm") {
        const blacklisted = new Set(
          history
            .filter((h) => h.type === "verification" && h.ok === false && h.url === page.url && h.expectedName)
            .map((h) => normalizeLabel(h.expectedName!)),
        );
        const alt = elementsOf(page)
          .filter(
            (el) =>
              (el.role === "button" || el.role === "link") &&
              visibleEnabled(el) &&
              isCartActionName(el.name) &&
              !blacklisted.has(normalizeLabel(el.name)),
          )
          .sort((a, b) => Number(b.inViewport === true) - Number(a.inViewport === true))[0];
        if (!alt) {
          return {
            type: "done",
            summary: "OCR and accessibility did not agree on the Add to Cart button. Nothing was added.",
            say: "I did not click Add to Cart because the button did not pass the OCR check. Nothing was added.",
          };
        }
        const key = `click:${normalizeUrl(page.url)}:${normalizeLabel(alt.name)}:cart`;
        if (attempted(key)) {
          return {
            type: "done",
            summary:
              "I clicked the cart button once. Check the page to confirm the item was added. I did not click it again.",
            say: "I clicked the cart button once. Check the page to confirm.",
          };
        }
        return {
          type: "action",
          action: {
            kind: "click",
            elementId: alt.id,
            expectedName: alt.name,
            rect: alt.rect,
            key,
            say: `Clicking ${alt.name} once.`,
          },
          say: `Clicking ${alt.name} once.`,
        };
      }
      return {
        type: "done",
        summary: "Cancelled. Nothing was added to the cart.",
        say: "Cancelled. Nothing was added.",
      };
    }
    const details = [page.title ? `“${page.title.slice(0, 90)}”` : task.query, `button “${target.name}”`]
      .filter(Boolean)
      .join(" · ");
    return {
      type: "question",
      question: {
        id: qid,
        kind: "confirm",
        prompt: `Add ${details} to your cart? I will click “${target.name}” once. Nothing is purchased.`,
        options: [
          { id: "confirm", label: "Yes, add to cart", description: target.name },
          { id: "cancel", label: "No, cancel" },
        ],
        allowText: false,
      },
      say: `I found ${target.name}. Should I add this item to your cart?`,
    };
  }

  /* 9. Final purchase buttons on checkout/payment pages */
  if (
    finalActions.length > 0 &&
    (task.action === "buy" || task.wantsCheckout || task.action === "add_to_cart") &&
    onOrderContext
  ) {
    const target = finalActions[0]!;
    const qid = `purchase:${shortHash(`${normalizeUrl(page.url)}|${normalizeLabel(target.name)}|${task.text}`)}`;
    if (last?.type === "answer" && last.questionId === qid) {
      if (last.optionId === "confirm") {
        const key = `final:${normalizeUrl(page.url)}:${normalizeLabel(target.name)}`;
        if (attempted(key)) {
          return {
            type: "done",
            summary:
              "The final action was sent once. Check the page for the site's confirmation. I will not click it again.",
            say: "The final action was sent once.",
          };
        }
        return {
          type: "action",
          action: {
            kind: "click",
            elementId: target.id,
            expectedName: target.name,
            rect: target.rect,
            key,
            say: `Clicking ${target.name} once.`,
          },
          say: `Clicking ${target.name} once.`,
        };
      }
      return {
        type: "done",
        summary: "Stopped before purchase. Nothing was ordered.",
        say: "Stopped before purchase. Nothing was ordered.",
      };
    }
    return {
      type: "question",
      question: {
        id: qid,
        kind: "purchase",
        prompt: `Ready to finish: “${target.name}”. This is the final purchase step. Choose “Confirm and place order” to continue, or stop before buying.`,
        options: [
          { id: "confirm", label: "Confirm and place order", description: target.name },
          { id: "stop", label: "Stop before purchase", description: "Leave the page open without placing the order." },
        ],
        allowText: false,
      },
      say: "This is the final purchase step. Tell me to confirm, or say stop.",
    };
  }

  /* 10. Checkout / cart continuation */
  if ((task.wantsCheckout || task.action === "buy") && (clickedCart || onOrderContext || cartSuccess(page))) {
    const advance = findCheckoutAdvance(page, history);
    if (advance) {
      const key = advance.href
        ? `nav:${unwrapRedirectUrl(advance.href, pageHost)}`
        : `click:${normalizeUrl(page.url)}:${normalizeLabel(advance.name)}:advance`;
      if (!attempted(key)) {
        if (advance.href) {
          const url = unwrapRedirectUrl(advance.href, pageHost);
          return {
            type: "action",
            action: { kind: "navigate", url, key, say: `Opening ${advance.name}.` },
            say: `Opening ${advance.name}.`,
          };
        }
        return {
          type: "action",
          action: {
            kind: "click",
            elementId: advance.id,
            expectedName: advance.name,
            rect: advance.rect,
            key,
            say: `Clicking ${advance.name}.`,
          },
          say: `Choosing ${advance.name}.`,
        };
      }
    }
    if (clickedCart && !onOrderContext) {
      return {
        type: "done",
        summary: `Added to cart. I could not find a checkout button. ${page.title ? `Page: ${page.title}.` : ""} Finish checkout in Chrome if you want.`,
        say: "Added to cart. I could not find a checkout button.",
      };
    }
  }

  /* 11. Result list (search results / marketplace listings) */
  const items = relevantItems(page, task, history);
  if (items.length > 0) {
    const top = items[0]!;
    const price = top.price !== undefined ? formatPrice(top.price, top.currency) : "";
    if (top.href && /^https?:\/\//i.test(top.href)) {
      const key = `nav:${top.href}`;
      if (!attempted(key)) {
        return {
          type: "action",
          action: { kind: "navigate", url: top.href, key, say: `Opening ${top.title}.` },
          say: `Opening ${top.title}${price ? `, ${price}` : ""}.`,
          ...(resolved ? { note: `Comparing results for ${task.query}.` } : {}),
        };
      }
    } else if (top.elementId) {
      const key = `click:${normalizeUrl(page.url)}:${normalizeLabel(top.title)}:result`;
      if (!attempted(key)) {
        return {
          type: "action",
          action: {
            kind: "click",
            elementId: top.elementId,
            expectedName: top.title,
            rect: elementsOf(page).find((el) => el.id === top.elementId)?.rect,
            key,
            say: `Opening ${top.title}.`,
          },
          say: `Opening ${top.title}.`,
        };
      }
    }
  }

  /* 12. Site search form */
  const searchField = findSearchField(page);
  if (searchField && task.query && task.action !== "open") {
    const q = task.query;
    const fillKey = `fill-search:${pageHost}:${q}`;
    const searchAttempted = actions.some((a) => a.action === "fill" && a.ok && a.key?.startsWith("fill-search:"));
    if (!attempted(fillKey) && !searchAttempted) {
      return {
        type: "action",
        action: {
          kind: "fill",
          elementId: searchField.id,
          text: q,
          expectedName: searchField.name,
          submit: true,
          key: fillKey,
          say: `Searching ${pageHost || "this site"} for ${q}.`,
        },
        say: `Searching for ${q}.`,
      };
    }
    if (searchAttempted && searchField.filled && !actions.some((a) => a.key === `click-search:${pageHost}:${q}`)) {
      const button = findSearchButton(page, searchField);
      if (button) {
        const key = `click-search:${pageHost}:${q}`;
        return {
          type: "action",
          action: {
            kind: "click",
            elementId: button.id,
            expectedName: button.name,
            rect: button.rect,
            key,
            say: `Choosing ${button.name}.`,
          },
          say: `Choosing ${button.name}.`,
        };
      }
    }
  }

  /* 13. X-ray fallback through the search engine for a named site */
  let detailPath = "";
  try {
    detailPath = new URL(page.url).pathname;
  } catch {
    // keep empty
  }
  const onDetailPage =
    /(?:^|\/)(?:dp|gp\/product|product|products|item|items|listing|listings|offer|offers|view)(?:\/|$)/i.test(
      detailPath,
    );
  if (resolved && task.query && !onDetailPage && !actions.some((a) => a.key?.startsWith("xray:"))) {
    const q = cleanText(`site:${resolved.domain} ${task.query}`);
    const url = buildGoogleUrl(searchUrlTemplate, q);
    const key = `xray:${resolved.domain}:${task.query}`;
    return {
      type: "action",
      action: { kind: "navigate", url, key, say: `Searching ${resolved.domain} for ${task.query}.` },
      say: `Searching ${resolved.domain} for ${task.query}.`,
      note: `No matching page controls were found on ${resolved.domain}; searching the site through the search engine.`,
    };
  }

  /* 14. A product/listing page reached for a find/search task: report the match */
  const bestPrice = parsePriceAndCurrency(`${page.title ?? ""} ${(page.text ?? "").slice(0, 6000)}`);
  const distance = parseDistance((page.text ?? "").slice(0, 6000));
  let chosenResultOpened = false;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const h = history[i]!;
    if (h.type === "answer" && h.questionId?.startsWith("results:") && h.optionId?.startsWith("result-")) {
      chosenResultOpened = true;
      break;
    }
    if (h.type === "action" && h.action !== "navigate" && h.action !== "wait" && h.action !== "scroll") break;
  }
  if (
    (relevant || chosenResultOpened) &&
    (task.action === "find" || task.action === "search" || task.action === "open")
  ) {
    const bits = [
      page.title ? `Opened “${page.title}”` : "Opened the page",
      bestPrice.price !== undefined ? formatPrice(bestPrice.price, bestPrice.currency) : "",
      distance !== undefined ? `${distance} miles` : "",
    ].filter(Boolean);
    let note = "";
    if (task.withinMiles !== undefined && distance === undefined) {
      note = " The page does not show a distance; check the location.";
    } else if (task.withinMiles !== undefined && distance !== undefined && distance > task.withinMiles) {
      note = ` This is farther than ${task.withinMiles} miles.`;
    }
    return {
      type: "done",
      summary: `${bits.join(" · ")}.${note}`,
      say: `I opened ${page.title || "the page"}${bestPrice.price !== undefined ? ` for ${formatPrice(bestPrice.price, bestPrice.currency)}` : ""}.`,
    };
  }

  /* 15. Anything else: wait once for a slow page, then stop clearly */
  const waitKey = `wait:end:${normalizeUrl(page.url)}`;
  if (!attempted(waitKey) && actions.length > 0 && last?.type === "action") {
    return {
      type: "action",
      action: { kind: "wait", ms: 900, key: waitKey },
      say: "Waiting for the page to finish loading.",
    };
  }
  const title = page.title ? ` on “${page.title}”` : "";
  return {
    type: "done",
    summary: `I could not find another matching step${title}. The page is open in Chrome for you to finish.`,
    say: "I could not find another step. The page is open for you to finish.",
  };
}
