/**
 * Pure, deterministic helpers for the browser pilot: task parsing, operation choice, argument
 * mapping, page-role matching and option extraction. No browser, network or model is used here.
 */
import type {
  PilotField,
  PilotHints,
  PilotOperationInfo,
  PilotParamInfo,
  PilotSnapshot,
  PilotTask,
  TaskAction,
  TaskKind,
} from "./pilot.js";

export type FieldRole = "origin" | "destination" | "date" | "returnDate" | "passengers";

export interface TravelOption {
  id: string;
  label: string;
  description?: string;
  airline?: string;
  price?: number;
  currency?: string;
  durationMinutes?: number;
  url?: string;
  selector?: string;
}

const MONTHS: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};
const MONTH_RE = Object.keys(MONTHS)
  .sort((a, b) => b.length - a.length)
  .join("|");

function isoDate(year: number, month: number, day: number): string | undefined {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return undefined;
  if (year < 1970 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

interface FoundDate {
  date: string;
  raw: string;
  index: number;
}

function findDate(text: string, now: Date): FoundDate | undefined {
  const today = now.toISOString().slice(0, 10);
  const check = (
    match: RegExpExecArray,
    year: number | undefined,
    month: number,
    day: number,
  ): FoundDate | undefined => {
    if (year !== undefined) {
      const iso = isoDate(year, month, day);
      return iso ? { date: iso, raw: match[0], index: match.index } : undefined;
    }
    const thisYear = now.getUTCFullYear();
    const first = isoDate(thisYear, month, day);
    if (!first) return undefined;
    const date = first >= today ? first : (isoDate(thisYear + 1, month, day) ?? first);
    return { date, raw: match[0], index: match.index };
  };

  const iso = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/.exec(text);
  if (iso) {
    const valid = check(iso, Number(iso[1]), Number(iso[2]), Number(iso[3]));
    if (valid) return valid;
  }
  const monthFirst = new RegExp(`\\b(${MONTH_RE})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, "i").exec(
    text,
  );
  if (monthFirst) {
    const month = MONTHS[monthFirst[1]!.toLowerCase()];
    const valid = check(
      monthFirst,
      monthFirst[3] ? Number(monthFirst[3]) : undefined,
      month ?? 0,
      Number(monthFirst[2]),
    );
    if (valid) return valid;
  }
  const dayFirst = new RegExp(
    `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_RE})\\.?(?:,?\\s+(\\d{4}))?\\b`,
    "i",
  ).exec(text);
  if (dayFirst) {
    const month = MONTHS[dayFirst[2]!.toLowerCase()];
    const valid = check(dayFirst, dayFirst[3] ? Number(dayFirst[3]) : undefined, month ?? 0, Number(dayFirst[1]));
    if (valid) return valid;
  }
  const numeric = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(text);
  if (numeric) {
    const valid = check(numeric, Number(numeric[3]), Number(numeric[1]), Number(numeric[2]));
    if (valid) return valid;
  }
  return undefined;
}

/** A date typed freely ("December 14th 2027", "2027-12-14", "14 Dec 2027") -> YYYY-MM-DD. */
export function parseDateText(text: string, now: Date = new Date()): string | undefined {
  return findDate(text, now)?.date;
}

/** Human-readable date for text fields; native date inputs get the ISO form instead. */
export function humanDate(iso: string): string {
  const date = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }).format(
      date,
    );
  } catch {
    return iso;
  }
}

/** One owner for the voice, typed and UI stop phrases. */
const STOP_PHRASE_SOURCE =
  "^(?:please )?(?:stop|stop now|stop automation|stop the automation|emergency stop|abort|abort automation|cancel automation|halt)(?: (?:please|now|automation|the automation|everything|immediately))*$";
const STOP_NON_WORD_SOURCE = "[^\\p{L}\\p{N}\\s]";
const STOP_SPACE_SOURCE = "\\s+";
const STOP_PHRASE = new RegExp(STOP_PHRASE_SOURCE);

/** JS expression the control panel embeds so voice stop acts before the next speech result. */
export const STOP_MATCHER_JS = `function (text) {
  var clean = String(text || "").toLowerCase().replace(new RegExp(${JSON.stringify(STOP_NON_WORD_SOURCE)}, "gu"), " ").replace(new RegExp(${JSON.stringify(STOP_SPACE_SOURCE)}, "g"), " ").trim();
  return new RegExp(${JSON.stringify(STOP_PHRASE_SOURCE)}).test(clean);
}`;

/** The voice/typed stop command. Short commands only, so "stop at the store" is not a stop. */
export function isStopCommand(text: string): boolean {
  const clean = text
    .toLowerCase()
    .replace(new RegExp(STOP_NON_WORD_SOURCE, "gu"), " ")
    .replace(new RegExp(STOP_SPACE_SOURCE, "g"), " ")
    .trim();
  return STOP_PHRASE.test(clean);
}

function cleanPlace(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const clean = value
    .replace(/\s+/g, " ")
    .replace(/^[\s,.;:-]+|[\s,.;:-]+$/g, "")
    .replace(/^(?:the|a|an)\s+/i, "")
    .replace(/\s+(?:please|today|tomorrow|now)$/i, "")
    .trim();
  if (/^here$/i.test(clean)) return "here";
  if (!clean || clean.length > 80) return undefined;
  if (/^(?:one way|round trip|cheapest|fastest|direct|nonstop|please)$/i.test(clean)) return undefined;
  return clean;
}

const SITE_STOP = "(?:and|to|for|on|at|with|book|find|search|get|buy|reserve|cheapest|fastest|please)";
const BAD_SITE =
  /\b(?:here|there|airline|airlines|flight|flights|plane|ticket|tickets|hotel|hotels|cheapest|fastest|correct|cheap|best|me|my|the|a|an|site|website|browser|tomorrow|today)\b/i;
const MONTH_WORD = new RegExp(`^(?:${MONTH_RE})\\.?$`, "i");

function cleanSite(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const clean = value
    .replace(/\s+/g, " ")
    .replace(/^[\s,.;:-]+|[\s,.;:-]+$/g, "")
    .replace(/^(?:the|a|an)\s+/i, "")
    .trim();
  if (!clean || clean.length > 60) return undefined;
  if (BAD_SITE.test(clean) || MONTH_WORD.test(clean) || /^\d/.test(clean)) return undefined;
  return clean;
}

/** Turn a request into the small task the pilot executes. Deterministic, with no model. */
export function parseTask(text: string, opts: { now?: Date } = {}): PilotTask {
  const now = opts.now ?? new Date();
  const original = text.replace(/\s+/g, " ").trim();
  let rest = original;

  const urlMatch = /https?:\/\/[^\s<>"']+/i.exec(rest);
  const url = urlMatch ? urlMatch[0].replace(/[),.;]+$/, "") : undefined;
  if (urlMatch) {
    // Drop the verb before the URL too, so its "to" is not read as a destination (".NET" style parsing).
    const before = rest.slice(0, urlMatch.index);
    const verb = /(?:go to|open|visit|navigate to|using|via|on|at)\s+$/i.exec(before);
    const cut = verb ? urlMatch.index - verb[0].length : urlMatch.index;
    rest = `${rest.slice(0, cut)} ${rest.slice(urlMatch.index + urlMatch[0].length)}`.replace(/\s+/g, " ").trim();
  }

  // A return date is read first so it is not mistaken for the departure date.
  let returnDate: string | undefined;
  const returnMatch = /\b(?:returning|return|coming back|back)\s+(?:on\s+)?([^,.;]+)/i.exec(rest);
  if (returnMatch) {
    const found = findDate(returnMatch[1]!, now);
    if (found) {
      returnDate = found.date;
      const start = returnMatch.index + returnMatch[0].indexOf(returnMatch[1]!);
      rest = `${rest.slice(0, start)} ${rest.slice(start + returnMatch[1]!.length)}`.replace(/\s+/g, " ").trim();
    }
  }
  let date: string | undefined;
  const foundDate = findDate(rest, now);
  if (foundDate) {
    date = foundDate.date;
    rest = `${rest.slice(0, foundDate.index)} ${rest.slice(foundDate.index + foundDate.raw.length)}`
      .replace(/\s+/g, " ")
      .trim();
  }

  const lowerAll = original.toLowerCase();
  const flightWords = /\b(flights?|plane|planes|airfare|airline|airlines|fly|flying|airways|boarding)\b/.test(lowerAll);
  const hotelWords = /\b(hotels?|motels?|stays?|accommodation|lodging|guesthouse|hostels?)\b/.test(lowerAll);
  const ticketWords = /\b(?:plane|flight|airline|air)\s+tickets?\b|\btickets?\b/.test(lowerAll);
  const kind: TaskKind = flightWords || ticketWords ? "flight" : hotelWords ? "hotel" : "generic";

  let action: TaskAction = "unknown";
  if (/\b(?:book|reserve|purchase|buy)\b/i.test(lowerAll)) action = "book";
  else if (/\b(?:search|find|look for|compare|check)\b/i.test(lowerAll)) action = "search";
  else if (/\b(?:go to|open|visit|navigate to)\b/i.test(lowerAll)) action = "open";

  let preference: "cheapest" | "fastest" | undefined;
  const cheapestAt = lowerAll.search(/\b(?:cheapest|lowest (?:price|fare|cost)|least expensive|most affordable)\b/);
  const fastestAt = lowerAll.search(/\b(?:fastest|shortest (?:flight|trip)|quickest)\b/);
  if (cheapestAt >= 0 && (fastestAt < 0 || cheapestAt <= fastestAt)) preference = "cheapest";
  else if (fastestAt >= 0) preference = "fastest";

  let passengers: number | undefined;
  const qty =
    /\b(\d{1,2})\s+(?:plane\s+|flight\s+|airline\s+|round[- ]trip\s+)?(?:tickets?|passengers?|people|persons?|travelers?|travellers?|adults?|seats?|guests?|flights?)\b/i.exec(
      rest,
    ) ??
    /\b(?:for|book|buy|reserve|get)\s+(?:me\s+)?(\d{1,2})\s+(?:people|passengers|travelers|travellers|adults|guests)\b/i.exec(
      rest,
    );
  if (qty) {
    const n = Number(qty[1]);
    if (Number.isInteger(n) && n >= 1) passengers = Math.min(n, 99);
  }

  let airline: string | undefined;
  const airlinePatterns: RegExp[] = [
    /\b(?:airline|carrier)\s*(?:is|:|=)?\s*([a-z][a-z0-9&.'-]*(?:\s+[a-z][a-z0-9&.'-]*){0,2})(?=\s+(?:from|to|on|for|departing|leaving|flights?|tickets?|cheapest|fastest)\b|[,.;]|$)/i,
    /\b(?:with|on|by)\s+([a-z][a-z0-9&.'-]*(?:\s+[a-z][a-z0-9&.'-]*){0,2})\s+(?:airlines?|airways)\b/i,
    // Capitalized names after with/on/by, e.g. "with Delta from SFO"; lowercase words there are too ambiguous.
    /\b(?:with|on|by)\s+([A-Z][A-Za-z0-9&.'-]*(?:\s+[A-Z][A-Za-z0-9&.'-]*){0,2})(?=\s+(?:from|to|on|for|departing|leaving|flights?|tickets?|cheapest|fastest)\b|[,.;]|$)/,
  ];
  for (const pattern of airlinePatterns) {
    const hit = pattern.exec(rest);
    if (!hit?.[1]) continue;
    const candidate = hit[1].trim();
    if (
      BAD_SITE.test(candidate) ||
      MONTH_WORD.test(candidate) ||
      /^(?:december|january|february|march|april|may|june|july|august|september|october|november)$/i.test(candidate)
    )
      continue;
    airline = candidate;
    rest = `${rest.slice(0, hit.index)} ${rest.slice(hit.index + hit[0].length)}`.replace(/\s+/g, " ").trim();
    break;
  }

  // Site: a domain in the text, or a phrase after "go to", "using", "via", "at" / "on".
  let site: string | undefined;
  let siteSpan: { index: number; length: number } | undefined;
  const domainMatch = /\b((?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+)\b/i.exec(rest);
  if (domainMatch && !/^\d{4}-\d/.test(domainMatch[1]!)) {
    const candidate = domainMatch[1]!.replace(/^www\./i, "");
    if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(candidate)) {
      site = candidate;
      // Include the verb before the domain so "go to site.com and book ... to Miami" keeps its destination.
      const before = rest.slice(0, domainMatch.index);
      const verb = /(?:go to|open|visit|navigate to|using|via|on|at)\s+$/i.exec(before);
      const start = verb ? domainMatch.index - verb[0].length : domainMatch.index;
      siteSpan = { index: start, length: domainMatch.index + domainMatch[0].length - start };
    }
  }
  if (!site) {
    const patterns = [
      new RegExp(`\\bgo to\\s+([^,.;]+?)(?=\\s+${SITE_STOP}\\b|[,.;]|$)`, "i"),
      new RegExp(`\\b(?:using|use|via|through)\\s+([^,.;]+?)(?=\\s+${SITE_STOP}\\b|[,.;]|$)`, "i"),
      new RegExp(`\\b(?:on the site|website|site)\\s+([^,.;]+?)(?=\\s+${SITE_STOP}\\b|[,.;]|$)`, "i"),
      // "on/at <site>" only at the end of a phrase: "book a flight on Delta to Miami" names an airline.
      /\b(?:on|at)\s+([a-z0-9][a-z0-9.-]*(?:\s+[a-z0-9][a-z0-9.-]*){0,2})(?=\s*$|\s+(?:and|book|find|search|get|buy|reserve|cheapest|fastest|please)\b|[,.;])/i,
    ];
    for (const pattern of patterns) {
      const hit = pattern.exec(rest);
      const value = hit?.[1] ? cleanSite(hit[1]) : undefined;
      if (hit && value) {
        site = value;
        siteSpan = { index: hit.index, length: hit[0].length };
        break;
      }
    }
  }
  let placeText = rest;
  if (siteSpan) {
    placeText = `${rest.slice(0, siteSpan.index)} ${rest.slice(siteSpan.index + siteSpan.length)}`
      .replace(/\s+/g, " ")
      .trim();
  }

  let from: string | undefined;
  let to: string | undefined;
  const fromRe =
    /\bfrom\s+([^,.;]+?)(?=\s+(?:to|departing|leaving|one[- ]way|round[- ]trip|cheapest|fastest|direct|nonstop|by|with|via|at|returning|please|today|tomorrow)\b|[,.;]|$)/i;
  const fromHit = fromRe.exec(placeText);
  if (fromHit) from = cleanPlace(fromHit[1]);

  const toRe =
    /\b(?:to|destination(?:\s+is|:)?|arriving\s+(?:in|at)|fly(?:ing)?\s+to)\s+([^,.;]+?)(?=\s+(?:from|on|for|departing|leaving|one[- ]way|round[- ]trip|cheapest|fastest|direct|nonstop|by|with|via|at|returning|please|today|tomorrow)\b|[,.;]|$)/i;
  const toHit = toRe.exec(placeText);
  if (toHit) to = cleanPlace(toHit[1]);
  if (!to && kind === "hotel") {
    const inRe =
      /\b(?:in|near|around)\s+([^,.;]+?)(?=\s+(?:from|on|for|checking|check[- ]?in|check[- ]?out|to|cheapest|fastest|please)\b|[,.;]|$)/i;
    const inHit = inRe.exec(placeText);
    if (inHit) to = cleanPlace(inHit[1]);
  }

  return {
    text: original,
    action,
    kind,
    ...(site ? { site } : {}),
    ...(url ? { url } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(date ? { date } : {}),
    ...(returnDate ? { returnDate } : {}),
    ...(passengers !== undefined ? { passengers } : {}),
    ...(preference ? { preference } : {}),
    ...(airline ? { airline } : {}),
  };
}

export function fillTemplate(template: string, args: Record<string, unknown>): string {
  return template.replace(/\{([^{}]+)\}/g, (_, raw: string) => {
    const name = raw.trim();
    return args[name] === undefined ? "" : encodeURIComponent(String(args[name]));
  });
}

export function formatPrice(price: number, currency = "USD"): string {
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: currency || "USD",
      maximumFractionDigits: Math.round(price * 100) % 100 === 0 ? 0 : 2,
    }).format(price);
  } catch {
    return `$${Math.round(price)}`;
  }
}

/* ------------------------------------------------------------- field roles */

/** One owner for card and payment field matching in snapshots and the Playwright driver. */
export const PAYMENT_FIELD_SOURCE =
  "card|cardnumber|cc[-_ ]?num|cvc|cvv|security.?code|expir|name on card|billing|payment";
const PAYMENT_FIELD = new RegExp(PAYMENT_FIELD_SOURCE, "i");

export function isPaymentField(field: PilotField): boolean {
  const auto = (field.autocomplete ?? "").toLowerCase();
  if (auto.startsWith("cc-")) return true;
  return PAYMENT_FIELD.test(`${field.name ?? ""} ${field.label} ${field.placeholder ?? ""}`);
}

export function roleOfField(field: PilotField): FieldRole | undefined {
  const type = (field.type ?? "").toLowerCase();
  if (["hidden", "submit", "button", "reset", "file", "password"].includes(type)) return undefined;
  if (isPaymentField(field)) return undefined;
  const raw = `${field.label ?? ""} ${field.name ?? ""} ${field.placeholder ?? ""} ${field.autocomplete ?? ""}`
    .toLowerCase()
    .replace(/[_*:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (/return date|returning|check ?out|checkout date/.test(raw)) return "returnDate";
  if (
    /passenger|traveler|traveller|adult|guest|ticket|number of (people|persons)|party size|seats?|\bpeople\b/.test(raw)
  )
    return "passengers";
  if (/depart(ure)? ?date|departing|check ?in|arrival date|travel date|flight date|\bdate\b|\bwhen\b/.test(raw))
    return "date";
  if (
    /(^|\b)(from|origin|leaving|departure)(\b|$)|depart(ure)? (city|airport|from)|where from/.test(raw) &&
    !/time/.test(raw)
  )
    return "origin";
  if (
    /(^|\b)(to|destination|going|arrival|arriving)(\b|$)|where (are you|to)|arriving in/.test(raw) &&
    !/time/.test(raw)
  )
    return "destination";
  return undefined;
}

export type ActionRole = "final" | "advance" | "search" | "login" | "other";

export interface ActionRoleOptions {
  /** On a checkout, payment or review page, any order-completing CTA needs explicit confirmation. */
  checkout?: boolean;
}

export function roleOfAction(text: string, opts: ActionRoleOptions = {}): ActionRole {
  const t = (text ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!t) return "other";
  if (
    /\b(?:sign in|log in|login|sign up|register|create (?:an )?account|continue with (?:google|apple|facebook))\b/.test(
      t,
    )
  )
    return "login";
  if (
    /\b(?:place (?:your |the )?order|confirm (?:and|&)? ?(?:pay|purchase|order|booking|reservation|book)|complete (?:booking|purchase|order|payment)|finish (?:booking|order|purchase|payment)|pay now|pay total|pay with|buy now|purchase|book now|reserve now|submit (?:order|payment|booking)|place booking)\b/.test(
      t,
    ) ||
    /\bpay\b(?:\s*[:$€£]\s*[\d.,]+|\s+\d[\d.,]*(?:\s*(?:usd|eur|gbp))?|\s+(?:now|total|today|securely)\b)/i.test(t) ||
    /^(?:pay|pay now|order now|place order|complete order|reserve|submit|confirm)$/.test(t)
  )
    return "final";
  if (opts.checkout && /\b(?:reserve|submit|confirm|complete|finish|book|buy|purchase|pay|order)\b/.test(t))
    return "final";
  if (
    /^(?:search|search flights|search hotels|find|find flights|find hotels|show flights|show results|look ?up|go)$/.test(
      t,
    )
  )
    return "search";
  if (/\b(?:search (?:flights|hotels|now|for)|find (?:flights|hotels)|show (?:flights|hotels|results))\b/.test(t))
    return "search";
  if (
    /\b(?:continue|next|select|choose|book|reserve|check ?out|proceed|review|add to cart|save and continue|view deal|view details|get tickets)\b/.test(
      t,
    )
  )
    return "advance";
  return "other";
}

export function guideHints(snapshot: PilotSnapshot): PilotHints {
  const fields: PilotHints["fields"] = [];
  for (const field of snapshot.fields) {
    if (isPaymentField(field)) continue;
    const purpose = roleOfField(field);
    if (!purpose) continue;
    if (fields.some((f) => f.purpose === purpose && f.selector === field.selector)) continue;
    fields.push({ purpose, selector: field.selector, ...(field.label ? { label: field.label } : {}) });
  }
  const actions: PilotHints["actions"] = [];
  for (const action of snapshot.actions) {
    if (roleOfAction(action.text) !== "search") continue;
    if (actions.some((a) => a.selector === action.selector)) continue;
    actions.push({ purpose: "search", selector: action.selector, ...(action.text ? { text: action.text } : {}) });
    if (actions.length >= 4) break;
  }
  return { fields, actions };
}

/* ---------------------------------------------------------- operation choice */

function paramRole(param: PilotParamInfo): FieldRole | undefined {
  const name = param.name.toLowerCase().replace(/[-_]+/g, "");
  const text = `${param.name} ${param.description ?? ""} ${param.hint ?? ""}`.toLowerCase();
  if (param.type === "file") return undefined;
  if (/^(returndate|return|returning|checkout|checkoutdate|checkoutday|enddate|end)$/.test(name)) return "returnDate";
  if (/return date|check-?out date|check out|returning date/.test(text)) return "returnDate";
  if (
    /^(adults|passengers|passenger|travelers|travellers|guests|people|persons|tickets|seats|quantity|count|party|partySize)$/.test(
      name,
    )
  )
    return "passengers";
  if (/passenger|traveler|traveller|number of (adults|travelers|travellers|tickets|guests|people)|guests/.test(text))
    return "passengers";
  if (/^(date|depart|departuredate|departdate|departing|checkin|checkindate|startdate|start|when)$/.test(name))
    return "date";
  if (
    /departure date|check-?in date|travel date|flight date|departure|check-?in|\bwhen\b/.test(text) &&
    !/time/.test(text)
  )
    return "date";
  if (/^(origin|from|source|departure|departurecity|fromcity|startcity|fromairport|airport|originairport)$/.test(name))
    return "origin";
  if (
    /origin|departure city|departing from|leaving from|from city|from airport|where from/.test(text) &&
    !/date|time/.test(text)
  )
    return "origin";
  if (
    /^(destination|to|dest|destinationcity|tocity|destcity|where|city|location|arrival|arrivalcity|toairport|destinationairport)$/.test(
      name,
    )
  )
    return "destination";
  if (
    /destination|where (?:are you going|to)|going to|arrival city|arriving|to city|to airport/.test(text) &&
    !/date|time/.test(text)
  )
    return "destination";
  return undefined;
}

export interface PickedOperation {
  operation: PilotOperationInfo;
  args: Record<string, unknown>;
  missingParams: PilotParamInfo[];
}

function valueFor(role: FieldRole, task: PilotTask): string | number | undefined {
  if (role === "origin") return task.from;
  if (role === "destination") return task.to ?? (task.kind === "generic" ? task.text : undefined);
  if (role === "date") return task.date;
  if (role === "returnDate") return task.returnDate;
  if (role === "passengers") return task.passengers;
  return undefined;
}

function coerceParam(param: PilotParamInfo, value: string | number): unknown {
  if (param.type === "number") return typeof value === "number" ? value : Number(value);
  if (param.type === "boolean") return String(value).toLowerCase() === "true";
  return String(value);
}

/** Pick the read operation that best covers the task, map its args, and list required unknowns. */
export function chooseOperation(operations: PilotOperationInfo[], task: PilotTask): PickedOperation | undefined {
  const ranked: { picked: PickedOperation; score: number }[] = [];
  for (const operation of operations) {
    if (!operation.readOnly) continue;
    const args: Record<string, unknown> = {};
    const missingParams: PilotParamInfo[] = [];
    const roles = new Set<FieldRole>();
    for (const param of operation.params) {
      if (param.type === "file") {
        if (param.required) missingParams.push(param);
        continue;
      }
      const role = paramRole(param);
      const value = role ? valueFor(role, task) : undefined;
      if (role && value !== undefined && value !== "") {
        args[param.name] = coerceParam(param, value);
        roles.add(role);
      } else if (param.default !== undefined) {
        args[param.name] = param.default;
      } else if (param.required) {
        missingParams.push(param);
      }
    }
    const text = `${operation.name} ${operation.description ?? ""}`.toLowerCase();
    let score = roles.size * 4 - missingParams.length * 3;
    if (task.kind === "flight") {
      if (/flight|airfare|airline|fare/.test(text)) score += 2;
      if (/calendar/.test(text)) score -= 3;
      if (/search|find|list/.test(operation.name.toLowerCase())) score += 1;
    } else if (task.kind === "hotel") {
      if (/hotel|stay|room|accommodation/.test(text)) score += 2;
      if (/search|find|list/.test(operation.name.toLowerCase())) score += 1;
    }
    if (roles.size === 0) score -= 2;
    if (score > 0) ranked.push({ picked: { operation, args, missingParams }, score });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked[0]?.picked;
}

/* ---------------------------------------------------------- option extraction */

const PRICE_KEY = /^(?:price|fare|cost|amount|total|totalprice|lowestprice|pricevalue|baseprice|ticketprice)$/i;
const AIRLINE_KEY = /^(?:airline|airlines|carrier|carriers|operatedby|provider|operator|marketingcarrier)$/i;
const NAME_KEY = /^(?:name|title|hotel|hotelname|property|propertyname|label)$/i;
const URL_KEY = /^(?:url|link|href|deeplink|bookingurl|bookurl|producturl)$/i;
const CURRENCY_KEY = /^(?:currency|currencycode)$/i;
const DURATION_KEY = /^(?:durationminutes|duration|flightduration|minutes|totaltime)$/i;
const DEPART_KEY = /^(?:departuretime|departtime|departure|departs|outboundtime)$/i;
const ARRIVE_KEY = /^(?:arrivaltime|arrivetime|arrival|arrives|inboundtime)$/i;
const FROM_KEY = /^(?:from|origin|departureairport|fromairport|departurecity|fromcity)$/i;
const TO_KEY = /^(?:to|destination|arrivalairport|toairport|destinationcity|tocity)$/i;
const STOPS_KEY = /^(?:stops?|stopcount|connections?|via|layovers?)$/i;
const DESC_KEY = /^(?:description|summary|details|snippet)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function textOf(value: unknown, depth = 0): string | undefined {
  if (value === null || value === undefined || depth > 3) return undefined;
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const parts = value.map((v) => textOf(v, depth + 1)).filter((v): v is string => !!v);
    return parts.length ? parts.join(" / ") : undefined;
  }
  if (isRecord(value)) {
    for (const key of ["name", "text", "value", "label", "title", "code", "amount", "price"]) {
      if (key in value) {
        const found = textOf(value[key], depth + 1);
        if (found) return found;
      }
    }
  }
  return undefined;
}

function numberOf(value: unknown, depth = 0): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const match = /-?\d[\d,]*(?:\.\d+)?/.exec(value);
    if (match) {
      const n = Number(match[0].replace(/,/g, ""));
      if (Number.isFinite(n)) return n;
    }
    return undefined;
  }
  if (depth > 3 || value === null || value === undefined) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const n = numberOf(item, depth + 1);
      if (n !== undefined) return n;
    }
    return undefined;
  }
  if (isRecord(value)) {
    for (const key of ["amount", "value", "price", "total", "fare", "cost"]) {
      if (key in value) {
        const n = numberOf(value[key], depth + 1);
        if (n !== undefined) return n;
      }
    }
    for (const item of Object.values(value)) {
      const n = numberOf(item, depth + 1);
      if (n !== undefined) return n;
    }
  }
  return undefined;
}

function lookup(root: Record<string, unknown>, keyTest: RegExp, depth = 0): unknown {
  if (depth > 2) return undefined;
  for (const [key, value] of Object.entries(root)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (keyTest.test(normalized)) return value;
  }
  for (const value of Object.values(root)) {
    if (!isRecord(value)) continue;
    const found = lookup(value, keyTest, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function currencyFromText(value: unknown, text: string): string {
  const explicit = textOf(value)?.toUpperCase();
  if (explicit && /^[A-Z]{3}$/.test(explicit)) return explicit;
  if (/€/.test(text)) return "EUR";
  if (/£/.test(text)) return "GBP";
  return "USD";
}

function normalizeDuration(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  const text = textOf(value);
  if (!text) return undefined;
  const hm = /(\d+)\s*h(?:\s*(\d+)\s*m)?/i.exec(text);
  if (hm) return Number(hm[1]) * 60 + Number(hm[2] ?? 0);
  const minutes = numberOf(text);
  return minutes !== undefined ? Math.round(minutes) : undefined;
}

function normalizeTime(value: unknown): string | undefined {
  if (Array.isArray(value) && value.length >= 2 && value.every((v) => typeof v === "number")) {
    return `${String(value[0]).padStart(2, "0")}:${String(value[1]).padStart(2, "0")}`;
  }
  return textOf(value);
}

function scoreKeys(root: Record<string, unknown>): number {
  let score = 0;
  for (const [key, value] of Object.entries(root)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (PRICE_KEY.test(normalized)) score += 3;
    if (AIRLINE_KEY.test(normalized)) score += 2;
    if (NAME_KEY.test(normalized)) score += 1;
    if (isRecord(value) && Object.keys(value).length) score += Math.min(2, scoreKeys(value));
  }
  return score;
}

function bestArray(root: unknown, kind: TaskKind): Record<string, unknown>[] {
  const candidates: { items: Record<string, unknown>[]; score: number; depth: number }[] = [];
  let visited = 0;
  const visit = (node: unknown, depth: number) => {
    if (visited++ > 300 || depth > 4 || node === null || node === undefined) return;
    if (Array.isArray(node)) {
      const records = node.filter(isRecord);
      if (records.length) {
        const score = records.reduce((sum, item) => sum + scoreKeys(item), 0);
        candidates.push({ items: records.slice(0, 100), score, depth });
      }
      for (const item of node.slice(0, 5)) if (isRecord(item) || Array.isArray(item)) visit(item, depth + 1);
      return;
    }
    if (isRecord(node)) for (const value of Object.values(node)) visit(value, depth + 1);
  };
  visit(root, 0);
  candidates.sort(
    (a, b) =>
      b.score / Math.max(1, Math.sqrt(b.items.length)) - a.score / Math.max(1, Math.sqrt(a.items.length)) ||
      a.depth - b.depth ||
      b.score - a.score,
  );
  const best = candidates.find((c) => c.score > 0);
  if (best) return best.items;
  if (isRecord(root) && scoreKeys(root) > 0) return [root];
  if (kind === "generic" && candidates[0]) return candidates[0].items;
  return [];
}

/** Read travel-style options from an api-anything operation's answer. */
export function extractTravelOptions(data: unknown, kind: TaskKind): TravelOption[] {
  const items = bestArray(data, kind);
  const options: TravelOption[] = [];
  for (const [index, item] of items.entries()) {
    const priceValue = lookup(item, PRICE_KEY);
    const price = priceValue !== undefined ? numberOf(priceValue) : undefined;
    const airlineRaw = textOf(lookup(item, AIRLINE_KEY));
    const nameRaw = textOf(lookup(item, NAME_KEY));
    const airline = kind === "flight" ? (airlineRaw ?? nameRaw) : undefined;
    const name = nameRaw ?? airlineRaw;
    const descriptionRaw = textOf(lookup(item, DESC_KEY));
    if (kind === "flight" && price === undefined && !airline) continue;
    if (kind === "hotel" && !name && price === undefined) continue;
    if (kind === "generic" && !name && !airline && !descriptionRaw) continue;
    const urlRaw = textOf(lookup(item, URL_KEY));
    const url = urlRaw && (/^https?:\/\//i.test(urlRaw) || urlRaw.startsWith("/")) ? urlRaw : undefined;
    const currency = currencyFromText(lookup(item, CURRENCY_KEY), textOf(priceValue) ?? "");
    const durationMinutes = normalizeDuration(lookup(item, DURATION_KEY));
    const depart = normalizeTime(lookup(item, DEPART_KEY));
    const arrive = normalizeTime(lookup(item, ARRIVE_KEY));
    const from = textOf(lookup(item, FROM_KEY));
    const to = textOf(lookup(item, TO_KEY));
    const stopsRaw = lookup(item, STOPS_KEY);
    const stops = typeof stopsRaw === "number" ? stopsRaw : Array.isArray(stopsRaw) ? stopsRaw.length : undefined;
    const priceText = price !== undefined ? formatPrice(price, currency) : undefined;
    const baseLabel = airline || name || (kind === "flight" ? `Flight ${index + 1}` : `Option ${index + 1}`);
    const label = priceText && !baseLabel.includes(priceText) ? `${baseLabel} — ${priceText}` : baseLabel;
    const details: string[] = [];
    if (depart && arrive) details.push(`${depart}–${arrive}`);
    else if (depart) details.push(`departs ${depart}`);
    if (from && to) details.push(`${from} → ${to}`);
    if (durationMinutes !== undefined) {
      const hours = Math.floor(durationMinutes / 60);
      const mins = durationMinutes % 60;
      details.push(hours && mins ? `${hours}h ${mins}m` : hours ? `${hours}h` : `${mins}m`);
    }
    if (stops !== undefined) details.push(stops === 0 ? "nonstop" : `${stops} stop${stops === 1 ? "" : "s"}`);
    if (descriptionRaw && !details.length) details.push(descriptionRaw);
    const idValue = textOf(item.id) ?? textOf(item.key);
    const option: TravelOption = {
      id: idValue ? idValue.slice(0, 80) : `option-${index + 1}`,
      label: label.slice(0, 140),
      ...(details.length ? { description: details.join(" · ").slice(0, 220) } : {}),
      ...(airline ? { airline: airline.slice(0, 80) } : {}),
      ...(price !== undefined ? { price, currency } : {}),
      ...(durationMinutes !== undefined ? { durationMinutes } : {}),
      ...(url ? { url } : {}),
    };
    options.push(option);
  }
  return options;
}

/** Read option-like repeated rows from the rendered page when no API answer is available. */
export function extractDomOptions(snapshot: PilotSnapshot, kind: TaskKind): TravelOption[] {
  const options: TravelOption[] = [];
  for (const [index, row] of snapshot.results.slice(0, 80).entries()) {
    const text = row.text.replace(/\s+/g, " ").trim();
    if (text.length < 4) continue;
    const priceMatch =
      /(?:US\$|\$|€|£)\s?(\d[\d,]*(?:\.\d{1,2})?)/.exec(text) ??
      /\b(\d[\d,]*(?:\.\d{1,2})?)\s?(?:USD|EUR|GBP)\b/i.exec(text);
    const price = priceMatch ? Number(priceMatch[1]!.replace(/,/g, "")) : undefined;
    const currency = /€/.test(text) ? "EUR" : /£/.test(text) ? "GBP" : "USD";
    let airline: string | undefined;
    if (kind === "flight") {
      const before = priceMatch ? text.slice(0, priceMatch.index) : text;
      airline =
        before
          .split(/\s[·|—–-]\s|\b(?:nonstop|\d+\s*stop|\d{1,2}:\d{2})\b/i)[0]
          ?.replace(/^(?:from|to|book|select)\s+/i, "")
          .trim()
          .slice(0, 60) || undefined;
      if (!priceMatch && !airline) continue;
    }
    const baseLabel = kind === "flight" ? airline || `Flight ${index + 1}` : text.slice(0, 80);
    const priceText = price !== undefined ? formatPrice(price, currency) : undefined;
    const label = priceText ? `${baseLabel} — ${priceText}` : baseLabel;
    const href = row.href && /^https?:\/\//i.test(row.href) ? row.href : undefined;
    options.push({
      id: `page-${index + 1}`,
      label: label.slice(0, 140),
      description: text.slice(0, 220),
      ...(airline ? { airline } : {}),
      ...(price !== undefined ? { price, currency } : {}),
      ...(href ? { url: href } : {}),
      selector: row.selector,
    });
  }
  return options;
}
