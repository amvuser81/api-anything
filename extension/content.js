/*
 * Content script: reads a safe page snapshot (labels and geometry only, never field values),
 * draws the visible operator HUD and click highlight, and executes one safe action at a time.
 * Password and payment fields are never filled. This file has no site-specific selectors.
 */
(() => {
  "use strict";
  if (window.__aaOperatorInstalled) return;
  window.__aaOperatorInstalled = true;

  const HUD_ID = "aa-operator-hud";
  const PAYMENT_RE = /card|cardnumber|cc[-_ ]?num|cvc|cvv|security.?code|expir|name on card|billing|payment/i;
  const PRICE_RE = /(?:US\$|USD\s*|\$|€|£)\s*\d[\d,.]*|\d[\d,.]*\s*(?:USD|EUR|GBP|CAD|AUD)/i;
  const DIST_RE = /\b(\d+(?:\.\d+)?)\s*(?:mi|miles?)\b/i;
  let idCounter = 0;
  let hudHost = null;
  let hudRoot = null;
  let hudCard = null;
  let hudTitle = null;
  let hudSub = null;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const clean = (value) => String(value == null ? "" : value).replace(/\s+/g, " ").trim();

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === "function") return window.CSS.escape(value);
    return String(value).replace(/["\\]/g, "\\$&");
  }

  function isVisible(el) {
    if (!(el instanceof Element)) return false;
    if (el.closest("[data-aa-operator]")) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    return true;
  }

  function inViewport(rect) {
    return rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
  }

  function roleOf(el) {
    const tag = el.tagName.toLowerCase();
    const explicit = (el.getAttribute("role") || "").toLowerCase();
    if (["button", "link", "searchbox", "textbox", "combobox", "checkbox", "radio", "tab", "menuitem", "option"].includes(explicit)) {
      return explicit;
    }
    if (tag === "a") return "link";
    if (tag === "button") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (el.isContentEditable) return "textbox";
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "search") return "searchbox";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "submit" || type === "button" || type === "reset") return "button";
      if (type === "hidden") return "other";
      return "textbox";
    }
    return "other";
  }

  function labelTextFor(el) {
    const id = el.getAttribute("id");
    if (id) {
      const label = document.querySelector('label[for="' + cssEscape(id) + '"]');
      if (label) return clean(label.textContent);
    }
    if (el.labels && el.labels.length) {
      const text = Array.from(el.labels)
        .map((label) => clean(label.textContent))
        .filter(Boolean)
        .join(" ");
      if (text) return text;
    }
    const wrapping = el.closest("label");
    if (wrapping) return clean(wrapping.textContent);
    return "";
  }

  function accessibleName(el) {
    const aria = clean(el.getAttribute("aria-label"));
    if (aria) return aria.slice(0, 200);
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((part) => {
          const node = document.getElementById(part);
          return node ? clean(node.textContent) : "";
        })
        .filter(Boolean)
        .join(" ");
      if (text) return text.slice(0, 200);
    }
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (tag === "input" && ["submit", "button", "reset"].includes(type)) {
      return clean(el.value || el.getAttribute("title") || el.getAttribute("aria-label")).slice(0, 200);
    }
    if (tag === "input" || tag === "select" || tag === "textarea") {
      const label = labelTextFor(el);
      if (label) return label.slice(0, 200);
      const placeholder = clean(el.getAttribute("placeholder"));
      if (placeholder) return placeholder.slice(0, 200);
      const name = clean(el.getAttribute("name"));
      if (name) return name.slice(0, 200);
    }
    const text = clean(el.innerText || el.textContent || "");
    if (text) return text.slice(0, 200);
    const img = el.querySelector("img[alt]");
    const alt = img ? clean(img.getAttribute("alt")) : "";
    if (alt) return alt.slice(0, 200);
    const title = clean(el.getAttribute("title"));
    if (title) return title.slice(0, 200);
    return "";
  }

  function isSensitiveField(el) {
    const type = (el.getAttribute("type") || "").toLowerCase();
    const auto = (el.getAttribute("autocomplete") || "").toLowerCase();
    const name = [el.getAttribute("name"), el.getAttribute("id"), el.getAttribute("aria-label"), el.getAttribute("placeholder")]
      .filter(Boolean)
      .join(" ");
    return type === "password" || auto.startsWith("cc-") || PAYMENT_RE.test(name);
  }

  function contextFor(el) {
    let node = el;
    for (let depth = 0; depth < 4 && node && node.parentElement && node !== document.body; depth += 1) {
      node = node.parentElement;
      if (node === document.body) break;
      // Stop at a section that holds many links: that is a page region, not this control's card.
      if (node.querySelectorAll("a[href], button").length > 8) break;
      const text = clean(node.innerText || node.textContent || "");
      if (text.length > 900) break;
      if (text.length >= 20) return text.slice(0, 320);
    }
    return "";
  }

  function describeElement(el) {
    const tag = el.tagName.toLowerCase();
    const role = roleOf(el);
    const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : tag === "select" ? "select" : tag === "textarea" ? "textarea" : undefined;
    const rect = el.getBoundingClientRect();
    const name = accessibleName(el);
    if (!name && role === "other") return null;
    if (!name && (tag === "input" || tag === "select" || tag === "textarea") && role !== "checkbox" && role !== "radio") return null;
    let filled;
    if (tag === "input" || tag === "textarea" || tag === "select") {
      filled = typeof el.value === "string" ? el.value.length > 0 : false;
    }
    const entry = {
      id: "",
      role,
      tag,
      name,
      ...(type ? { type } : {}),
      ...(tag === "a" && el.href && /^https?:\/\//i.test(el.href) ? { href: el.href } : {}),
      ...(filled !== undefined ? { filled } : {}),
      disabled: Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true",
      checked: Boolean(el.checked) || el.getAttribute("aria-checked") === "true" || el.getAttribute("aria-pressed") === "true" || el.getAttribute("aria-selected") === "true",
      ...(el.getAttribute("autocomplete") ? { autocomplete: (el.getAttribute("autocomplete") || "").toLowerCase() } : {}),
      ...(el.getAttribute("placeholder") ? { placeholder: clean(el.getAttribute("placeholder")).slice(0, 160) } : {}),
      ...(tag === "select"
        ? { options: Array.from(el.options || []).slice(0, 80).map((option) => clean(option.textContent).slice(0, 80)).filter(Boolean) }
        : {}),
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      inViewport: inViewport(rect),
    };
    if (role === "link" || role === "button") {
      const ctx = contextFor(el);
      if (ctx) entry.context = ctx.slice(0, 240);
    }
    const sensitive = isSensitiveField(el);
    if (sensitive) entry.sensitive = true;
    return entry;
  }

  function collectElements() {
    // Clear old ids so every snapshot has fresh handles.
    for (const old of document.querySelectorAll("[data-aa-id]")) old.removeAttribute("data-aa-id");
    idCounter = 0;
    const selector = [
      "a[href]",
      "button",
      "input:not([type='hidden'])",
      "select",
      "textarea",
      "[role='button']",
      "[role='link']",
      "[role='searchbox']",
      "[role='textbox']",
      "[role='combobox']",
      "[role='checkbox']",
      "[role='radio']",
      "[role='tab']",
      "[role='menuitem']",
      "[role='option']",
      "[contenteditable='true']",
    ].join(",");
    const elements = [];
    for (const el of document.querySelectorAll(selector)) {
      if (elements.length >= 320) break;
      if (!isVisible(el)) continue;
      const entry = describeElement(el);
      if (!entry) continue;
      idCounter += 1;
      const id = "e" + idCounter;
      el.setAttribute("data-aa-id", id);
      entry.id = id;
      elements.push(entry);
    }
    return elements;
  }

  function priceInfo(text) {
    const match = /(?:US\$|USD\s*|\$|€|£)\s*([\d,]+(?:\.\d{1,2})?)/i.exec(text) || /([\d,]+(?:\.\d{1,2})?)\s*(USD|EUR|GBP|CAD|AUD)/i.exec(text);
    if (!match) return {};
    const price = Number(match[1].replace(/,/g, ""));
    if (!Number.isFinite(price)) return {};
    const raw = match[0];
    let currency = "USD";
    if (raw.includes("€") || /EUR/i.test(raw)) currency = "EUR";
    else if (raw.includes("£") || /GBP/i.test(raw)) currency = "GBP";
    else if (/CAD/i.test(raw)) currency = "CAD";
    else if (/AUD/i.test(raw)) currency = "AUD";
    return { price, currency };
  }

  function collectItems(elements) {
    const byId = new Map(elements.map((e) => [e.id, e]));
    const items = [];
    const seen = new Set();
    const candidates = document.querySelectorAll("a[href], [role='link'], article, li, [data-testid*='result' i]");
    for (const el of candidates) {
      if (items.length >= 60) break;
      if (!isVisible(el)) continue;
      if (el.closest("nav, header, footer, [data-aa-operator]")) continue;
      let box = el;
      for (let depth = 0; depth < 6 && box && box !== document.body; depth += 1) {
        // Do not climb into a whole results grid: an item card holds only a few links.
        if (box.querySelectorAll("a[href]").length > 8) break;
        const text = clean(box.innerText || box.textContent || "");
        if (text.length > 1000) break;
        if (text.length >= 10 && PRICE_RE.test(text)) {
          const anchor = el.matches("a[href]") ? el : box.querySelector("a[href]") || el.closest("a[href]");
          const idEl = anchor && anchor.getAttribute("data-aa-id") ? anchor : el;
          const entry = idEl ? byId.get(idEl.getAttribute("data-aa-id")) : null;
          const heading = box.querySelector("h1, h2, h3, h4, [role='heading']");
          const title = clean(
            (anchor ? accessibleName(anchor) : "") || (heading ? heading.innerText : "") || "",
          ).slice(0, 180);
          const price = priceInfo(text);
          const dist = DIST_RE.exec(text);
          const rawHref = anchor && anchor.href ? anchor.href : entry && entry.href ? entry.href : undefined;
          const href = rawHref && /^https?:\/\//i.test(rawHref) ? rawHref : undefined;
          const key = (href || "") + "|" + text.slice(0, 140);
          if (!seen.has(key)) {
            seen.add(key);
            items.push({
              ...(entry ? { elementId: entry.id } : idEl && idEl.getAttribute("data-aa-id") ? { elementId: idEl.getAttribute("data-aa-id") } : {}),
              title: title || text.slice(0, 120),
              text: text.slice(0, 700),
              ...(href ? { href } : {}),
              ...(price.price !== undefined ? { price: price.price, currency: price.currency } : {}),
              ...(dist ? { distanceMiles: Number(dist[1]) } : {}),
              ...(/sponsored/i.test(text) ? { sponsored: true } : {}),
            });
          }
          break;
        }
        box = box.parentElement;
      }
    }
    return items;
  }

  function snapshot() {
    const elements = collectElements();
    const text = clean(document.body ? document.body.innerText : "").slice(0, 16000);
    return {
      url: location.href,
      title: document.title || "",
      text,
      viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 },
      elements,
      items: collectItems(elements),
    };
  }

  /* --------------------------------------------------------------- HUD / highlight */

  function ensureHud() {
    if (hudHost && document.documentElement.contains(hudHost)) return;
    hudHost = document.createElement("div");
    hudHost.id = HUD_ID;
    hudHost.setAttribute("data-aa-operator", "1");
    hudHost.style.cssText =
      "position:fixed;left:14px;bottom:14px;z-index:2147483647;font:13px/1.4 'Segoe UI',system-ui,sans-serif;max-width:min(360px,calc(100vw - 28px));";
    document.documentElement.appendChild(hudHost);
    hudRoot = hudHost.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      .card { background:rgba(23,32,51,.94); color:#fff; border:1px solid rgba(255,255,255,.16); border-radius:12px; padding:10px 12px; box-shadow:0 8px 24px rgba(0,0,0,.28); display:flex; gap:10px; align-items:flex-start; }
      .dot { width:9px; height:9px; border-radius:50%; background:#60a5fa; margin-top:5px; flex:none; box-shadow:0 0 0 4px rgba(96,165,250,.18); }
      .card.done .dot { background:#34d399; box-shadow:0 0 0 4px rgba(52,211,153,.18); }
      .card.error .dot, .card.stopped .dot { background:#f87171; box-shadow:0 0 0 4px rgba(248,113,113,.18); }
      .body { min-width:0; flex:1; }
      .title { font-weight:700; font-size:13px; margin:0 0 1px; }
      .sub { color:#cbd5e1; font-size:12px; margin:0; overflow-wrap:anywhere; }
      .stop { flex:none; border:0; border-radius:8px; background:#dc2626; color:#fff; font:700 11px/1 'Segoe UI',system-ui,sans-serif; padding:7px 9px; cursor:pointer; }
      .stop:hover { background:#b91c1c; }
      .hidden { display:none; }
    `;
    hudRoot.appendChild(style);
    hudCard = document.createElement("div");
    hudCard.className = "card";
    const dot = document.createElement("span");
    dot.className = "dot";
    const body = document.createElement("div");
    body.className = "body";
    hudTitle = document.createElement("p");
    hudTitle.className = "title";
    hudSub = document.createElement("p");
    hudSub.className = "sub";
    body.appendChild(hudTitle);
    body.appendChild(hudSub);
    const stop = document.createElement("button");
    stop.className = "stop";
    stop.type = "button";
    stop.textContent = "STOP";
    stop.setAttribute("aria-label", "Emergency stop automation");
    stop.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      try {
        chrome.runtime.sendMessage({ type: "AA_PAGE_STOP" });
      } catch (_) {
        // extension context may be gone after a reload
      }
      updateHud({ title: "Stopped.", sub: "Stopped from the page.", state: "stopped" });
    });
    hudCard.appendChild(dot);
    hudCard.appendChild(body);
    hudCard.appendChild(stop);
    hudRoot.appendChild(hudCard);
  }

  function updateHud(msg) {
    if (!msg) return;
    if (msg.hide) {
      if (hudHost && hudHost.parentElement) hudHost.parentElement.removeChild(hudHost);
      hudHost = null;
      hudRoot = null;
      hudCard = null;
      return;
    }
    ensureHud();
    hudCard.className = "card" + (msg.state ? " " + String(msg.state).replace(/[^a-z]/gi, "") : "");
    hudTitle.textContent = clean(msg.title || "api-anything");
    hudSub.textContent = clean(msg.sub || "");
  }

  function showHighlight(el, label) {
    try {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const rect = el.getBoundingClientRect();
      const ring = document.createElement("div");
      ring.setAttribute("data-aa-operator", "1");
      ring.style.cssText = [
        "position:fixed",
        "left:" + Math.max(0, rect.left - 4) + "px",
        "top:" + Math.max(0, rect.top - 4) + "px",
        "width:" + Math.max(8, rect.width + 8) + "px",
        "height:" + Math.max(8, rect.height + 8) + "px",
        "border:3px solid #2563eb",
        "border-radius:10px",
        "background:rgba(37,99,235,.12)",
        "box-shadow:0 0 0 4px rgba(37,99,235,.22)",
        "pointer-events:none",
        "z-index:2147483646",
        "box-sizing:border-box",
      ].join(";");
      const tag = document.createElement("div");
      tag.setAttribute("data-aa-operator", "1");
      tag.textContent = "Clicking: " + clean(label || "control");
      tag.style.cssText = [
        "position:fixed",
        "left:" + Math.max(4, Math.min(window.innerWidth - 260, rect.left)) + "px",
        "top:" + Math.max(4, rect.top - 30) + "px",
        "max-width:280px",
        "white-space:nowrap",
        "overflow:hidden",
        "text-overflow:ellipsis",
        "background:#2563eb",
        "color:#fff",
        "font:700 12px/1.4 'Segoe UI',system-ui,sans-serif",
        "padding:4px 8px",
        "border-radius:7px",
        "pointer-events:none",
        "z-index:2147483647",
        "box-shadow:0 4px 12px rgba(0,0,0,.22)",
      ].join(";");
      document.documentElement.appendChild(ring);
      document.documentElement.appendChild(tag);
      setTimeout(() => {
        ring.remove();
        tag.remove();
      }, 1800);
    } catch (_) {
      // highlight is cosmetic only
    }
  }

  /* ------------------------------------------------------------------ actions */

  function findById(id) {
    if (!id) return null;
    try {
      return document.querySelector('[data-aa-id="' + cssEscape(String(id)) + '"]');
    } catch (_) {
      return null;
    }
  }

  function normName(value) {
    return clean(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  }

  function namesCompatible(expected, actual) {
    const e = normName(expected);
    const a = normName(actual);
    if (!e) return true;
    if (!a) return false;
    if (e === a || a.includes(e) || e.includes(a)) return true;
    const et = Array.from(new Set(e.split(" ").filter((t) => t.length > 1)));
    const at = new Set(a.split(" ").filter((t) => t.length > 1));
    let hit = 0;
    for (const token of et) if (at.has(token)) hit += 1;
    return et.length > 0 && hit / Math.min(et.length, Math.max(1, at.size)) >= 0.5;
  }

  function dispatchEnter(el) {
    const opts = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
    const allowed = el.dispatchEvent(new KeyboardEvent("keydown", opts));
    el.dispatchEvent(new KeyboardEvent("keypress", opts));
    el.dispatchEvent(new KeyboardEvent("keyup", opts));
    if (allowed) {
      const form = el.form || el.closest("form");
      if (form) {
        if (typeof form.requestSubmit === "function") form.requestSubmit();
        else form.submit();
      }
    }
  }

  async function execute(action) {
    if (!action || typeof action.kind !== "string") return { ok: false, error: "Missing action." };

    if (action.kind === "navigate") {
      if (!/^https?:\/\//i.test(String(action.url || ""))) return { ok: false, error: "I can only open http(s) pages." };
      location.href = action.url;
      return { ok: true };
    }

    if (action.kind === "back") {
      history.back();
      return { ok: true };
    }

    if (action.kind === "wait") {
      await sleep(Math.max(0, Math.min(10_000, Number(action.ms) || 500)));
      return { ok: true };
    }

    if (action.kind === "scroll") {
      const amount = Number(action.amount) || 600;
      window.scrollBy({ top: action.direction === "up" ? -amount : amount, behavior: "smooth" });
      await sleep(320);
      return { ok: true };
    }

    if (action.kind === "press") {
      const el = document.activeElement || document.body;
      if (action.keyName === "Enter") {
        dispatchEnter(el);
        return { ok: true };
      }
      const key = String(action.keyName || action.key || "");
      const opts = { key, code: key, bubbles: true, cancelable: true };
      el.dispatchEvent(new KeyboardEvent("keydown", opts));
      el.dispatchEvent(new KeyboardEvent("keyup", opts));
      return { ok: true };
    }

    if (action.kind === "click") {
      const el = findById(action.elementId);
      if (!el) return { ok: false, error: "The control is no longer on the page." };
      if (el.disabled || el.getAttribute("aria-disabled") === "true") return { ok: false, error: "That control is disabled." };
      const actual = accessibleName(el);
      if (!namesCompatible(action.expectedName, actual)) {
        return { ok: false, error: 'The control changed. Expected "' + clean(action.expectedName) + '" but found "' + actual + '".' };
      }
      showHighlight(el, action.expectedName || actual);
      await sleep(160);
      if (el instanceof HTMLAnchorElement && el.href && (el.target === "_blank" || el.rel === "noopener noreferrer")) {
        location.href = el.href;
        return { ok: true, name: actual };
      }
      el.click();
      return { ok: true, name: actual };
    }

    if (action.kind === "fill") {
      const el = findById(action.elementId);
      if (!el) return { ok: false, error: "The field is no longer on the page." };
      if (isSensitiveField(el)) return { ok: false, error: "I will not type into a password or payment field. Do that yourself." };
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable)) {
        return { ok: false, error: "That is not a text field." };
      }
      const actual = accessibleName(el);
      if (action.expectedName && !namesCompatible(action.expectedName, actual)) {
        return { ok: false, error: 'The field changed. Expected "' + clean(action.expectedName) + '" but found "' + actual + '".' };
      }
      const text = String(action.text || "").slice(0, 500);
      el.focus();
      if (el.isContentEditable) {
        el.textContent = text;
      } else {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value") && Object.getOwnPropertyDescriptor(proto, "value").set;
        if (setter) setter.call(el, text);
        else el.value = text;
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      if (action.submit) {
        await sleep(80);
        dispatchEnter(el);
      }
      return { ok: true };
    }

    if (action.kind === "select") {
      const el = findById(action.elementId);
      if (!el || !(el instanceof HTMLSelectElement)) return { ok: false, error: "The list is no longer on the page." };
      if (isSensitiveField(el)) return { ok: false, error: "I will not change a password or payment field." };
      const wanted = normName(action.value);
      if (!wanted) return { ok: false, error: "The selected value is empty." };
      const options = Array.from(el.options);
      const hit =
        options.find((o) => normName(o.textContent) === wanted) ||
        options.find((o) => normName(o.value) === wanted) ||
        options.find((o) => normName(o.textContent).includes(wanted) || normName(o.textContent).includes(" " + wanted + " ")) ||
        options.find((o) => (o.textContent || "").toLowerCase().includes(String(action.value).toLowerCase()));
      if (!hit) return { ok: false, error: "That option is not in the list." };
      el.focus();
      el.value = hit.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      await sleep(180);
      return { ok: true };
    }

    return { ok: false, error: "I do not know that action." };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string" || !msg.type.startsWith("AA_")) return undefined;
    if (msg.type === "AA_PING") {
      sendResponse({ ok: true, installed: true });
      return undefined;
    }
    if (msg.type === "AA_SNAPSHOT") {
      try {
        sendResponse({ ok: true, page: snapshot() });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error) });
      }
      return undefined;
    }
    if (msg.type === "AA_HUD") {
      updateHud(msg);
      sendResponse({ ok: true });
      return undefined;
    }
    if (msg.type === "AA_REVEAL") {
      const el = findById(msg.elementId);
      if (!el) {
        sendResponse({ ok: false, error: "The control is no longer on the page." });
        return undefined;
      }
      const actual = accessibleName(el);
      if (!namesCompatible(msg.expectedName, actual)) {
        sendResponse({
          ok: false,
          error: 'The control changed. Expected "' + clean(msg.expectedName) + '" but found "' + actual + '".',
        });
        return undefined;
      }
      try {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      } catch (_) {
        el.scrollIntoView();
      }
      const fresh = el.getBoundingClientRect();
      sendResponse({
        ok: true,
        name: actual,
        rect: { x: fresh.left, y: fresh.top, width: fresh.width, height: fresh.height },
        inViewport: inViewport(fresh),
      });
      return undefined;
    }
    if (msg.type === "AA_EXECUTE") {
      Promise.resolve(execute(msg.action))
        .then((result) => sendResponse(result))
        .catch((error) => sendResponse({ ok: false, error: String((error && error.message) || error) }));
      return true;
    }
    return undefined;
  });
})();
