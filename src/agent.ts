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
  /** A play/watch command ("youtube cookie play"): open the matching video and play it. */
  play?: boolean;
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

/** The item a site's api-anything read operation picked for the task, opened without a results page. */
export interface SitePick {
  url: string;
  title: string;
  price?: number;
  currency?: string;
  op: string;
}

export interface ResolvedSite {
  name: string;
  title?: string;
  baseUrl: string;
  hosts: string[];
  domain: string;
  searchUrl?: string;
  opName?: string;
  pick?: SitePick;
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
  // A plural query matches a singular title too ("horses" finds "Horse Riding"): drop a final
  // "s" (horses -> horse, cookies -> cookie) or a real "es" ending (watches -> watch, boxes -> box).
  const forms = new Set<string>([token, `${token}s`]);
  if (token.length >= 4 && token.endsWith("s") && !token.endsWith("ss")) forms.add(token.slice(0, -1));
  if (/(?:ches|shes|xes|zes|sses)$/.test(token) && token.length >= 5) forms.add(token.slice(0, -2));
  return [...forms].some((form) => new RegExp(`(?:^|[^a-z0-9])${escapeRe(form)}(?:[^a-z0-9]|$)`, "i").test(haystack));
}

export function tokenScore(tokens: string[], text: string): number {
  if (!tokens.length) return 0;
  const hay = normalizeLabel(text);
  if (!hay) return 0;
  let hit = 0;
  for (const token of tokens) if (hasToken(hay, token)) hit++;
  return hit / tokens.length;
}

/**
 * Whether a task asks for one item or video (find, play, buy, cart, or a price, size, budget or
 * distance limit) rather than only the site's own results page. A plain "{site} {query}" search
 * ("youtube cookie", "ebay cars") stops on the results page.
 */
export function taskWantsPick(task: AgentTask): boolean {
  return Boolean(
    task.play ||
      task.action === "find" ||
      task.action === "add_to_cart" ||
      task.action === "buy" ||
      task.shoppingIntent ||
      task.cheapest ||
      task.maxPrice !== undefined ||
      task.size ||
      task.withinMiles !== undefined,
  );
}

/** Whether a page's title or text carries the task's query words (or the task has no query). */
export function taskMatchesPage(page: Pick<AgentPage, "title" | "text">, task: Pick<AgentTask, "query">): boolean {
  const tokens = queryTokens(task.query);
  return tokens.length === 0 || tokenScore(tokens, `${page.title ?? ""} ${(page.text ?? "").slice(0, 4000)}`) >= 0.5;
}

function shortHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    // A path segment such as "/ref=sr_1_11" only records where the click came from.
    parsed.pathname = parsed.pathname.replace(/\/ref=[^/]+/gi, "");
    for (const key of [...parsed.searchParams.keys()]) {
      // Tracking and session parameters never change which page this is.
      if (
        /^(?:utm_|gclid$|fbclid$|msclkid$|ref(?:_|$)|pd_rd_|pf_rd_|psc$|th$|keywords?$|dib(?:_tag)?$|qid$|sr$|spc$|sp$|sp_csd$|crid$|smid$|content-id$|tracking$|referral_|__tn__|__cft__|mibextid$|rdid$|share_url$|tag$|linkcode$|creativeasin$|ascsubtag$)/i.test(
          key,
        )
      )
        parsed.searchParams.delete(key);
    }
    let out = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "") || "/"}`;
    const qs = parsed.searchParams.toString();
    if (qs) out += `?${qs}`;
    return out.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

export function hostMatches(host: string, target: string): boolean {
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

function stripSitePhrase(text: string, siteNames?: string[]): { site?: string; siteUrl?: string; rest: string } {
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
    /\bsearch\s+([a-z][a-z0-9-]{1,30})\s+for\b/i,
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
  // "amazon diesel heater", "youtube cookie", "ebay cars": a leading word that names an
  // api-anything site, then the search words or command. Ordinary-word site names ("trip",
  // "steam", "apple", "target") are left out of the site names by the catalog, so "trip to
  // paris" and "steam iron" stay web queries.
  const compact = (value: string) => normalizeLabel(value).replace(/ /g, "");
  const known = new Set((siteNames ?? []).map(compact).filter(Boolean));
  // A leading play/watch verb ("play youtube cookie") is a command, not part of the site name.
  const lead = /^(?:(?:please\s+)?(?:play|watch)\s+)?([a-z][a-z0-9-]{1,30})[\s,:]+(\S[\s\S]*)$/i.exec(cleanText(rest));
  if (lead && known.has(compact(lead[1]!)) && !SITE_STOP_WORDS.has(lead[1]!.toLowerCase())) {
    return { site: lead[1]!.toLowerCase(), rest: cleanText(lead[2]) };
  }
  return { rest: cleanText(rest) };
}

// A play/watch command: at the end ("youtube cookie play", "cars then play me a video") or
// before the query ("play youtube cookie", "youtube play cookie", "go to youtube and play cars").
// Words after a trailing command ("me", "a", "video", "song", ...) are filler. A content word
// joined to "play" ("playstation", "replay") is never a command.
const PLAY_COMMAND_SOURCE =
  "(?:play|watch)(?:\\s+(?:me|us|it|this|that|one|something|a|an|the|some|for\\s+me|now|please|first|top|video|videos|song|songs|music|movie|movies|clip|clips))*";
const PLAY_COMMAND_RE = new RegExp(`\\b${PLAY_COMMAND_SOURCE}\\s*(?:$|[,.!?])`, "i");
const PLAY_COMMAND_G = new RegExp(`\\b${PLAY_COMMAND_SOURCE}\\s*(?:$|[,.!?])`, "gi");
// A leading command keeps "video" as content ("play video games" searches "video games").
const PLAY_LEAD_SOURCE =
  "(?:play|watch)(?:\\s+(?:me|us|it|this|that|one|something|a|an|the|some|for\\s+me|now|please|first|top))*";
const PLAY_LEAD_ANY_RE = /^(?:please\s+)?(?:play|watch)(?:\s+|$)/i;
const PLAY_LEAD_RE = new RegExp(`^(?:(?:and|then|please)\\s+)*${PLAY_LEAD_SOURCE}\\s+`, "i");
const LEAD_PLAY_G = new RegExp(`^\\s*(?:(?:and|then|please)\\s+)*${PLAY_LEAD_SOURCE}\\s+`, "i");

function cleanQuery(raw: string, play = false): string {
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
  // Play words are stripped only when the task names a site: "cats play" is an ordinary query.
  if (play) {
    remove(PLAY_COMMAND_G);
    q = q.replace(LEAD_PLAY_G, " ");
  }
  q = cleanText(q)
    .replace(/^(?:(?:the|a|an|me|some|any|please|and|then)\s+)+/i, "")
    .replace(/(?:\s+(?:the|a|an|me|please|and|then))+\s*$/i, "")
    .replace(/^[,.;:-\s]+|[,.;:-\s]+$/g, "");
  return cleanText(q);
}

/** Turn a natural-language request into the small structured task the planner uses. */
export function parseAgentTask(text: string, opts: { now?: Date; siteNames?: string[] } = {}): AgentTask {
  const original = cleanText(text);
  const lower = original.toLowerCase();
  const siteInfo = stripSitePhrase(original, opts.siteNames);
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
  const hasSite = Boolean(siteInfo.site || siteInfo.siteUrl);
  // A play/watch command counts only in a task that names a site ("youtube cookie play",
  // "go to youtube and play cars", "play horses on youtube"); "cats play" stays a query.
  const play =
    hasSite && (PLAY_COMMAND_RE.test(original) || PLAY_LEAD_ANY_RE.test(original) || PLAY_LEAD_RE.test(rest));

  let action: AgentTaskAction = "search";
  if (addToCart) action = "add_to_cart";
  else if (buyVerb) action = "buy";
  else if (findVerb || play) action = "find";
  else if (openVerb) action = "open";
  else if (hasSite) action = "search";

  let query = cleanQuery(rest, play);
  if (action === "buy" || action === "add_to_cart") {
    query = cleanQuery(rest.replace(/\b(?:buy|purchase|order|reserve)\b/gi, " ").replace(/\bbook\b/gi, " "), play);
  }
  // "add <item> to my cart": the item follows the verb, not the site phrase.
  if (!query && action === "add_to_cart") {
    const itemAfterAdd = new RegExp(
      `\\b(?:add|put)\\s+(.+?)\\s+(?:to|into|in)\\s+(?:my\\s+)?(?:[a-z0-9-]+\\s+){0,2}${cartTarget}\\b`,
      "i",
    ).exec(rest);
    if (itemAfterAdd?.[1]) query = cleanQuery(itemAfterAdd[1], play);
  }
  // Remove the site phrase itself if a pattern did not cover the whole clause.
  if (!query) query = cleanQuery(original.replace(/\b(?:add|put)\b[\s\S]*$/i, " "), play);
  if (!query) query = cleanQuery(original, play);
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
    ...(play ? { play: true } : {}),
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

export function parsePriceAndCurrency(text: string): { price?: number; currency?: string } {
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

export function formatPrice(price: number, currency = "USD"): string {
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

/** A result link on a results page that shows no prices (for example a video search). */
function linkItemFromElement(el: AgentElement, pageHost: string): AgentItem | undefined {
  if (el.role !== "link" || !el.href) return undefined;
  const rawHref = unwrapRedirectUrl(el.href, pageHost);
  if (!/^https?:\/\//i.test(rawHref)) return undefined;
  // Unpriced links stay on the site: links to other hosts on a results page are ads or boilerplate.
  if (!hostMatches(hostOf(rawHref), pageHost)) return undefined;
  const title = cleanText(el.name || el.context || "").slice(0, 180);
  if (!title) return undefined;
  const context = cleanText(el.context ?? "");
  return {
    ...(el.id ? { elementId: el.id } : {}),
    title,
    text: context || title,
    href: rawHref,
  };
}

/** Whether the URL is a search or browse results route. */
function isListingRoute(url: string): boolean {
  let path = "";
  try {
    path = new URL(url).pathname;
  } catch {
    // keep empty
  }
  return (
    /(?:^|\/)(?:s|sch|search|results|browse|category|catalog|collections?|shop|store)(?:\/|$)/i.test(path) ||
    /[?&](?:k|q|query|search|search_query|keywords?|_nkw)=/i.test(url)
  );
}

const SEARCH_PARAM_KEYS = new Set([
  "q",
  "query",
  "k",
  "keyword",
  "keywords",
  "search",
  "search_query",
  "searchquery",
  "term",
  "_nkw",
  "s",
]);

/** The typed query a results page URL carries (`?k=`, `?search_query=`, `?_nkw=`), if any. */
function resultsQuery(url: string): string | undefined {
  try {
    for (const [key, value] of new URL(url).searchParams) {
      if (SEARCH_PARAM_KEYS.has(key.toLowerCase()) && value.trim()) return value.trim();
    }
  } catch {
    // not a URL
  }
  return undefined;
}

export function isRootHref(href: string | undefined): boolean {
  if (!href) return false;
  try {
    const u = new URL(href);
    return (u.pathname === "/" || u.pathname === "") && !u.search && !u.hash;
  } catch {
    return false;
  }
}

// Site navigation, channel, profile and feed links on a results page; they are never a result.
const NAV_LINK_RE =
  /(?:^|\/)(?:@[^/]+|channel|channels|user|users|c|feed|results|search|about|account|premium|shorts|playlist|playlists|upload)(?:\/|$)/i;

function isNavLikeHref(href: string): boolean {
  let path = "";
  try {
    path = new URL(href).pathname;
  } catch {
    // keep empty path
  }
  return NAV_LINK_RE.test(path);
}

/** A link that points at one item or video (a detail path or an id parameter), not a category. */
function isContentHref(href: string): boolean {
  try {
    const u = new URL(href);
    return DETAIL_PATH_RE.test(u.pathname) || /[?&](?:v|id|asin)=/i.test(u.search);
  } catch {
    return false;
  }
}

function candidatesOf(page: AgentPage, includeUnpricedLinks = false): AgentItem[] {
  const out: AgentItem[] = [];
  const seen = new Set<string>();
  const add = (item: AgentItem | undefined) => {
    if (!item) return;
    if (isRootHref(item.href)) return;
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
    // A cart or purchase button is an action on a card, never a result to open.
    if (isCartActionName(el.name) || isBuyNowName(el.name) || isFinalActionName(el.name)) continue;
    const priced = itemFromElement(el, pageHost);
    if (priced) add(priced);
    else if (includeUnpricedLinks) {
      const link = linkItemFromElement(el, pageHost);
      if (link?.href && !isNavLikeHref(link.href)) add(link);
    }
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
  const listing = isListingRoute(page.url);
  const pageHost = hostOf(page.url);
  // On a results page, keep priced cards and unpriced result links together, on the page host
  // only: a title with "$" in it, or an off-host ad card, must not hide the site's own results.
  const raw = listing
    ? candidatesOf(page, true).filter((item) => !item.href || hostMatches(hostOf(item.href), pageHost))
    : candidatesOf(page);
  let cands = raw
    .map((item) => ({
      item,
      relevance: tokens.length ? tokenScore(tokens, `${item.title} ${item.text}`) : 0.5,
    }))
    .filter(({ relevance }) => relevance >= 0.5 || tokens.length === 0);
  if (cands.length === 0 && listing && tokens.length > 0) {
    // Titles that do not contain the typed words (a typo such as "icecream") still leave the
    // site's own result links: open the first content link instead of searching elsewhere.
    cands = raw.filter((item) => Boolean(item.href) || Boolean(item.elementId)).map((item) => ({ item, relevance: 0 }));
  }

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
    const sized = cands.filter(({ item }) => sizeLabelMatch(`${item.title} ${item.text}`, task.size!));
    if (sized.length > 0) cands = sized;
  }

  cands = cands.filter(({ item }) => {
    if (item.href && normalizeUrl(item.href) === current) return false;
    if (item.href && visited.has(normalizeUrl(item.href))) return false;
    return true;
  });

  // When the size is only named as a pack count ("14 pairs"), try other results first.
  const countLike = (item: AgentItem) => {
    if (!task.size) return false;
    const text = `${item.title} ${item.text}`;
    return sizeCountMention(text, task.size) && !sizeLabelMatch(text, task.size);
  };
  // Compare prices only when most candidates show one (a product listing); a single "$" in a
  // video title must not reorder results that show no prices.
  const withPrice = cands.filter(({ item }) => item.price !== undefined).length;
  const comparePrices = !listing || withPrice * 2 > cands.length;
  const sortKey = (x: (typeof cands)[number]) => {
    const item = x.item;
    const price = comparePrices ? (item.price ?? Number.POSITIVE_INFINITY) : 0;
    const sponsored = item.sponsored ? 1 : 0;
    const counted = countLike(item) ? 1 : 0;
    // On a results page an item or video link comes before a category or profile page.
    const content = listing && (!item.href || !isContentHref(item.href)) ? 1 : 0;
    return [sponsored, counted, -x.relevance, content, price];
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
  return /^\/search\b/i.test(path) || /[?&](?:q|query|p|k|keywords?)=/i.test(page.url);
}

function unwrapRedirectUrl(href: string, currentHost: string): string {
  const raw = cleanText(href);
  if (!/^https?:\/\//i.test(raw)) return raw;
  try {
    const u = new URL(raw);
    if (!hostMatches(u.hostname, currentHost)) return u.href;
    for (const key of ["q", "url", "u", "target", "dest"]) {
      const value = u.searchParams.get(key);
      if (!value) continue;
      try {
        if (/^https?:\/\//i.test(value)) return new URL(value).href;
        // Relative redirect targets (for example /dp/ASIN) keep the current origin.
        if (/^\/(?!\/)/.test(value)) return new URL(value, u.origin).href;
      } catch {
        // keep looking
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

// Words that make a number a pack count or a measurement, not a clothing size. "In Stock" is not inches.
const SIZE_COUNT_WORDS = "pairs?|packs?|pcs|pieces?|pk|count|ct";
const SIZE_NOT_SIZE_WORDS = `${SIZE_COUNT_WORDS}|oz|ml|liters?|gb|tb|mb|inch(?:es)?|in(?!\\s+stock\\b)|ft|cm|mm|w|v|hz|mah|bit|cores?|threads?`;

// How well an option or label names the size. 0 = no match; lower scores are better.
// A range covers every size between its ends ("13-15" covers 14); "10-13" does not.
function sizeOptionScore(text: string, size: string): number {
  const raw = cleanText(text).toLowerCase();
  const s = normalizeLabel(size);
  const target = Number(s);
  if (!raw || !s) return 0;
  const esc = escapeRe(s);
  const countWord = `(?:${SIZE_COUNT_WORDS})`;
  // A plain or labelled single size: "14", "US 14", "Size 14", "14 US".
  if (new RegExp(`^(?:(?:us|uk|eu)\\s+)?(?:size\\s+)?${esc}(?:\\s*(?:us|uk|eu))?$`).test(raw)) return 1;
  if (
    new RegExp(`\\b(?:size|sz|shoe\\s+size|sock\\s+size|us|uk|eu)\\s*[:#-]?\\s*${esc}(?!\\s*${countWord}\\b)\\b`).test(
      raw,
    )
  )
    return 2;
  if (Number.isFinite(target)) {
    const re = /(\d{1,2}(?:\.\d)?)\s*(?:[-–]|to)\s*(\d{1,2}(?:\.\d)?)/g;
    let best = 0;
    for (let m = re.exec(raw); m; m = re.exec(raw)) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      if (!Number.isFinite(a) || !Number.isFinite(b) || a > b || target < a || target > b) continue;
      // Prefer a range that starts at the size, then the range closest to the size.
      const score = a === target ? 3 : 4 + (b - a) / 100 + Math.abs(target - a) / 1000;
      if (!best || score < best) best = score;
    }
    if (best) return best;
  }
  return 0;
}

// A clickable size option must be a size label by itself, not a product title that happens to end in the size.
function isSizeOptionLabel(text: string, size: string): boolean {
  const raw = cleanText(text).toLowerCase();
  if (!raw || raw.length > 32 || sizeOptionScore(raw, size) === 0) return false;
  return /^(?:(?:us|uk|eu|mens|men's|womens|women's|shoe|sock|size|sz)\s+)*\d{1,2}(?:\.\d)?(?:\s*(?:us|uk|eu))?(?:\s*(?:[-–]|to)\s*\d{1,2}(?:\.\d)?(?:\s*(?:us|uk|eu))?)?$/.test(
    raw,
  );
}

// A number range that covers the size ("13-15" for 14), but not a date or delivery range ("Dec 14-16", "12/14-12/16").
function sizeRangeMatch(raw: string, size: string): boolean {
  const target = Number(normalizeLabel(size));
  if (!Number.isFinite(target)) return false;
  const text = cleanText(raw).toLowerCase();
  const re = /(\d{1,2}(?:\.\d)?)\s*(?:[-–]|to)\s*(\d{1,2}(?:\.\d)?)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a > b || target < a || target > b) continue;
    const before = text.slice(Math.max(0, m.index - 24), m.index);
    if (/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s*$/.test(before)) continue;
    if (/\b(?:deliver(?:y|s|ed)?|arriv(?:es?|ing)|ships?|shipping|returns?|by|between|from)\s*$/.test(before)) continue;
    return true;
  }
  return false;
}

// A size label such as "Size 14", "US 14" or a size range ("13-15"). Counts like "14 pairs" are not a size.
export function sizeLabelMatch(raw: string, size: string): boolean {
  const s = normalizeLabel(size);
  if (!s) return false;
  const text = cleanText(raw).toLowerCase();
  if (!text) return false;
  const esc = escapeRe(s);
  const notCount = `(?!\\s*(?:${SIZE_NOT_SIZE_WORDS})\\b)`;
  return (
    new RegExp(`\\b(?:size|sz|shoe\\s+size|us|uk|eu)\\s*[:#-]?\\s*${esc}${notCount}\\b`, "i").test(text) ||
    new RegExp(`\\b${esc}\\s*(?:us|uk|eu)${notCount}\\b`, "i").test(text) ||
    sizeRangeMatch(text, s)
  );
}

// The size number used as a pack count: "14 pairs", "14-pack".
export function sizeCountMention(raw: string, size: string): boolean {
  const s = normalizeLabel(size);
  if (!s) return false;
  const esc = escapeRe(s);
  return new RegExp(`\\b${esc}\\s*-?\\s*(?:pairs?|packs?|pcs|pieces?|pk|count|ct)\\b`, "i").test(cleanText(raw));
}

const DETAIL_PATH_RE =
  /(?:^|\/)(?:dp|gp\/product|product|products|product-reviews|item|items|listing|listings|offer|offers|view|details?|watch|itm|ip)(?:\/|$)/i;

/** A single product or listing page, not a search/browse results page. */
export function isDetailPath(url: string): boolean {
  let path = "";
  try {
    path = new URL(url).pathname;
  } catch {
    // keep empty path
  }
  return DETAIL_PATH_RE.test(path);
}

/** Whether the page is on the resolved site (its base host or one of its hosts). */
export function onSitePage(url: string, resolved: Pick<ResolvedSite, "baseUrl" | "hosts">): boolean {
  const host = hostOf(url);
  return hostMatches(host, hostOf(resolved.baseUrl)) || resolved.hosts.some((h) => hostMatches(host, h));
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
      const match = options
        .map((o) => ({ o, score: sizeOptionScore(o, size) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => a.score - b.score)[0]?.o;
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
  // Without size controls, only continue when the page itself names the requested size.
  const evidence = `${page.title ?? ""} ${(page.text ?? "").slice(0, 6000)}`;
  if (!sizeLabelMatch(evidence, size)) return { unavailable: true };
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
  if (clickedCart && !task.wantsCheckout && (task.action === "add_to_cart" || task.action === "buy")) {
    if (cartSuccess(page)) {
      return {
        type: "done",
        summary: `Added to cart. ${page.title ? `Page: ${page.title}.` : ""} Nothing was purchased.`.trim(),
        say: "Added to your cart. I stopped before checkout.",
      };
    }
    if (last?.type === "action" && last.key === clickedCart.key) {
      // Give a slow cart drawer or toast a moment to render before reporting the result.
      const waitKey = `wait:cart:${shortHash(normalizeUrl(page.url))}`;
      if (!actions.some((a) => a.key === waitKey)) {
        return {
          type: "action",
          action: { kind: "wait", ms: 1200, key: waitKey, say: "Waiting for the cart confirmation." },
          say: "Waiting for the cart confirmation.",
        };
      }
      if (task.action === "add_to_cart") {
        return {
          type: "done",
          summary: `I clicked the cart button once. Check the page to confirm the item was added. I did not click it again.`,
          say: "I clicked the cart button once. Check the page to confirm.",
        };
      }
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
  const onSite = Boolean(resolved && onSitePage(page.url, resolved));
  // A results page reached by the site's own search URLs; never refill or search it through Google.
  const onSiteResults =
    onSite &&
    isListingRoute(page.url) &&
    actions.some((a) => a.action === "navigate" && a.ok === true && (a.key ?? "").startsWith("site-search:"));
  // A page reached by the api-anything pick is the item page, whatever its URL path.
  const pickedPage =
    onSite &&
    actions.some(
      (a) =>
        a.action === "navigate" &&
        a.ok === true &&
        (a.key ?? "").startsWith("site-pick:") &&
        Boolean(a.urlAfter) &&
        normalizeUrl(a.urlAfter!) === normalizeUrl(page.url),
    );
  const pickNavigate = (site: ResolvedSite, pick: SitePick, key: string): AgentDecision => {
    const price = pick.price !== undefined ? ` · ${formatPrice(pick.price, pick.currency)}` : "";
    return {
      type: "action",
      action: { kind: "navigate", url: pick.url, key, say: `Opening ${pick.title}.` },
      say: `Opening ${pick.title}${pick.price !== undefined ? `, ${formatPrice(pick.price, pick.currency)}` : ""}.`,
      note: `api-anything ${site.name}.${pick.op} found “${pick.title}”${price}. Opening it directly.`,
    };
  };
  const wantsSpecific = taskWantsPick(task);
  // A pick is used only when the task asks for one item or video; a plain site search shows results.
  const pick = resolved?.pick && wantsSpecific && task.query && task.action !== "open" ? resolved.pick : undefined;
  // Whether this page already answers the task: the picked page, an item/video page that names
  // the query (for a task that asks for one item or video), or a results page whose URL query is
  // this task's query. A plain site search always goes to the site's own results page.
  const onTaskPage = (() => {
    if (pickedPage) return true;
    if (isDetailPath(page.url)) return wantsSpecific && taskMatchesPage(page, task);
    if (!isListingRoute(page.url)) return false;
    if (task.action === "open" || !task.query) return true;
    const searched = resultsQuery(page.url);
    if (!searched) return false;
    const tokens = queryTokens(task.query);
    return tokens.length === 0 || tokenScore(tokens, searched) >= 0.5;
  })();
  // Open the picked item, or (when asked) the site's results URL for this query. Shared by steps
  // 4b and 7b; undefined when both were already tried.
  const openPickOrResults = (
    site: ResolvedSite,
    now: SitePick | undefined,
    resultsIfTried: boolean,
  ): AgentDecision | undefined => {
    if (now && normalizeUrl(now.url) !== normalizeUrl(page.url)) {
      const pickKey = `site-pick:${site.name}:${task.query}`;
      if (!attempted(pickKey)) return pickNavigate(site, now, pickKey);
    }
    if (resultsIfTried && site.searchUrl) {
      const navKey = `site-search:${site.name}:${task.query}`;
      if (!attempted(navKey)) {
        const siteName = site.title ?? site.name;
        return {
          type: "action",
          action: {
            kind: "navigate",
            url: site.searchUrl,
            key: navKey,
            say: `Searching ${siteName} for ${task.query}.`,
          },
          say: `Searching ${siteName} for ${task.query}.`,
          note: `The tab is on another page of ${siteName}; going to its results for “${task.query}”.`,
        };
      }
    }
    return undefined;
  };
  const siteTargetHosts = resolved ? [hostOf(resolved.baseUrl), ...resolved.hosts] : [];
  // Search-engine results that belong to the named site: step 5 opens one instead of the site home.
  const siteResults =
    onSearch && resolved && task.site
      ? searchResults(page, searchUrlTemplate, task).filter((r) =>
          siteTargetHosts.some((h) => hostMatches(hostOf(r.url), h)),
        )
      : [];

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
          "The site shows a security check. Complete it in this Chrome tab. I will continue automatically when the check is gone, or choose “I cleared it” now.",
        options: [
          { id: "cleared", label: "I cleared it" },
          { id: "stop", label: "Stop" },
        ],
        allowText: false,
      },
      say: "The site shows a security check. Please clear it in this tab. I will continue when it is gone.",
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

  /* 4. First navigation: named site or Google. On a search-results page, step 5 picks a site result first when one is there. */
  if (resolved && !onSite && siteResults.length === 0) {
    // An item picked by the site's api-anything read operation opens directly, before any results page.
    const pickKey = pick ? `site-pick:${resolved.name}:${task.query}` : "";
    if (pick && !attempted(pickKey)) return pickNavigate(resolved, pick, pickKey);
    const directSearch = resolved.searchUrl && task.query && task.action !== "open";
    const target = directSearch ? resolved.searchUrl! : resolved.baseUrl;
    const navKey = directSearch ? `site-search:${resolved.name}:${task.query}` : `site:${resolved.baseUrl}`;
    const triedSiteNav = actions.some(
      (a) =>
        a.action === "navigate" &&
        (a.key?.startsWith("site:") || a.key?.startsWith("site-search:") || a.key?.startsWith("site-pick:")) &&
        a.ok,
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

  /* 4b. Already on the named site but on another page (a home page, a results page for another
     query, an unrelated video/item, or any video/item page for a plain results search): open the
     pick, or go straight to the results URL. */
  if (resolved && onSite && task.query && task.action !== "open" && !pickedPage && !onTaskPage) {
    const go = openPickOrResults(resolved, pick, true);
    if (go) return go;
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
    if (siteScoped) pool = siteResults;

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
      // A plain site search ("youtube cookie") goes to the site's own results, not one search hit.
      if (resolved && !wantsSpecific && resolved.searchUrl) {
        const navKey = `site-search:${resolved.name}:${task.query}`;
        if (!attempted(navKey)) {
          const siteName = resolved.title ?? resolved.name;
          return {
            type: "action",
            action: {
              kind: "navigate",
              url: resolved.searchUrl,
              key: navKey,
              say: `Searching ${siteName} for ${task.query}.`,
            },
            say: `Searching ${siteName} for ${task.query}.`,
            note: `Opening ${siteName}'s own results for the search.`,
          };
        }
      }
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

  /* 7b. api-anything pick on the site: a results page opens the picked item instead of searching again */
  if (resolved && pick && onSite && !pickedPage && !isDetailPath(page.url)) {
    const go = openPickOrResults(resolved, pick, false);
    if (go) return go;
  }

  /* 8. Product page */
  const cartButton = findPrimaryCartAction(page, history);
  const buyNow = elementsOf(page).find(
    (el) => (el.role === "button" || el.role === "link") && visibleEnabled(el) && isBuyNowName(el.name),
  );
  const finalActions = findFinalActions(page, history);
  const relevant = taskMatchesPage(page, task);
  const onOrderContext = /\b(?:checkout|payment|order|cart|bag|basket)\b/i.test(`${page.url} ${page.title ?? ""}`);
  // A results page can also show Add to Cart buttons in its cards. Treat it as a listing
  // (compare the candidates first) when the URL is a search/browse route with priced results.
  // Product pages keep query parameters such as "keywords=" in their URL, so detail paths
  // (including product-reviews) are never treated as listings.
  const detailPage = pickedPage || isDetailPath(page.url);
  const pricedCandidates = (page.items ?? []).filter((i) => i.price !== undefined && (i.href || i.elementId));
  const distinctItemLinks = new Set(pricedCandidates.map((i) => normalizeUrl(i.href ?? "")).filter(Boolean));
  const listingRoute = isListingRoute(page.url);
  const looksLikeListing = !detailPage && listingRoute && pricedCandidates.length >= 1 && distinctItemLinks.size >= 1;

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
        const say = `Size ${task.size} is not shown here. Going back to try another result.`;
        // Prefer opening the page that led here: browser back can skip it on single-page sites.
        const current = normalizeUrl(page.url);
        const from = [...actions].reverse().find(
          (a) =>
            a.action === "navigate" &&
            a.ok &&
            // The pick navigate points at the same item; going back must use the page before it.
            !(a.key ?? "").startsWith("site-pick:") &&
            a.url &&
            a.urlAfter &&
            normalizeUrl(a.urlAfter) === current &&
            /^https?:\/\//i.test(a.url) &&
            normalizeUrl(a.url) !== current,
        );
        if (from?.url) {
          return {
            type: "action",
            action: { kind: "navigate", url: from.url, key: backKey, say },
            say,
          };
        }
        return {
          type: "action",
          action: { kind: "back", key: backKey, say },
          say,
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

  /* 11. Result list (search results / marketplace listings); never a detail page's related items */
  const items = detailPage ? [] : relevantItems(page, task, history);
  if (items.length > 0) {
    // A plain site search ("youtube cookie", "ebay cars") stops on the site's own results page.
    if (resolved && onSite && listingRoute && !wantsSpecific) {
      const siteName = resolved.title ?? resolved.name;
      return {
        type: "done",
        summary: `Showing ${siteName} results for “${task.query}”. The results page is open in Chrome.`,
        say: `Here are the ${siteName} results for ${task.query}.`,
      };
    }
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

  /* 12. Site search form (not on a detail page: a find task reports the page in step 14 instead) */
  const searchField = findSearchField(page);
  if (!detailPage && !onSiteResults && searchField && task.query && task.action !== "open") {
    const q = task.query;
    const here = shortHash(normalizeUrl(page.url));
    const fillKey = `fill-search:${pageHost}:${here}:${q}`;
    const filledHere = actions.some(
      (a) => a.action === "fill" && a.ok && a.text === q && normalizeUrl(a.url ?? "") === normalizeUrl(page.url),
    );
    if (!filledHere && !attempted(fillKey)) {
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
    if (filledHere) {
      const clickKey = `click-search:${pageHost}:${here}:${q}`;
      if (searchField.filled && !attempted(clickKey)) {
        const button = findSearchButton(page, searchField);
        if (button) {
          return {
            type: "action",
            action: {
              kind: "click",
              elementId: button.id,
              expectedName: button.name,
              rect: button.rect,
              key: clickKey,
              say: `Choosing ${button.name}.`,
            },
            say: `Choosing ${button.name}.`,
          };
        }
      }
      // Script-driven search boxes can take a moment to show results; wait once before other fallbacks.
      const waitKey = `wait:search:${here}:${q}`;
      if (actions.some((a) => a.key === fillKey) && !attempted(waitKey)) {
        return {
          type: "action",
          action: { kind: "wait", ms: 1500, key: waitKey, say: "Waiting for search results." },
          say: "Waiting for search results.",
        };
      }
    }
  }

  /* 13. X-ray fallback through the search engine for a named site (never from its own results page) */
  if (onSiteResults && resolved && !detailPage) {
    const name = resolved.title ?? resolved.name;
    return {
      type: "done",
      summary: `I could not find a matching result on ${name}. The results page is open in Chrome for you to pick one.`,
      say: `I could not find a matching result on ${name}. The results page is open for you.`,
    };
  }
  if (resolved && task.query && !detailPage && !actions.some((a) => a.key?.startsWith("xray:"))) {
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
  // On a picked item page the price from the api-anything pick is the price that was chosen;
  // the first amount in the page text can be an unrelated coupon or badge.
  const pickedPrice = pickedPage && resolved?.pick?.price !== undefined ? resolved.pick : undefined;
  const bestPrice = pickedPrice
    ? { price: pickedPrice.price, currency: pickedPrice.currency }
    : parsePriceAndCurrency(`${page.title ?? ""} ${(page.text ?? "").slice(0, 6000)}`);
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
    (relevant || chosenResultOpened || pickedPage) &&
    (task.action === "find" || task.action === "search" || task.action === "open")
  ) {
    // A tab title can start with a notification count such as "(7)"; it is not part of the page name.
    const shownTitle = cleanText(page.title ?? "").replace(/^\(\d+\+?\)\s*/, "");
    const playing = Boolean(task.play) && relevant;
    const bits = [
      shownTitle
        ? `${playing ? "Playing" : "Opened"} “${shownTitle}”`
        : playing
          ? "Playing the video"
          : "Opened the page",
      bestPrice.price !== undefined ? formatPrice(bestPrice.price, bestPrice.currency) : "",
      distance !== undefined ? `${distance} miles` : "",
    ].filter(Boolean);
    let note = "";
    if (task.withinMiles !== undefined && distance === undefined) {
      note = " The page does not show a distance; check the location.";
    } else if (task.withinMiles !== undefined && distance !== undefined && distance > task.withinMiles) {
      note = ` This is farther than ${task.withinMiles} miles.`;
    }
    const priceText = bestPrice.price !== undefined ? ` for ${formatPrice(bestPrice.price, bestPrice.currency)}` : "";
    return {
      type: "done",
      summary: `${bits.join(" · ")}.${note}`,
      say: playing
        ? `Playing ${shownTitle || "the video"}${priceText}.`
        : `I opened ${shownTitle || "the page"}${priceText}.`,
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
