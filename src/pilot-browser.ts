/**
 * Playwright driver for the browser pilot. It opens a visible Chromium window in its own persistent
 * profile, takes structured snapshots of what a user can see, and acts only through those selectors.
 * Passwords and card fields are never filled here.
 */
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { browserChoice } from "./browser.js";
import { loginPath } from "./classify.js";
import type { PilotAction, PilotBrowser, PilotField, PilotResultItem, PilotSnapshot } from "./pilot.js";
import { isPaymentField, PAYMENT_FIELD_SOURCE } from "./pilot-parse.js";
import { home } from "./session.js";

export const pilotProfileDir = () => join(home(), "pilot-profile");

export interface PlaywrightPilotOptions {
  /** default false: a visible window lets the user sign in and watch every step */
  headless?: boolean;
  profileDir?: string;
  executablePath?: string;
  /** tests only: replace Chromium's persistent context launcher */
  launchPersistentContext?: (profileDir: string, launchOptions: unknown) => Promise<BrowserContext>;
}

class Stopped extends Error {
  constructor() {
    super("Stopped.");
    this.name = "Stopped";
  }
}

function throwIfStopped(signal: AbortSignal): void {
  if (signal.aborted) throw new Stopped();
}

function guarded<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  throwIfStopped(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Stopped());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

type RawSnapshot = Omit<PilotSnapshot, "login" | "payment">;

function snapshotFromRaw(raw: RawSnapshot): PilotSnapshot {
  const fields: PilotField[] = raw.fields;
  const login =
    fields.some((f) => f.type.toLowerCase() === "password" || /current-password/i.test(f.autocomplete ?? "")) ||
    loginPath(raw.url) ||
    /^(?:sign in|log in|login)\b/i.test(raw.title.trim());
  const payment = fields.some(isPaymentField);
  return {
    url: raw.url,
    title: raw.title,
    text: raw.text,
    fields,
    actions: raw.actions,
    results: raw.results,
    login,
    payment,
  };
}

async function pageSnapshot(page: Page): Promise<PilotSnapshot> {
  // tsx keeps function names by wrapping nested functions with __name(); define it in the page for dev runs.
  await page.evaluate("globalThis.__name = globalThis.__name || ((fn) => fn)");
  const raw = await page.evaluate(() => {
    const esc = (value: string) =>
      typeof CSS !== "undefined" && CSS.escape ? CSS.escape(value) : value.replace(/["\\]/g, "\\$&");
    const unique = (selector: string) => {
      try {
        return document.querySelectorAll(selector).length === 1;
      } catch {
        return false;
      }
    };
    const selectorFor = (el: Element): string => {
      const tag = el.tagName.toLowerCase();
      if (el.id) {
        const s = `#${esc(el.id)}`;
        if (unique(s)) return s;
      }
      const name = el.getAttribute("name");
      if (name && ["input", "select", "textarea", "button"].includes(tag)) {
        const s = `${tag}[name="${esc(name)}"]`;
        if (unique(s)) return s;
      }
      const aria = el.getAttribute("aria-label");
      if (aria) {
        const s = `${tag}[aria-label="${esc(aria)}"]`;
        if (unique(s)) return s;
      }
      const placeholder = el.getAttribute("placeholder");
      if (placeholder && ["input", "textarea"].includes(tag)) {
        const s = `${tag}[placeholder="${esc(placeholder)}"]`;
        if (unique(s)) return s;
      }
      const testId = el.getAttribute("data-testid");
      if (testId) {
        const s = `${tag}[data-testid="${esc(testId)}"]`;
        if (unique(s)) return s;
      }
      const parts: string[] = [];
      let cur: Element | null = el;
      while (cur && cur.nodeType === 1) {
        const t = cur.tagName.toLowerCase();
        if (t === "html") break;
        if (cur.id) {
          parts.unshift(`#${esc(cur.id)}`);
          const s = parts.join(" > ");
          if (unique(s)) return s;
          break;
        }
        let n = 1;
        let sib: Element | null = cur.previousElementSibling;
        while (sib) {
          if (sib.tagName === cur.tagName) n++;
          sib = sib.previousElementSibling;
        }
        parts.unshift(`${t}:nth-of-type(${n})`);
        const candidate = parts.join(" > ");
        if (unique(candidate)) return candidate;
        cur = cur.parentElement;
        if (parts.length > 8) break;
      }
      return parts.join(" > ") || tag;
    };
    const visible = (el: Element) => {
      if (!(el instanceof HTMLElement) && !(el instanceof SVGElement)) return false;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    const clean = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();

    const labelText = (el: Element): string => {
      if (el instanceof HTMLLabelElement) return clean(el.innerText);
      const aria = el.getAttribute("aria-label");
      if (aria) return clean(aria);
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const text = labelledBy
          .split(/\s+/)
          .map((id) => clean(document.getElementById(id)?.textContent))
          .filter(Boolean)
          .join(" ");
        if (text) return text;
      }
      const id = el.getAttribute("id");
      if (id) {
        try {
          const label = document.querySelector(`label[for="${esc(id)}"]`);
          if (label) return clean(label.textContent);
        } catch {
          // ignore an id that is not a valid selector
        }
      }
      const wrapping = el.closest("label");
      if (wrapping) return clean(wrapping.innerText);
      return clean(el.getAttribute("placeholder") ?? el.getAttribute("title") ?? "");
    };

    const fields: PilotField[] = [];
    for (const el of document.querySelectorAll("input, select, textarea")) {
      if (fields.length >= 80) break;
      if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement))
        continue;
      if (el.disabled) continue;
      const type =
        el instanceof HTMLSelectElement
          ? "select"
          : el instanceof HTMLTextAreaElement
            ? "textarea"
            : (el.getAttribute("type") ?? "text").toLowerCase();
      if (type === "hidden" || type === "submit" || type === "button" || type === "reset" || type === "image") continue;
      if (!visible(el)) continue;
      const autocomplete = (el.getAttribute("autocomplete") ?? "").toLowerCase();
      const value = el.value ?? "";
      fields.push({
        selector: selectorFor(el),
        label: labelText(el),
        ...(el.getAttribute("name") ? { name: el.getAttribute("name") ?? undefined } : {}),
        type,
        ...(el.getAttribute("placeholder") ? { placeholder: el.getAttribute("placeholder") ?? undefined } : {}),
        ...(autocomplete ? { autocomplete } : {}),
        // Only whether a field has a value is kept; values themselves never enter a snapshot.
        filled: value.length > 0,
      });
    }

    const actions: PilotAction[] = [];
    const seenActions = new Set<string>();
    for (const el of document.querySelectorAll(
      'button, a[href], [role="button"], input[type="submit"], input[type="button"]',
    )) {
      if (actions.length >= 140) break;
      if (!visible(el)) continue;
      if (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) {
        if (el.disabled) continue;
      }
      if (el.getAttribute("aria-disabled") === "true") continue;
      const text =
        clean(
          el instanceof HTMLInputElement ? el.value || el.getAttribute("aria-label") : (el as HTMLElement).innerText,
        ) ||
        clean(el.getAttribute("aria-label")) ||
        clean(el.getAttribute("title"));
      if (!text || text.length > 120) continue;
      const selector = selectorFor(el);
      const key = `${selector}|${text}`;
      if (seenActions.has(key)) continue;
      seenActions.add(key);
      const href = el instanceof HTMLAnchorElement ? el.href : undefined;
      actions.push({
        selector,
        text,
        kind: el.tagName.toLowerCase() === "a" ? "link" : "button",
        ...(href && href !== "javascript:void(0)" ? { href } : {}),
      });
    }

    const results: PilotResultItem[] = [];
    const seenResults = new Set<string>();
    const rowTextOf = (el: Element) => clean((el as HTMLElement).innerText ?? el.textContent ?? "");
    const priceLike = /(?:[$€£]\s?\d[\d,]*)|(?:\d[\d,]*\s?(?:USD|EUR|GBP))/i;
    const rows = document.querySelectorAll(
      'li, article, tr, [role="listitem"], [data-result], [data-testid*="result" i], [class*="result" i], [class*="flight" i], [class*="flight-row" i]',
    );
    for (const el of rows) {
      if (results.length >= 80) break;
      if (!visible(el)) continue;
      if (el.closest("nav, header, footer")) continue;
      const text = rowTextOf(el);
      if (text.length < 8 || text.length > 700) continue;
      if (
        !priceLike.test(text) &&
        !/result|flight|hotel|option|item/i.test(
          `${el.getAttribute("data-testid") ?? ""} ${el.className ?? ""} ${el.getAttribute("role") ?? ""}`,
        )
      )
        continue;
      // A nested row would repeat its parent; keep the innermost row with this text.
      let nested = false;
      for (const child of el.querySelectorAll(
        'li, article, tr, [role="listitem"], [data-result], [data-testid*="result" i]',
      )) {
        if (rowTextOf(child) === text) {
          nested = true;
          break;
        }
      }
      if (nested) continue;
      const target = el.matches("a, button, [role=button]")
        ? el
        : (el.querySelector("a[href], button, [role=button]") ?? el);
      const selector = selectorFor(target);
      const key = `${selector}|${text.slice(0, 80)}`;
      if (seenResults.has(key)) continue;
      seenResults.add(key);
      const href =
        target instanceof HTMLAnchorElement
          ? target.href
          : (el.querySelector("a[href]") instanceof HTMLAnchorElement
              ? (el.querySelector("a[href]") as HTMLAnchorElement).href
              : undefined) || undefined;
      results.push({
        selector,
        text: text.slice(0, 600),
        ...(href ? { href } : {}),
      });
    }

    return {
      url: location.href,
      title: document.title ?? "",
      text: clean(document.body?.innerText ?? "").slice(0, 20000),
      fields,
      actions,
      results,
    };
  });
  return snapshotFromRaw(raw);
}

/** A Playwright-backed PilotBrowser. The window stays open between steps; close() releases it. */
export function createPlaywrightPilot(options: PlaywrightPilotOptions = {}): PilotBrowser {
  let ctx: BrowserContext | undefined;
  let page: Page | undefined;
  // A close during a slow launch makes that launch generation stale: it closes the late browser.
  let generation = 0;
  let launching: Promise<BrowserContext> | undefined;

  const reset = () => {
    ctx = undefined;
    page = undefined;
  };

  const ensure = async (): Promise<Page> => {
    if (page && !page.isClosed()) return page;
    if (!ctx) {
      const bin = options.executablePath ?? browserChoice()?.bin;
      if (!bin)
        throw new Error(
          "No Chromium browser is installed (Google Chrome, Brave, Edge or Chromium). Install one, or set API_ANYTHING_BROWSER to its path.",
        );
      const profileDir = options.profileDir ?? pilotProfileDir();
      const launchOptions = {
        executablePath: bin,
        headless: options.headless ?? false,
        viewport: options.headless ? { width: 1280, height: 900 } : null,
        serviceWorkers: "block" as const,
        handleSIGTERM: false,
      };
      const myGeneration = generation;
      const pending = (async () => {
        let persistent: BrowserContext;
        if (options.launchPersistentContext) {
          persistent = await options.launchPersistentContext(profileDir, launchOptions);
        } else {
          const { chromium } = await import("playwright-core");
          persistent = await chromium.launchPersistentContext(profileDir, launchOptions);
        }
        if (generation !== myGeneration) {
          await persistent.close().catch(() => {});
          throw new Stopped();
        }
        return persistent;
      })();
      launching = pending;
      let persistent: BrowserContext;
      try {
        persistent = await pending;
      } finally {
        if (launching === pending) launching = undefined;
      }
      ctx = persistent;
      persistent.on("close", () => {
        if (ctx === persistent) reset();
      });
    }
    page = ctx.pages().find((p) => !p.isClosed()) ?? (await ctx.newPage());
    await page.bringToFront().catch(() => {});
    return page;
  };

  const activePage = async (): Promise<Page> => {
    const current = await ensure();
    if (!ctx) return current;
    const open = ctx.pages().filter((p) => !p.isClosed());
    const newest = open.at(-1);
    if (newest && newest !== current) {
      page = newest;
      await newest.bringToFront().catch(() => {});
      return newest;
    }
    return current;
  };

  const settle = async (target: Page) => {
    await target.waitForLoadState("domcontentloaded", { timeout: 1500 }).catch(() => {});
    await target.waitForLoadState("networkidle", { timeout: 2000 }).catch(() => {});
    await target.waitForTimeout(150).catch(() => {});
  };

  const snapshot = async (signal: AbortSignal): Promise<PilotSnapshot> => {
    const target = await activePage();
    return guarded(signal, pageSnapshot(target));
  };

  return {
    async open(url, signal) {
      throwIfStopped(signal);
      if (!/^https?:\/\//i.test(url)) throw new Error(`I can only open http(s) pages, not ${url}.`);
      const target = await guarded(signal, ensure());
      await guarded(signal, target.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 }));
      await guarded(signal, settle(target));
      if (signal.aborted) throw new Stopped();
      return snapshot(signal);
    },

    snapshot,

    async click(selector, signal) {
      throwIfStopped(signal);
      const target = await activePage();
      await guarded(signal, target.locator(selector).first().click({ timeout: 15_000 }));
      if (signal.aborted) throw new Stopped();
      const now = await activePage();
      await guarded(signal, settle(now));
      return snapshot(signal);
    },

    async fill(selector, value, signal) {
      throwIfStopped(signal);
      const target = await activePage();
      const unsafe = await guarded(
        signal,
        target
          .locator(selector)
          .first()
          .evaluate((el, paymentSource) => {
            if (!(el instanceof HTMLElement)) return true;
            const type = (el.getAttribute("type") ?? "").toLowerCase();
            const auto = (el.getAttribute("autocomplete") ?? "").toLowerCase();
            const name = `${el.getAttribute("name") ?? ""} ${el.getAttribute("id") ?? ""} ${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("placeholder") ?? ""}`;
            return type === "password" || auto.startsWith("cc-") || new RegExp(paymentSource, "i").test(name);
          }, PAYMENT_FIELD_SOURCE),
      );
      if (unsafe) throw new Error("I will not type into a password or payment field. Do that yourself in the browser.");
      await guarded(signal, target.locator(selector).first().fill(value, { timeout: 10_000 }));
    },

    async select(selector, value, signal) {
      throwIfStopped(signal);
      const target = await activePage();
      const locator = target.locator(selector).first();
      const picked = await guarded(
        signal,
        locator.evaluate((el, wanted: string) => {
          if (!(el instanceof HTMLSelectElement)) return undefined;
          const w = wanted.toLowerCase();
          const options = Array.from(el.options);
          const hit =
            options.find((o) => o.value.toLowerCase() === w) ??
            options.find((o) => (o.textContent ?? "").trim().toLowerCase() === w) ??
            options.find((o) => (o.textContent ?? "").toLowerCase().includes(w)) ??
            options.find((o) => o.value.toLowerCase().startsWith(w));
          return hit?.value;
        }, value),
      );
      if (picked === undefined) {
        await guarded(signal, locator.selectOption(value, { timeout: 10_000 }));
      } else {
        await guarded(signal, locator.selectOption(picked, { timeout: 10_000 }));
      }
      await target.waitForTimeout(150).catch(() => {});
    },

    async close() {
      generation++;
      const pendingLaunch = launching;
      const current = ctx;
      reset();
      if (current) await current.close().catch(() => {});
      // A launch already in flight sees the new generation, closes its browser and rejects.
      if (pendingLaunch) await pendingLaunch.catch(() => {});
    },
  };
}
