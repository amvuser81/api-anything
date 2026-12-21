/**
 * Local server for the Chrome browser-operator extension (`api-anything browser --extension`).
 * It plans steps from page snapshots, runs the local OCR double-check, and pairs with the extension
 * through a fixed extension origin. It binds to 127.0.0.1 only and requires the per-run bearer token
 * on every /api/agent request.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import {
  type AgentDecision,
  type AgentElement,
  type AgentHistoryEntry,
  type AgentItem,
  type AgentPage,
  type AgentRect,
  type AgentTask,
  type AgentVerification,
  type AgentViewport,
  DEFAULT_SEARCH_URL,
  isDetailPath,
  normalizeUrl,
  onSitePage,
  parseAgentTask,
  planAgentStep,
  type ResolvedSite,
  type SitePick,
  taskMatchesPage,
  taskWantsPick,
} from "./agent.js";
import { defaultOcrEngine, type OcrEngine, ocrStatus, verifyClickWithOcr } from "./agent-ocr.js";
import { type PickDetail, pickFromResult } from "./agent-pick.js";
import { bearerAuth, HttpError, loopbackGuard, requestHost, requestOrigin } from "./http-guard.js";
import type { PilotCallResult, PilotCatalog, PilotOperationInfo } from "./pilot.js";
import { createPilotCatalog } from "./pilot-catalog.js";
import { fillTemplate } from "./pilot-parse.js";
import { VERSION } from "./version.js";

export const AGENT_PORT = 8790;
export const EXTENSION_ID = "nbhbcnjgkopbjbdcengeljinjeggoecp";
export const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;

const HOST = "127.0.0.1";
const PLAN_BODY_MAX = 1024 * 1024;
const VERIFY_BODY_MAX = 10 * 1024 * 1024;
// A site call can climb to api-anything's browser tier; past this the step falls back to the site page.
const PICK_TIMEOUT_MS = 20_000;
// A failed or empty pick is tried again after this long, so one timeout does not disable the pick.
const PICK_FAIL_TTL_MS = 60_000;

export interface AgentEngineOptions {
  catalog?: PilotCatalog;
  ocr?: OcrEngine;
  searchUrl?: string;
  now?: () => Date;
}

export class AgentEngine {
  private catalog: PilotCatalog;
  private ocr: OcrEngine;
  private searchUrl: string;
  private now: () => Date;
  private siteCache = new Map<string, Promise<ResolvedSite | undefined>>();
  private pickCache = new Map<string, { promise: Promise<SitePick | undefined>; expiresAt: number }>();
  private siteNames?: string[];

  constructor(opts: AgentEngineOptions = {}) {
    this.catalog = opts.catalog ?? createPilotCatalog();
    this.ocr = opts.ocr ?? defaultOcrEngine();
    this.searchUrl = opts.searchUrl ?? DEFAULT_SEARCH_URL;
    this.now = opts.now ?? (() => new Date());
  }

  ocrStatus() {
    return ocrStatus(this.ocr);
  }

  async plan(
    text: string,
    page: AgentPage,
    history: AgentHistoryEntry[],
  ): Promise<{ decision: AgentDecision; task: AgentTask }> {
    if (!this.siteNames) {
      try {
        this.siteNames = this.catalog.names?.() ?? [];
      } catch {
        this.siteNames = [];
      }
    }
    // A task may start with a site's own name ("amazon cheapest diesel heater"); only known sites count.
    const task = parseAgentTask(text, {
      now: this.now(),
      ...(this.siteNames.length ? { siteNames: this.siteNames } : {}),
    });
    if (task.site || task.siteUrl) {
      const resolved = await this.resolveSite(task);
      if (resolved) {
        task.siteUrl = task.siteUrl ?? resolved.baseUrl;
        task.siteName = task.siteName ?? resolved.title ?? resolved.name;
        const pick = await this.findPick(task, resolved, page, history);
        return {
          decision: planAgentStep({
            task,
            page,
            history,
            resolved: pick ? { ...resolved, pick } : resolved,
            searchUrl: this.searchUrl,
          }),
          task,
        };
      }
    }
    return { decision: planAgentStep({ task, page, history, searchUrl: this.searchUrl }), task };
  }

  /**
   * The item the site's read-only search operation picks for this task, from one api-anything call
   * per site and query. Undefined when the site has no such operation, the call fails or times out,
   * or the task keeps to the site's results page (distance limits, an already open item page).
   */
  private findPick(
    task: AgentTask,
    resolved: ResolvedSite,
    page: AgentPage,
    history: AgentHistoryEntry[],
  ): Promise<SitePick | undefined> {
    if (!resolved.opName || !task.query || task.action === "open" || !taskWantsPick(task))
      return Promise.resolve(undefined);
    // Distance limits are read from the site's own results cards, which the answer does not carry.
    if (task.withinMiles !== undefined) return Promise.resolve(undefined);
    // The pick depends on the budget and size too, so each set of limits gets its own answer.
    const limits = `${task.size ?? ""}|${task.maxPrice ?? ""}`;
    const key = `${resolved.name}|${resolved.opName}|${task.query.toLowerCase()}|${limits}`;
    const cached = this.pickCache.get(key);
    // A page the pick already opened keeps the remembered pick (title and price) without a new call.
    const pickedPage = history.some(
      (h) =>
        h.type === "action" &&
        h.action === "navigate" &&
        h.ok === true &&
        (h.key ?? "").startsWith("site-pick:") &&
        Boolean(h.urlAfter) &&
        normalizeUrl(h.urlAfter!) === normalizeUrl(page.url),
    );
    if (cached && cached.expiresAt > this.now().getTime() && pickedPage) return cached.promise;
    // An open item page that already answers the task needs no pick; an unrelated item or video
    // page does (a new task started on it goes to its own item or results).
    if (onSitePage(page.url, resolved) && isDetailPath(page.url) && taskMatchesPage(page, task)) {
      return Promise.resolve(undefined);
    }
    if (cached && cached.expiresAt > this.now().getTime()) return cached.promise;
    const entry: { promise: Promise<SitePick | undefined>; expiresAt: number } = {
      promise: Promise.resolve(undefined),
      expiresAt: Number.POSITIVE_INFINITY,
    };
    entry.promise = this.callPick(task, resolved)
      .catch(() => undefined)
      .then((pick) => {
        // A failed or empty pick is retried after a short pause; a good pick stays cached.
        if (!pick) entry.expiresAt = this.now().getTime() + PICK_FAIL_TTL_MS;
        return pick;
      });
    this.pickCache.set(key, entry);
    return entry.promise;
  }

  private async callPick(task: AgentTask, resolved: ResolvedSite): Promise<SitePick | undefined> {
    let ops: PilotOperationInfo[];
    try {
      ops = this.catalog.operations(resolved.name);
    } catch {
      return undefined;
    }
    const op = ops.find((o) => o.name === resolved.opName);
    if (!op?.readOnly) return undefined;
    const search = pickSearchOperation([op], task.query);
    if (!search) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.catalog.call(resolved.name, op.name, search.args),
        new Promise<PilotCallResult>((resolve) => {
          timer = setTimeout(() => resolve({ ok: false, reason: "the api-anything call timed out" }), PICK_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      if (!result?.ok) return undefined;
      return pickFromResult(result.data, task, {
        baseUrl: resolved.baseUrl,
        hosts: resolved.hosts,
        opName: op.name,
        details: detailTemplates(ops),
      });
    } catch {
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async verify(input: {
    png: Buffer;
    viewport?: AgentViewport;
    candidate: { elementId?: string; name: string; rect: AgentRect };
  }): Promise<AgentVerification> {
    return verifyClickWithOcr({ ...input, ocr: this.ocr });
  }

  private resolveSite(task: AgentTask): Promise<ResolvedSite | undefined> {
    const key = (task.site ?? task.siteUrl ?? "").toLowerCase();
    let cached = this.siteCache.get(key);
    if (!cached) {
      cached = this.lookupSite(task).catch(() => undefined);
      this.siteCache.set(key, cached);
    }
    // The site lookup is cached, but the search URL and operation belong to this task's query.
    return cached.then((base) => {
      if (!base) return undefined;
      if (!task.query || task.action === "open") return base;
      try {
        const picked = pickSearchOperation(this.catalog.operations(base.name), task.query);
        return picked ? { ...base, searchUrl: picked.url, opName: picked.name } : base;
      } catch {
        // no spec operations: generic page search still works
        return base;
      }
    });
  }

  private async lookupSite(task: AgentTask): Promise<ResolvedSite | undefined> {
    const wantedRaw = task.site ?? (task.siteUrl ? new URL(task.siteUrl).hostname : "");
    const wanted = wantedRaw.replace(/^www\./i, "").toLowerCase();
    if (!wanted) return undefined;
    const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");
    let candidates: { site: string; title?: string; baseUrl?: string; hosts?: string[] }[] = [];
    try {
      const found = await Promise.race([
        Promise.resolve(this.catalog.lookup(task.site ?? task.siteUrl ?? wanted)),
        new Promise<[]>((resolve) => setTimeout(() => resolve([]), 3000)),
      ]);
      candidates = found;
    } catch {
      candidates = [];
    }
    let chosen =
      candidates.find((c) => norm(c.site) === norm(wanted)) ??
      candidates.find((c) => norm(c.title ?? "") === norm(wanted)) ??
      candidates.find((c) =>
        (c.hosts ?? []).some((h) => norm(h) === norm(wanted) || norm(h.split(".")[0] ?? "") === norm(wanted)),
      );
    if (!chosen && candidates.length === 1) chosen = candidates[0];

    let baseUrl: string | undefined;
    const siteName = chosen?.site ?? wanted;
    let title = chosen?.title;
    if (task.siteUrl) {
      try {
        baseUrl = new URL(task.siteUrl).origin;
      } catch {
        baseUrl = undefined;
      }
    }
    if (!baseUrl && chosen?.baseUrl) baseUrl = chosen.baseUrl;
    if (!baseUrl) {
      // A single site name such as "facebook" maps to its .com host; a real domain maps to itself.
      if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(wanted)) baseUrl = `https://${wanted}`;
      else if (/^[a-z0-9-]{2,30}$/.test(wanted)) baseUrl = `https://www.${wanted}.com`;
      else return undefined;
    }
    let domain = "";
    try {
      domain = new URL(baseUrl).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      return undefined;
    }
    const hosts = new Set<string>([domain, ...(chosen?.hosts ?? []).map((h) => h.toLowerCase().replace(/^www\./, ""))]);
    for (const h of [...hosts]) if (h.includes(".")) hosts.add(h.replace(/^www\./, ""));
    if (!title) title = wantedRaw.charAt(0).toUpperCase() + wantedRaw.slice(1);
    return {
      name: siteName,
      title,
      baseUrl,
      hosts: [...hosts].filter(Boolean),
      domain,
    };
  }
}

// Operations that list many items; their one-param URL is not an item page to fill from an id.
const COLLECTION_OP_RE =
  /\b(?:search|suggest|suggestions?|autocomplete|list|playlist|playlists|channel|channels|profile|user|users|reviews?|similar|related|browse|category|categories|feed|comments?|episodes?|seasons?|seller|store|shop|artist|album|track|top|trending|popular)\b/i;

/** Read operations whose trigger is one item page URL with a single required id param. */
function detailTemplates(operations: PilotOperationInfo[]): PickDetail[] {
  const out: PickDetail[] = [];
  for (const op of operations) {
    if (!op.readOnly || !op.triggerUrl) continue;
    // Decided by the operation's name (getPlaylist, listChannelVideos), not description words.
    const name = op.name.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
    if (COLLECTION_OP_RE.test(name)) continue;
    const placeholders = [...new Set([...op.triggerUrl.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!))];
    if (placeholders.length !== 1) continue;
    const param = placeholders[0]!;
    const declared = op.params.find((p) => p.name === param);
    if (!declared?.required) continue;
    out.push({ template: op.triggerUrl, param });
  }
  return out;
}

function pickSearchOperation(
  operations: PilotOperationInfo[],
  query: string,
): { name: string; url: string; args: Record<string, unknown> } | undefined {
  for (const op of operations) {
    if (!op.readOnly || !op.triggerUrl) continue;
    const name = op.name.toLowerCase();
    const desc = `${op.name} ${op.description ?? ""}`.toLowerCase();
    if (
      /\b(?:ads?|ad library|calendar|historical|deals?|route|airport|hotels?|flights?)\b/.test(desc) &&
      !/^search(?:products|items|results)?$/.test(name)
    ) {
      continue;
    }
    const qParam = op.params.find(
      (p) =>
        /^(?:q|query|k|keyword|keywords|term|search|searchterm|searchquery|search_query)$/i.test(p.name) ||
        /search keywords|search query|search term|keywords?$/i.test(`${p.description ?? ""} ${p.hint ?? ""}`.trim()),
    );
    if (!qParam) continue;
    if (!op.triggerUrl.includes(`{${qParam.name}}`)) continue;
    const otherRequired = op.params.filter((p) => p.required && p.name !== qParam.name && p.default === undefined);
    if (otherRequired.length > 0) continue;
    const args: Record<string, unknown> = {};
    for (const p of op.params) if (p.default !== undefined) args[p.name] = p.default;
    args[qParam.name] = query;
    const filled = fillTemplate(op.triggerUrl, args);
    if (/\{[^{}]+\}/.test(filled)) continue;
    try {
      const url = new URL(filled, op.triggerUrl).href;
      return { name: op.name, url, args };
    } catch {
      // try the next operation
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------ input guards */

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function str(v: unknown, max = 500): string {
  return typeof v === "string" ? v.slice(0, max) : "";
}

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function rectOf(v: unknown): AgentRect | undefined {
  if (!isObject(v)) return undefined;
  const rect = { x: num(v.x), y: num(v.y), width: Math.max(0, num(v.width)), height: Math.max(0, num(v.height)) };
  if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return undefined;
  if (rect.width > 20_000 || rect.height > 20_000) return undefined;
  return rect;
}

function sanitizeElement(raw: unknown): AgentElement | undefined {
  if (!isObject(raw)) return undefined;
  const id = str(raw.id, 80);
  const rect = rectOf(raw.rect);
  if (!id || !rect) return undefined;
  const options = Array.isArray(raw.options) ? raw.options.slice(0, 100).map((o) => str(o, 120)) : undefined;
  return {
    id,
    role: str(raw.role, 30) || "other",
    tag: str(raw.tag, 30).toLowerCase() || "div",
    name: str(raw.name, 240),
    ...(raw.type !== undefined ? { type: str(raw.type, 30).toLowerCase() } : {}),
    ...(typeof raw.href === "string" && raw.href ? { href: str(raw.href, 2000) } : {}),
    ...(typeof raw.filled === "boolean" ? { filled: raw.filled } : {}),
    ...(typeof raw.disabled === "boolean" ? { disabled: raw.disabled } : {}),
    ...(typeof raw.checked === "boolean" ? { checked: raw.checked } : {}),
    ...(raw.autocomplete !== undefined ? { autocomplete: str(raw.autocomplete, 60) } : {}),
    ...(raw.placeholder !== undefined ? { placeholder: str(raw.placeholder, 200) } : {}),
    ...(options?.length ? { options: options.filter(Boolean) } : {}),
    rect,
    ...(typeof raw.inViewport === "boolean" ? { inViewport: raw.inViewport } : {}),
    ...(raw.context !== undefined ? { context: str(raw.context, 400) } : {}),
    ...(typeof raw.sensitive === "boolean" ? { sensitive: raw.sensitive } : {}),
  };
}

function sanitizeItem(raw: unknown): AgentItem | undefined {
  if (!isObject(raw)) return undefined;
  const title = str(raw.title, 240).replace(/\s+/g, " ").trim();
  const text = str(raw.text, 800).replace(/\s+/g, " ").trim();
  if (!title && !text) return undefined;
  return {
    ...(raw.elementId !== undefined ? { elementId: str(raw.elementId, 80) } : {}),
    title: title || text.slice(0, 140),
    text: text || title,
    ...(typeof raw.href === "string" && raw.href ? { href: str(raw.href, 2000) } : {}),
    ...(typeof raw.price === "number" && Number.isFinite(raw.price) && raw.price >= 0 ? { price: raw.price } : {}),
    ...(raw.currency !== undefined ? { currency: str(raw.currency, 8) } : {}),
    ...(typeof raw.distanceMiles === "number" && Number.isFinite(raw.distanceMiles) && raw.distanceMiles >= 0
      ? { distanceMiles: raw.distanceMiles }
      : {}),
    ...(raw.sponsored === true ? { sponsored: true } : {}),
  };
}

function sanitizePage(raw: unknown): AgentPage {
  if (!isObject(raw)) throw new HttpError(400, "page must be an object");
  const url = str(raw.url, 4000);
  if (!/^https?:\/\//i.test(url)) throw new HttpError(400, "page.url must be an http(s) URL");
  const viewportRaw = isObject(raw.viewport) ? raw.viewport : {};
  const width = Math.max(1, Math.min(20_000, num(viewportRaw.width, 1280)));
  const height = Math.max(1, Math.min(20_000, num(viewportRaw.height, 720)));
  const elements = Array.isArray(raw.elements)
    ? raw.elements
        .slice(0, 400)
        .map(sanitizeElement)
        .filter((e): e is AgentElement => !!e)
    : [];
  const items = Array.isArray(raw.items)
    ? raw.items
        .slice(0, 100)
        .map(sanitizeItem)
        .filter((i): i is AgentItem => !!i)
    : [];
  return {
    url,
    title: str(raw.title, 400),
    text: str(raw.text, 30_000),
    viewport: { width, height, dpr: Math.max(0.1, Math.min(10, num(viewportRaw.dpr, 1))) },
    elements,
    items,
  };
}

function sanitizeHistory(raw: unknown): AgentHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: AgentHistoryEntry[] = [];
  for (const entry of raw.slice(-120)) {
    if (!isObject(entry)) continue;
    const type = entry.type;
    if (type !== "action" && type !== "answer" && type !== "verification" && type !== "note") continue;
    out.push({
      type,
      ...(entry.action !== undefined ? { action: str(entry.action, 30) } : {}),
      ...(entry.key !== undefined ? { key: str(entry.key, 600) } : {}),
      ...(entry.elementId !== undefined ? { elementId: str(entry.elementId, 80) } : {}),
      ...(entry.expectedName !== undefined ? { expectedName: str(entry.expectedName, 300) } : {}),
      ...(entry.detail !== undefined ? { detail: str(entry.detail, 2000) } : {}),
      ...(entry.text !== undefined ? { text: str(entry.text, 500) } : {}),
      ...(entry.url !== undefined ? { url: str(entry.url, 2000) } : {}),
      ...(entry.urlAfter !== undefined ? { urlAfter: str(entry.urlAfter, 2000) } : {}),
      ...(typeof entry.ok === "boolean" ? { ok: entry.ok } : {}),
      ...(entry.questionId !== undefined ? { questionId: str(entry.questionId, 400) } : {}),
      ...(entry.optionId !== undefined ? { optionId: str(entry.optionId, 200) } : {}),
      ...(entry.label !== undefined ? { label: str(entry.label, 300) } : {}),
      ...(entry.verdict !== undefined ? { verdict: str(entry.verdict, 30) } : {}),
    });
  }
  return out;
}

function decodePngDataUrl(value: unknown): Buffer {
  if (typeof value !== "string") throw new HttpError(400, "screenshot must be a PNG data URL");
  if (value.length > VERIFY_BODY_MAX) throw new HttpError(413, "screenshot is too large");
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/.exec(value);
  if (!match) throw new HttpError(400, "screenshot must be a PNG data URL");
  const png = Buffer.from(match[1]!, "base64");
  if (png.length < 8 || png[0] !== 0x89 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47)
    throw new HttpError(400, "screenshot is not a PNG");
  return png;
}

/* ------------------------------------------------------------------ HTTP */

export interface AgentServeOptions {
  port?: number;
  token?: string;
  engine?: AgentEngine;
  searchUrl?: string;
  ocr?: OcrEngine;
  catalog?: PilotCatalog;
  extensionOrigins?: string[];
  log?: (line: string) => void;
}

export interface AgentServed {
  server: Server;
  host: string;
  port: number;
  url: string;
  helpUrl: string;
  token: string;
  extensionPath: string;
  close(): Promise<void>;
}

async function readBodyText(req: IncomingMessage, max: number): Promise<string> {
  if (Number(req.headers["content-length"] ?? 0) > max) throw new HttpError(413, "the body is too large");
  const chunks: Buffer[] = [];
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= max) chunks.push(chunk);
      else {
        chunks.length = 0;
        reject(new HttpError(413, "the body is too large"));
      }
    });
    req.once("end", () => resolve());
    req.once("error", reject);
  });
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: IncomingMessage, max: number): Promise<unknown> {
  const text = await readBodyText(req, max);
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "the body is not valid JSON");
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  if (res.headersSent) return void res.end();
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(json),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extra,
  });
  res.end(json);
}

const fail = (res: ServerResponse, status: number, error: string, extra: Record<string, string> = {}) =>
  sendJson(res, status, { ok: false, error }, extra);

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );
}

function helpHtml(extensionPath: string, detail: string, ocrDetail: string): string {
  const path = escapeHtml(extensionPath);
  const ocr = escapeHtml(ocrDetail);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>api-anything Browser Operator</title>
<style>
  :root { color-scheme: light; --ink:#172033; --muted:#5c6880; --line:#d8deea; --bg:#f2f5f9; --accent:#1f5fd1; --ok:#146c43; }
  * { box-sizing:border-box; } body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.55 "Segoe UI",system-ui,sans-serif; }
  main { max-width:760px; margin:0 auto; padding:28px 18px 40px; }
  h1 { margin:0 0 4px; font-size:1.7rem; letter-spacing:-0.01em; } .muted { color:var(--muted); }
  .card { background:#fff; border:1px solid var(--line); border-radius:14px; padding:18px; margin:14px 0; box-shadow:0 1px 2px rgba(15,23,42,.04); }
  .pill { display:inline-block; border-radius:999px; padding:4px 10px; font-size:.8rem; font-weight:700; background:#e3f6eb; color:var(--ok); }
  ol { padding-left:22px; margin:8px 0 0; } li { margin:7px 0; }
  code { background:#eef2f9; border:1px solid #dbe3f0; padding:2px 6px; border-radius:6px; font-size:.92em; overflow-wrap:anywhere; }
  button { font:inherit; cursor:pointer; border:1px solid var(--accent); border-radius:9px; background:var(--accent); color:#fff; font-weight:700; padding:8px 14px; }
  button.ghost { background:#fff; color:var(--accent); }
  .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin-top:10px; }
  .examples span { display:inline-block; background:#eef2f9; border:1px solid #dbe3f0; border-radius:999px; padding:4px 10px; margin:3px 4px 3px 0; font-size:.9rem; }
</style></head>
<body><main>
  <span class="pill">Server running</span>
  <h1 style="margin-top:10px">api-anything Browser Operator</h1>
  <p class="muted">${escapeHtml(detail)}</p>
  <section class="card">
    <h2 style="margin-top:0">Open the side panel in Chrome</h2>
    <ol>
      <li>Open <code>chrome://extensions</code> in Chrome and turn on <b>Developer mode</b>.</li>
      <li>Choose <b>Load unpacked</b> and select this folder: <code>${path}</code>.</li>
      <li>Pin <b>api-anything Browser Operator</b>, open any normal website tab, and click the extension icon to open its side panel.</li>
      <li>The side panel connects to this server automatically. Click <b>Speak</b> or type a request, then watch the page.</li>
    </ol>
    <div class="row">
      <button id="copy-path" class="ghost" type="button">Copy extension folder path</button>
      <span id="copy-note" class="muted"></span>
    </div>
    <p class="muted" style="font-size:.9rem;margin-bottom:0">If Chrome already has the extension loaded, just click its icon. Reload the extension from <code>chrome://extensions</code> after an update.</p>
  </section>
  <section class="card">
    <h2 style="margin-top:0">What it does</h2>
    <p>Speak or type a task. The extension reads the active tab, api-anything plans each step, and the page shows a highlight plus a small status bar. Voice, the task box, and the Emergency Stop button all live in the Chrome side panel.</p>
    <p><b>OCR check:</b> ${ocr}</p>
    <p class="examples"><b>Try:</b><br>
      <span>Find size 14 socks and add them to my Amazon cart</span>
      <span>Go to Facebook and find the cheapest 3060 PC within 100 miles</span>
      <span>Find me a fun vacation</span>
    </p>
  </section>
  <section class="card">
    <h2 style="margin-top:0">Safety</h2>
    <p>It never types passwords or card numbers. It pauses for you to sign in, pauses at payment, asks before adding to a cart, and asks for explicit confirmation before any final purchase button. A final button is clicked at most once. Every click is checked against the accessibility tree, full-page OCR, and a second OCR of the cropped target; a mismatch blocks the click.</p>
  </section>
</main>
<script>
(function(){
  var btn = document.getElementById('copy-path');
  var note = document.getElementById('copy-note');
  btn.addEventListener('click', function(){
    var path = ${JSON.stringify(extensionPath)};
    (navigator.clipboard ? navigator.clipboard.writeText(path) : Promise.reject(new Error('clipboard'))).then(function(){ note.textContent = 'Copied.'; }, function(){ note.textContent = path; });
  });
})();
</script></body></html>`;
}

/** Start the local browser-operator server. The caller decides whether to open helpUrl. */
export async function serveAgent(o: AgentServeOptions = {}): Promise<AgentServed> {
  const portWanted = o.port ?? AGENT_PORT;
  if (!Number.isInteger(portWanted) || portWanted < 0 || portWanted > 65535)
    throw new Error(`port must be an integer from 0 to 65535, got ${String(o.port)}`);
  const token = o.token?.trim() || randomBytes(24).toString("hex");
  const log = o.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const ocr = o.ocr ?? defaultOcrEngine();
  const engine =
    o.engine ??
    new AgentEngine({
      ...(o.catalog ? { catalog: o.catalog } : {}),
      ocr,
      ...(o.searchUrl ? { searchUrl: o.searchUrl } : {}),
    });
  const extensionOrigins = new Set((o.extensionOrigins ?? [EXTENSION_ORIGIN]).map((origin) => origin.toLowerCase()));
  const extensionPath = fileURLToPath(new URL("../extension", import.meta.url));
  let allowedHosts = new Set<string>();
  let allowedOrigins = new Set<string>();

  const headers = (req: IncomingMessage): void => {
    const host = requestHost(req);
    if (!allowedHosts.has(host)) throw new HttpError(403, `Host ${host || "(none)"} is not this control server.`);
    const origin = requestOrigin(req);
    if (origin !== undefined && !allowedOrigins.has(origin.toLowerCase()))
      throw new HttpError(403, `Origin ${origin} is not allowed to control this server.`);
  };

  const cors = (req: IncomingMessage): Record<string, string> => {
    const origin = requestOrigin(req);
    if (!origin || !extensionOrigins.has(origin.toLowerCase())) return {};
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-max-age": "600",
      vary: "Origin",
    };
  };

  async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    const path = url.pathname;
    const extra = cors(req);

    if (method === "OPTIONS" && path.startsWith("/api/")) {
      const origin = (requestOrigin(req) ?? "").toLowerCase();
      if (!extensionOrigins.has(origin)) throw new HttpError(403, "This origin may not call the operator API.");
      res.writeHead(204, { ...extra, "content-length": "0" });
      res.end();
      return;
    }

    if ((path === "/" || path === "/extension") && method === "GET") {
      const port = (server.address() as AddressInfo).port;
      const html = Buffer.from(
        helpHtml(
          extensionPath,
          `Listening on http://${HOST}:${port}. The extension pairs with this server automatically.`,
          ocrStatus(ocr).detail,
        ),
        "utf8",
      );
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": html.byteLength,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      res.end(html);
      return;
    }
    if (path === "/favicon.ico" && method === "GET") {
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    }

    if (path === "/api/pair") {
      if (method !== "POST") throw new HttpError(405, "/api/pair takes POST");
      const origin = (requestOrigin(req) ?? "").toLowerCase();
      if (!extensionOrigins.has(origin))
        throw new HttpError(403, "Pairing is only allowed from the api-anything Chrome extension.");
      await readJson(req, 16 * 1024).catch(() => undefined);
      sendJson(
        res,
        200,
        {
          ok: true,
          token,
          address: `http://${HOST}:${(server.address() as AddressInfo).port}`,
          version: VERSION,
          ocr: engine.ocrStatus(),
        },
        extra,
      );
      return;
    }

    if (!path.startsWith("/api/")) throw new HttpError(404, "not found");
    const auth = bearerAuth(req, token);
    if (auth !== "ok") {
      res.setHeader("www-authenticate", "Bearer");
      throw new HttpError(401, auth === "wrong" ? "wrong control token" : "missing control token");
    }

    if (path === "/api/agent/health") {
      if (method !== "GET") throw new HttpError(405, "/api/agent/health takes GET");
      sendJson(res, 200, { ok: true, version: VERSION, ocr: engine.ocrStatus(), extensionPath, paired: true }, extra);
      return;
    }

    if (path === "/api/agent/plan") {
      if (method !== "POST") throw new HttpError(405, "/api/agent/plan takes POST");
      const body = await readJson(req, PLAN_BODY_MAX);
      if (!isObject(body) || typeof body.task !== "string" || !body.task.trim())
        throw new HttpError(400, "send a JSON object with task, page and history");
      if (body.task.length > 4000) throw new HttpError(400, "task is too long (4000 characters max)");
      const page = sanitizePage(body.page);
      const history = sanitizeHistory(body.history);
      const { decision, task } = await engine.plan(body.task, page, history);
      // A probe only checks whether a pause (such as a security check) still applies; it is not a step.
      if (body.probe === true) {
        sendJson(res, 200, { ok: true, decision, task }, extra);
        return;
      }
      let where = page.url;
      try {
        const u = new URL(page.url);
        where = `${u.host}${u.pathname === "/" ? "" : u.pathname}`;
      } catch {
        // keep the raw url
      }
      log(
        `agent: ${decision.type}${decision.type === "action" ? ` ${decision.action.kind}` : ""} · ${task.action} “${task.query || task.text.slice(0, 80)}” · ${where}`,
      );
      sendJson(res, 200, { ok: true, decision, task }, extra);
      return;
    }

    if (path === "/api/agent/verify") {
      if (method !== "POST") throw new HttpError(405, "/api/agent/verify takes POST");
      const body = await readJson(req, VERIFY_BODY_MAX);
      if (!isObject(body)) throw new HttpError(400, "send a JSON object with screenshot and candidate");
      const png = decodePngDataUrl(body.screenshot);
      const candidateRaw = isObject(body.candidate) ? body.candidate : {};
      const rect = rectOf(candidateRaw.rect);
      if (!rect) throw new HttpError(400, "candidate.rect is required");
      const viewportRaw = isObject(body.viewport) ? body.viewport : undefined;
      const viewport = viewportRaw
        ? {
            width: Math.max(1, Math.min(20_000, num(viewportRaw.width, 1280))),
            height: Math.max(1, Math.min(20_000, num(viewportRaw.height, 720))),
            dpr: Math.max(0.1, Math.min(10, num(viewportRaw.dpr, 1))),
          }
        : undefined;
      const verification = await engine.verify({
        png,
        ...(viewport ? { viewport } : {}),
        candidate: {
          ...(candidateRaw.elementId !== undefined ? { elementId: str(candidateRaw.elementId, 80) } : {}),
          name: str(candidateRaw.name, 300),
          rect,
        },
      });
      log(
        `agent: verify ${verification.verdict} · “${verification.accessibleName.slice(0, 60)}” · ${verification.engine}`,
      );
      sendJson(res, 200, { ok: true, verification }, extra);
      return;
    }

    if (path === "/api/agent/stop") {
      if (method !== "POST") throw new HttpError(405, "/api/agent/stop takes POST");
      await readJson(req, 16 * 1024).catch(() => undefined);
      sendJson(res, 200, { ok: true, stopped: true }, extra);
      return;
    }

    throw new HttpError(404, "not found");
  }

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        throw new HttpError(400, "the request target is not a valid path");
      }
      headers(req);
      await route(req, res, url);
    } catch (error) {
      try {
        const extra = cors(req);
        if (error instanceof HttpError) return fail(res, error.status, error.message, extra);
        log(`agent: ${req.method} ${(req.url ?? "/").split("?")[0]}: ${(error as Error)?.stack ?? error}`);
        fail(res, 500, `internal error: ${String((error as Error)?.message ?? error).split("\n")[0]}`, extra);
      } catch {
        res.destroy();
      }
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      log(`agent: ${req.method} ${req.url}: ${(error as Error)?.stack ?? error}`);
      res.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(portWanted, HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const guard = loopbackGuard(HOST, port);
  allowedHosts = new Set(guard.hosts);
  allowedOrigins = new Set([...guard.origins, ...extensionOrigins]);
  const base = `http://${HOST}:${port}`;

  let closed: Promise<void> | undefined;
  const close = () =>
    (closed ??= (async () => {
      const done = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await done;
    })());

  return {
    server,
    host: HOST,
    port,
    url: base,
    helpUrl: `${base}/extension`,
    token,
    extensionPath,
    close,
  };
}
