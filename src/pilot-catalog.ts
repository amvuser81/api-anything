/**
 * Real api-anything catalog adapter for the browser pilot. It reads installed specs, can pull a shared
 * spec once, calls read-only operations, and keeps a small per-site page guide (selectors and roles
 * only, never values) for sites that have no spec yet.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { contextOf } from "./context.js";
import { siteOf } from "./domain.js";
import { call as callOperation } from "./execute.js";
import type {
  PilotCatalog,
  PilotOperationInfo,
  PilotSiteCandidate,
  PilotSnapshot,
  SiteGuide,
  TaskKind,
} from "./pilot.js";
import { fillTemplate, guideHints } from "./pilot-parse.js";
import { pull, search as registrySearch } from "./registry.js";
import { home, safeName, writePrivate } from "./session.js";
import type { Operation, Site } from "./spec.js";
import { listResolved, loadSite } from "./store.js";

const GUIDES_DIR = "pilot/guides";

function hostsOf(site: Site): string[] {
  const hosts: string[] = [];
  try {
    const host = new URL(site.baseUrl).hostname.toLowerCase().replace(/^www\./, "");
    hosts.push(host);
    hosts.push(siteOf(host));
  } catch {
    // a malformed baseUrl has no hosts
  }
  for (const alias of site.aliases ?? []) hosts.push(alias.toLowerCase().replace(/^www\./, ""));
  return [...new Set(hosts.filter(Boolean))];
}

function candidateOf(site: Site): PilotSiteCandidate {
  return {
    site: site.name,
    title: site.displayName ?? site.name,
    baseUrl: site.baseUrl,
    ...(site.description ? { description: site.description } : {}),
    hosts: hostsOf(site),
  };
}

function normName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function localSiteMatches(site: Site, query: string): boolean {
  const raw = query.trim().toLowerCase();
  if (!raw) return false;
  const stripped = raw.replace(/^[a-z]+:\/\//, "").replace(/[/?#].*$/, "");
  const bare = stripped.replace(/^www\./, "");
  const firstLabel = bare.split(".")[0] ?? bare;
  const wanted = new Set([normName(raw), normName(stripped), normName(bare), normName(firstLabel)].filter(Boolean));
  const names = [
    site.name,
    site.displayName ?? "",
    ...hostsOf(site),
    ...hostsOf(site).map((h) => h.split(".")[0] ?? h),
    ...(site.aliases ?? []),
  ];
  return names.some((name) => name && wanted.has(normName(name)));
}

function mapFound(match: {
  site: string;
  displayName?: string;
  description?: string;
  domain?: string;
  aliases?: string[];
  baseUrl?: string;
}): PilotSiteCandidate {
  let installed: Site | undefined;
  try {
    installed = loadSite(match.site)?.site;
  } catch {
    installed = undefined;
  }
  if (installed) return candidateOf(installed);
  const hosts = [match.domain, ...(match.aliases ?? [])].filter((h): h is string => !!h);
  const baseUrl = match.baseUrl ?? (match.domain ? `https://www.${match.domain.replace(/^www\./, "")}` : undefined);
  return {
    site: match.site,
    title: match.displayName ?? match.site,
    ...(baseUrl ? { baseUrl } : {}),
    ...(match.description ? { description: match.description } : {}),
    ...(hosts.length ? { hosts } : {}),
  };
}

function guideKey(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return undefined;
    const host = siteOf(parsed.hostname.toLowerCase());
    return `${host}${parsed.port ? `:${parsed.port}` : ""}`;
  } catch {
    return undefined;
  }
}

function guideFile(key: string): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 12);
  const slug =
    key
      .replace(/[^a-z0-9._-]+/gi, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 60) || "site";
  return join(home(), GUIDES_DIR, `${slug.toLowerCase()}-${hash}.json`);
}

const FIELD_ROLES = new Set(["origin", "destination", "date", "returnDate", "passengers"]);

/** Only selector/role hints survive a read from disk; field values and unknown keys are dropped. */
function cleanGuide(raw: unknown, expectedKey: string): SiteGuide | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (r.origin !== expectedKey || typeof r.learnedAt !== "string") return undefined;
  const hints = r.hints as Record<string, unknown> | undefined;
  if (!hints || !Array.isArray(hints.fields) || !Array.isArray(hints.actions)) return undefined;
  const fields: SiteGuide["hints"]["fields"] = [];
  for (const item of hints.fields) {
    if (!item || typeof item !== "object") continue;
    const f = item as Record<string, unknown>;
    if (typeof f.purpose !== "string" || !FIELD_ROLES.has(f.purpose) || typeof f.selector !== "string") continue;
    if (!f.selector || f.selector.length > 500) continue;
    fields.push({
      purpose: f.purpose as SiteGuide["hints"]["fields"][number]["purpose"],
      selector: f.selector,
      ...(typeof f.label === "string" && f.label ? { label: f.label.slice(0, 120) } : {}),
    });
    if (fields.length >= 24) break;
  }
  const actions: SiteGuide["hints"]["actions"] = [];
  for (const item of hints.actions) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    if (a.purpose !== "search" || typeof a.selector !== "string" || !a.selector || a.selector.length > 500) continue;
    actions.push({
      purpose: "search",
      selector: a.selector,
      ...(typeof a.text === "string" && a.text ? { text: a.text.slice(0, 120) } : {}),
    });
    if (actions.length >= 4) break;
  }
  const title = typeof r.title === "string" ? r.title.slice(0, 200) : undefined;
  return { origin: expectedKey, ...(title ? { title } : {}), hints: { fields, actions }, learnedAt: r.learnedAt };
}

function paramsOf(op: Operation): PilotOperationInfo["params"] {
  return op.params.map((p) => ({
    name: p.name,
    required: p.required,
    type: p.type,
    ...(p.default !== undefined ? { default: p.default } : {}),
    ...(p.description ? { description: p.description } : {}),
    ...(p.hint ? { hint: p.hint } : {}),
    ...(p.pattern ? { pattern: p.pattern } : {}),
    ...(p.enum ? { enum: p.enum } : {}),
    ...(p.example !== undefined ? { example: p.example } : {}),
  }));
}

function operationInfo(op: Operation): PilotOperationInfo {
  return {
    name: op.name,
    ...(op.description ? { description: op.description } : {}),
    readOnly: op.readOnly,
    ...(op.trigger?.url ? { triggerUrl: op.trigger.url } : {}),
    params: paramsOf(op),
  };
}

/** The catalog the control panel uses by default. */
export function createPilotCatalog(): PilotCatalog {
  const guideCache = new Map<string, SiteGuide>();

  const load = (name: string): Site | undefined => {
    try {
      return loadSite(name)?.site;
    } catch {
      return undefined;
    }
  };

  const lookup = async (text: string): Promise<PilotSiteCandidate[]> => {
    const query = text.trim();
    if (!query) return [];
    const local: PilotSiteCandidate[] = [];
    for (const item of listResolved()) {
      if (!("resolved" in item)) continue;
      if (localSiteMatches(item.resolved.site, query)) local.push(candidateOf(item.resolved.site));
    }
    if (local.length) return local.slice(0, 8);
    try {
      const found = await registrySearch(query, { limit: 5 });
      return found.matches.slice(0, 8).map(mapFound);
    } catch {
      return [];
    }
  };

  const context = async (query: string, _kind: TaskKind): Promise<PilotSiteCandidate[]> => {
    const candidates: PilotSiteCandidate[] = [];
    try {
      const c = contextOf(query, { budget: 1600, sites: 5, ops: 6 });
      for (const s of c.sites) {
        const installed = load(s.site);
        if (installed) {
          candidates.push(candidateOf(installed));
        } else {
          const ops = s.ops
            .slice(0, 5)
            .map((o) => o.op)
            .join(", ");
          candidates.push({
            site: s.site,
            title: s.title ?? s.site,
            ...(ops ? { description: `operations: ${ops}` } : {}),
          });
        }
      }
    } catch {
      // a broken catalog still lets the caller try the registry below
    }
    if (candidates.length) return candidates;
    try {
      const found = await registrySearch(query, { limit: 5 });
      return found.matches.slice(0, 8).map(mapFound);
    } catch {
      return [];
    }
  };

  const install = async (site: string): Promise<PilotSiteCandidate | undefined> => {
    if (load(site)) return;
    try {
      safeName(site);
      await pull(site);
    } catch (error) {
      if (/no shared spec/i.test((error as Error).message)) return;
      throw error;
    }
    const installed = load(site);
    return installed ? candidateOf(installed) : undefined;
  };

  const operations = (site: string): PilotOperationInfo[] => {
    const resolved = loadSite(site);
    if (!resolved) return [];
    return resolved.site.operations.map(operationInfo);
  };

  const call = async (site: string, opName: string, args: Record<string, unknown>) => {
    const resolved = loadSite(site);
    const op = resolved?.site.operations.find((o) => o.name === opName);
    if (!op) return { ok: false, reason: `operation ${site}.${opName} is not installed` };
    if (!op.readOnly)
      return { ok: false, reason: `${site}.${opName} is a write; the pilot only calls read operations` };
    try {
      const result = await callOperation(site, opName, args, { callOnly: true });
      if (!result.ok) return { ok: false, reason: result.reason ?? result.class ?? "the site API call failed" };
      return { ok: true, data: result.data };
    } catch (error) {
      return { ok: false, reason: (error as Error).message.split("\n")[0] };
    }
  };

  const guide = (url: string): SiteGuide | undefined => {
    const key = guideKey(url);
    if (!key) return undefined;
    const file = guideFile(key);
    const cached = guideCache.get(file);
    if (cached) return structuredClone(cached);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return undefined;
    }
    const cleaned = cleanGuide(raw, key);
    if (cleaned) guideCache.set(file, cleaned);
    return cleaned ? structuredClone(cleaned) : undefined;
  };

  const recordGuide = (url: string, snapshot: PilotSnapshot): SiteGuide => {
    const key = guideKey(url);
    if (!key) throw new Error(`Cannot save a site guide for ${url}.`);
    const hints = guideHints(snapshot);
    const saved: SiteGuide = {
      origin: key,
      ...(snapshot.title ? { title: snapshot.title.slice(0, 200) } : {}),
      hints,
      learnedAt: new Date().toISOString(),
    };
    // Clean through the same validator used on read so nothing but hints can ever reach the file.
    const cleaned = cleanGuide(saved, key) ?? saved;
    try {
      writePrivate(guideFile(key), `${JSON.stringify(cleaned, null, 2)}\n`);
    } catch {
      // A read-only home still gets the guide for this run from memory.
    }
    guideCache.set(guideFile(key), cleaned);
    return structuredClone(cleaned);
  };

  const pageUrl = (
    site: string,
    operation: PilotOperationInfo | undefined,
    args: Record<string, unknown>,
  ): string | undefined => {
    const loaded = load(site);
    const base = loaded?.baseUrl;
    const trigger = operation?.triggerUrl ? fillTemplate(operation.triggerUrl, args) : undefined;
    if (trigger) {
      try {
        return new URL(trigger, base).href;
      } catch {
        return base;
      }
    }
    return base;
  };

  const names = (): string[] => {
    const out: string[] = [];
    for (const item of listResolved()) {
      if (!("resolved" in item)) continue;
      const site = item.resolved.site;
      // An ordinary-word name ("trip", "steam", "apple") needs a domain or "go to" phrase.
      if (site.genericName) continue;
      out.push(site.name);
      if (site.displayName) out.push(site.displayName);
    }
    return out;
  };

  return { context, lookup, names, install, operations, call, guide, recordGuide, pageUrl };
}
