/**
 * Rank the items in an api-anything read operation's answer and pick the one to open.
 * Generic over the answer's shape: a list (or nested lists) of objects with a title, a link on
 * the site and, for priced items, a price. Relevance comes first, then a contiguous phrase match
 * (so "diesel heater" prefers "VEVOR Diesel Heater" over "Engine Block Heater ... Diesel"), then
 * the lowest price. A size-named pack count ("14 pairs") sorts after size labels.
 */
import {
  type AgentTask,
  hostMatches,
  hostOf,
  isRootHref,
  normalizeLabel,
  normalizeUrl,
  parsePriceAndCurrency,
  queryTokens,
  type SitePick,
  sizeCountMention,
  sizeLabelMatch,
  tokenScore,
} from "./agent.js";

const MAX_OBJECTS = 300;
const TITLE_KEYS = ["title", "name", "label", "heading", "headline"];
const PRICE_KEYS = ["price", "cost", "amount"];
// Common names of an item's link field; image and media fields are never the item's page.
const LINK_KEYS = new Set([
  "url",
  "href",
  "link",
  "permalink",
  "producturl",
  "product_url",
  "itemurl",
  "item_url",
  "linkurl",
  "link_url",
  "pageurl",
  "page_url",
  "detailurl",
  "detail_url",
  "listingurl",
  "listing_url",
  "weburl",
  "web_url",
]);

export interface PickOptions {
  baseUrl: string;
  hosts: string[];
  opName: string;
  /** Item-page URL templates from the site's read operations, for answers that carry an id but no link. */
  details?: PickDetail[];
}

/** One URL template and the single required param it fills, e.g. a video watch URL from a video id. */
export interface PickDetail {
  template: string;
  param: string;
}

function titleOf(obj: Record<string, unknown>): string {
  for (const key of TITLE_KEYS) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) return v.replace(/\s+/g, " ").trim();
  }
  return "";
}

function linkOf(obj: Record<string, unknown>): string | undefined {
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value !== "string" || !LINK_KEYS.has(key.toLowerCase())) continue;
    const raw = value.trim();
    if (/^https?:\/\//i.test(raw) || (raw.startsWith("/") && !raw.startsWith("//"))) return raw;
  }
  return undefined;
}

function priceOf(obj: Record<string, unknown>): { price?: number; currency?: string } {
  for (const key of PRICE_KEYS) {
    const v = obj[key];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return { price: v };
    if (typeof v !== "string") continue;
    const raw = v.trim();
    if (/^\d[\d,]*(?:\.\d{1,2})?$/.test(raw)) {
      const n = Number(raw.replace(/,/g, ""));
      if (Number.isFinite(n)) return { price: n };
    }
    const parsed = parsePriceAndCurrency(raw);
    if (parsed.price !== undefined) return parsed;
  }
  return {};
}

/** A URL-safe id value from a result field, or undefined for text with spaces or punctuation. */
function idValue(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const raw = String(value).trim();
  return /^[A-Za-z0-9._~-]{1,120}$/.test(raw) ? raw : undefined;
}

/**
 * Fill an item-page URL template (for example a watch URL) from an item's id field when the
 * answer has no link. An exact param name matches first; a param ending in "id" (videoId,
 * productId) can fill from an "id" field.
 */
function detailLinkOf(obj: Record<string, unknown>, details: PickDetail[]): string | undefined {
  if (!details.length) return undefined;
  const fields = Object.entries(obj).flatMap(([key, value]) => {
    const v = idValue(value);
    return v === undefined ? [] : [{ key: key.toLowerCase().replace(/[^a-z0-9]/g, ""), value: v }];
  });
  if (!fields.length) return undefined;
  for (const detail of details) {
    if (!detail.template.includes(`{${detail.param}}`)) continue;
    const param = detail.param.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!param) continue;
    const hit =
      fields.find((f) => f.key === param) ??
      (param.length > 2 && param.endsWith("id") ? fields.find((f) => f.key === "id") : undefined);
    if (!hit) continue;
    const filled = detail.template.split(`{${detail.param}}`).join(encodeURIComponent(hit.value));
    if (filled.includes("{") && /\{[a-zA-Z0-9_]+\}/.test(filled)) continue;
    return filled;
  }
  return undefined;
}

/** Every object in the answer that has a title and a link (or fillable item id), at most MAX_OBJECTS deep-first. */
function objectsOf(data: unknown, details: PickDetail[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  const walk = (value: unknown, depth: number) => {
    if (out.length >= MAX_OBJECTS || depth > 4 || !value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const v of value.slice(0, 100)) walk(v, depth + 1);
      return;
    }
    const obj = value as Record<string, unknown>;
    if (titleOf(obj) && (linkOf(obj) || detailLinkOf(obj, details))) {
      out.push(obj);
      return;
    }
    for (const v of Object.values(obj).slice(0, 50)) walk(v, depth + 1);
  };
  walk(data, 0);
  return out;
}

/** Pick the item to open from an operation's data, or undefined when none fits the task. */
export function pickFromResult(data: unknown, task: AgentTask, opts: PickOptions): SitePick | undefined {
  const tokens = queryTokens(task.query);
  const phrase = tokens.join(" ");
  const seen = new Set<string>();
  const details = opts.details ?? [];
  const cands: { pick: SitePick; relevance: number; sponsored: boolean; counted: boolean; phrased: boolean }[] = [];
  for (const obj of objectsOf(data, details)) {
    const title = titleOf(obj);
    const rawLink = linkOf(obj) ?? detailLinkOf(obj, details);
    if (!title || !rawLink) continue;
    let url: string;
    try {
      url = new URL(rawLink, opts.baseUrl).href;
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(url) || isRootHref(url)) continue;
    if (!opts.hosts.some((h) => hostMatches(hostOf(url), h))) continue;
    const key = normalizeUrl(url);
    if (seen.has(key)) continue;
    const relevance = tokens.length ? tokenScore(tokens, title) : 0.5;
    if (tokens.length && relevance < 0.5) continue;
    const { price, currency } = priceOf(obj);
    if (task.maxPrice !== undefined && price !== undefined && price > task.maxPrice) continue;
    seen.add(key);
    cands.push({
      pick: {
        url,
        title: title.slice(0, 180),
        ...(price !== undefined ? { price } : {}),
        ...(price !== undefined && currency ? { currency } : {}),
        op: opts.opName,
      },
      relevance,
      sponsored: obj.sponsored === true || /\bsponsored\b/i.test(title),
      counted: Boolean(task.size && sizeCountMention(title, task.size) && !sizeLabelMatch(title, task.size)),
      phrased: tokens.length <= 1 || normalizeLabel(title).includes(phrase),
    });
  }
  let pool = cands;
  if (task.size) {
    const sized = pool.filter((c) => sizeLabelMatch(c.pick.title, task.size!));
    if (sized.length) pool = sized;
  }
  const sortKey = (c: (typeof cands)[number]) => [
    c.sponsored ? 1 : 0,
    c.counted ? 1 : 0,
    -c.relevance,
    c.phrased ? 0 : 1,
    c.pick.price ?? Number.POSITIVE_INFINITY,
  ];
  pool.sort((a, b) => {
    const ka = sortKey(a);
    const kb = sortKey(b);
    for (let i = 0; i < ka.length; i++) {
      if (ka[i] !== kb[i]) return ka[i]! < kb[i]! ? -1 : 1;
    }
    return 0;
  });
  return pool[0]?.pick;
}
