import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type AgentElement,
  type AgentHistoryEntry,
  type AgentItem,
  type AgentPage,
  type AgentRect,
  decideVerification,
  isLoginPage,
  isPaymentPage,
  isSecurityCheck,
  labelMatchScore,
  parseAgentTask,
  planAgentStep,
  type ResolvedSite,
} from "../src/agent.js";
import { createNoOcrEngine, type OcrEngine, ocrStatus, verifyClickWithOcr } from "../src/agent-ocr.js";
import { pickFromResult } from "../src/agent-pick.js";
import { AgentEngine, EXTENSION_ID, EXTENSION_ORIGIN, serveAgent } from "../src/agent-serve.js";
import type { PilotCatalog, PilotOperationInfo, PilotSiteCandidate } from "../src/pilot.js";
import { createPilotCatalog } from "../src/pilot-catalog.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOME = mkdtempSync(join(tmpdir(), "aa-agent-test-"));
const SAVED_HOME = process.env.API_ANYTHING_HOME;
process.env.API_ANYTHING_HOME = HOME;
after(() => {
  if (SAVED_HOME === undefined) delete process.env.API_ANYTHING_HOME;
  else process.env.API_ANYTHING_HOME = SAVED_HOME;
  rmSync(HOME, { recursive: true, force: true });
});

const PNG_1X1 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const RECT: AgentRect = { x: 100, y: 200, width: 140, height: 40 };
const AMAZON: ResolvedSite = {
  name: "amazon",
  title: "Amazon",
  baseUrl: "https://www.amazon.com",
  hosts: ["amazon.com"],
  domain: "amazon.com",
};
const FACEBOOK: ResolvedSite = {
  name: "facebook-com",
  title: "Facebook",
  baseUrl: "https://www.facebook.com",
  hosts: ["facebook.com"],
  domain: "facebook.com",
};

function el(partial: Partial<AgentElement> & { id: string; name: string; role?: string }): AgentElement {
  return {
    role: "button",
    tag: "button",
    rect: RECT,
    inViewport: true,
    ...partial,
  };
}

function item(partial: Partial<AgentItem> & { title: string }): AgentItem {
  return { text: partial.title, ...partial };
}

function page(partial: Partial<AgentPage> & { url: string }): AgentPage {
  return {
    title: "",
    text: "",
    viewport: { width: 1280, height: 800, dpr: 1 },
    elements: [],
    items: [],
    ...partial,
  };
}

const nav = (url: string, key: string): AgentHistoryEntry => ({
  type: "action",
  action: "navigate",
  key,
  ok: true,
  url: "about:blank",
  urlAfter: url,
  detail: `Open ${url}`,
});

const answer = (questionId: string, optionId: string): AgentHistoryEntry => ({
  type: "answer",
  questionId,
  optionId,
  url: "https://www.amazon.com/dp/B1",
});

describe("agent task parsing", () => {
  test("size 14 socks added to an Amazon account is an add-to-cart task", () => {
    const task = parseAgentTask("find size 14 socks and add them to my amazon account");
    assert.equal(task.action, "add_to_cart");
    assert.equal(task.site, "amazon");
    assert.equal(task.size, "14");
    assert.equal(task.query, "size 14 socks");
    assert.equal(task.wantsCheckout, undefined);
  });

  test("item after the add verb is kept when the site is named first", () => {
    const task = parseAgentTask("Go to Amazon and add size 14 socks to my cart");
    assert.equal(task.action, "add_to_cart");
    assert.equal(task.site, "amazon");
    assert.equal(task.query, "size 14 socks");
    assert.equal(task.size, "14");
  });

  test("checkout request sets wantsCheckout", () => {
    const task = parseAgentTask("add size 14 socks to my cart and go to checkout");
    assert.equal(task.action, "add_to_cart");
    assert.equal(task.wantsCheckout, true);
    assert.equal(task.query, "size 14 socks");
  });

  test("Facebook PC request keeps site, cheapest and radius", () => {
    const task = parseAgentTask("go to facebook and find the cheapest 3060 pc within 100 miles");
    assert.equal(task.action, "find");
    assert.equal(task.site, "facebook");
    assert.equal(task.query, "3060 pc");
    assert.equal(task.cheapest, true);
    assert.equal(task.withinMiles, 100);
    assert.equal(task.shoppingIntent, true);
    assert.equal(task.informational, undefined);
  });

  test("fun vacation is informational and unsited", () => {
    const task = parseAgentTask("find me a fun vacation");
    assert.equal(task.action, "find");
    assert.equal(task.site, undefined);
    assert.equal(task.query, "fun vacation");
    assert.equal(task.informational, true);
    assert.equal(task.shoppingIntent, undefined);
  });

  test("buy request keeps max price and removes filler words", () => {
    const task = parseAgentTask("go to amazon and buy a 3060 pc under $800");
    assert.equal(task.action, "buy");
    assert.equal(task.site, "amazon");
    assert.equal(task.query, "3060 pc");
    assert.equal(task.maxPrice, 800);
  });

  test("domain and URL sites are recognized", () => {
    const domain = parseAgentTask("open facebook.com and search for a 3060 pc");
    assert.equal(domain.site, "facebook.com");
    assert.equal(domain.siteUrl, "https://facebook.com");
    const url = parseAgentTask("visit https://example.test/deals and find socks");
    assert.equal(url.siteUrl, "https://example.test");
    assert.equal(url.site, "example.test");
    assert.equal(url.query, "socks");
  });

  test("a bare leading site name is a site when the catalog names it", () => {
    // Ordinary-word site names (trip, steam, apple, target) are left out of the catalog's names.
    const names = ["amazon", "Amazon", "walmart", "youtube", "YouTube", "ebay", "eBay"];
    for (const text of [
      "trip to paris",
      "steam iron",
      "trip to paris under $1500",
      "steam iron under $30",
      "steam iron price",
      "apple pie under 30 minutes",
      "target practice near me",
    ]) {
      assert.equal(parseAgentTask(text, { siteNames: names }).site, undefined, text);
    }
    const heater = parseAgentTask("amazon diesel heater", { siteNames: names });
    assert.equal(heater.site, "amazon");
    assert.equal(heater.action, "search");
    assert.equal(heater.query, "diesel heater");
    assert.equal(heater.play, undefined);
    const cheapest = parseAgentTask("amazon cheapest diesel heater", { siteNames: names });
    assert.equal(cheapest.site, "amazon");
    assert.equal(cheapest.cheapest, true);
    assert.equal(cheapest.query, "diesel heater");
    const socks = parseAgentTask("amazon size 14 socks", { siteNames: names });
    assert.equal(socks.site, "amazon");
    assert.equal(socks.size, "14");
    const budget = parseAgentTask("walmart cheapest 3060 pc under $800", { siteNames: names });
    assert.equal(budget.site, "walmart");
    assert.equal(budget.query, "3060 pc");
    assert.equal(budget.maxPrice, 800);
    const unknown = parseAgentTask("wish diesel heater", { siteNames: names });
    assert.equal(unknown.site, undefined);
    assert.equal(unknown.query, "wish diesel heater");
  });

  test("bare site, play command and find command parse into one task shape", () => {
    const siteNames = ["youtube", "YouTube", "ebay", "eBay"];
    const cookie = parseAgentTask("youtube cookie", { siteNames });
    assert.equal(cookie.site, "youtube");
    assert.equal(cookie.action, "search");
    assert.equal(cookie.query, "cookie");
    assert.equal(cookie.play, undefined);

    const cookiePlay = parseAgentTask("youtube cookie play", { siteNames });
    assert.equal(cookiePlay.site, "youtube");
    assert.equal(cookiePlay.action, "find");
    assert.equal(cookiePlay.query, "cookie");
    assert.equal(cookiePlay.play, true);

    const horses = parseAgentTask("youtube horses play", { siteNames });
    assert.equal(horses.site, "youtube");
    assert.equal(horses.query, "horses");
    assert.equal(horses.play, true);

    const cars = parseAgentTask("go to youtube and search for cars then play me a video", { siteNames });
    assert.equal(cars.site, "youtube");
    assert.equal(cars.action, "find");
    assert.equal(cars.query, "cars");
    assert.equal(cars.play, true);

    const ebayCars = parseAgentTask("ebay cars", { siteNames });
    assert.equal(ebayCars.site, "ebay");
    assert.equal(ebayCars.action, "search");
    assert.equal(ebayCars.query, "cars");
    assert.equal(ebayCars.play, undefined);

    const tahoe = parseAgentTask("ebay find a chevy tahoe", { siteNames });
    assert.equal(tahoe.site, "ebay");
    assert.equal(tahoe.action, "find");
    assert.equal(tahoe.query, "chevy tahoe");

    // A leading play/watch command works before or after the site phrase.
    const playBefore = parseAgentTask("youtube play cookie", { siteNames });
    assert.equal(playBefore.site, "youtube");
    assert.equal(playBefore.query, "cookie");
    assert.equal(playBefore.play, true);
    const playSite = parseAgentTask("play youtube cookie", { siteNames });
    assert.equal(playSite.site, "youtube");
    assert.equal(playSite.query, "cookie");
    assert.equal(playSite.play, true);
    const playAfter = parseAgentTask("play horses on youtube", { siteNames });
    assert.equal(playAfter.site, "youtube");
    assert.equal(playAfter.query, "horses");
    assert.equal(playAfter.play, true);
    const goPlay = parseAgentTask("go to youtube and play cars", { siteNames });
    assert.equal(goPlay.site, "youtube");
    assert.equal(goPlay.action, "find");
    assert.equal(goPlay.query, "cars");
    assert.equal(goPlay.play, true);
    const searchSite = parseAgentTask("search ebay for cars", { siteNames });
    assert.equal(searchSite.site, "ebay");
    assert.equal(searchSite.action, "find");
    assert.equal(searchSite.query, "cars");
    assert.equal(searchSite.play, undefined);

    // "play" inside a word is not a command, and without a named site it stays a query.
    const consoles = parseAgentTask("youtube playstation", { siteNames });
    assert.equal(consoles.query, "playstation");
    assert.equal(consoles.play, undefined);
    const replay = parseAgentTask("youtube replay horses", { siteNames });
    assert.equal(replay.query, "replay horses");
    assert.equal(replay.play, undefined);
    const catsPlay = parseAgentTask("cats play");
    assert.equal(catsPlay.site, undefined);
    assert.equal(catsPlay.query, "cats play");
    assert.equal(catsPlay.play, undefined);
  });

  test("the catalog leaves ordinary-word site names out of its bare names and includes eBay", () => {
    const catalog = createPilotCatalog();
    const names = catalog.names?.() ?? [];
    for (const keep of ["amazon", "youtube", "ebay"]) assert.ok(names.includes(keep), keep);
    for (const generic of [
      "trip",
      "steam",
      "apple",
      "target",
      "booking",
      "archive",
      "kiwi",
      "lever",
      "greenhouse",
      "commons",
      "crates",
      "workday",
      "bing",
      "guardian",
      "meetup",
    ]) {
      assert.ok(!names.includes(generic), generic);
    }
    const search = catalog.operations("ebay").find((op) => op.name === "search");
    assert.ok(search?.readOnly);
    assert.equal(search?.triggerUrl, "https://www.ebay.com/sch/i.html?_nkw={q}");
  });
});

describe("OCR label matching and verification decisions", () => {
  test("exact and noisy labels score high; different labels score low", () => {
    assert.equal(labelMatchScore("Add to Cart", "Add to Cart"), 1);
    assert.ok(labelMatchScore("Add to Cart", "Add to Cart\n$12.99") >= 0.72);
    assert.ok(labelMatchScore("Add to Cart", "AddtoCart") >= 0.7);
    assert.ok(labelMatchScore("Add to Cart", "Delete Account") < 0.35);
  });

  test("decideVerification requires crop or full-page agreement", () => {
    assert.equal(decideVerification("Add to Cart", "Add to Cart", "Add to Cart").verdict, "match");
    assert.equal(decideVerification("Add to Cart", "", "Add to Cart").verdict, "match");
    assert.equal(decideVerification("Add to Cart", "Add to Cart", "").verdict, "match");
    assert.equal(decideVerification("Add to Cart", "Add to Cart", "Delete Account").verdict, "mismatch");
    assert.equal(decideVerification("Add to Cart", "Delete Account", "Delete Account").verdict, "mismatch");
    assert.equal(decideVerification("Add to Cart", "", "").verdict, "no-text");
    assert.equal(decideVerification("", "", "").verdict, "mismatch");
  });

  test("verifyClickWithOcr uses full-page and crop OCR lines near the candidate", async () => {
    const engine: OcrEngine = {
      name: "fake-ocr",
      available: () => true,
      recognize: async () => ({
        engine: "fake-ocr",
        lines: [{ text: "Add to Cart", x: 110, y: 205, width: 100, height: 20 }],
        crops: {
          target: [{ text: "Add to Cart", x: 110, y: 205, width: 100, height: 20 }],
        },
      }),
    };
    const res = await verifyClickWithOcr({
      png: Buffer.from("not-a-real-png"),
      viewport: { width: 1280, height: 800, dpr: 1 },
      candidate: { elementId: "e1", name: "Add to Cart", rect: RECT },
      ocr: engine,
    });
    assert.equal(res.verdict, "match");
    assert.equal(res.accessibleName, "Add to Cart");
    assert.equal(res.cropOcr, "Add to Cart");
    assert.match(res.summary, /Accessibility “Add to Cart”/);
    assert.match(res.summary, /Crop OCR “Add to Cart”/);

    const badEngine: OcrEngine = {
      name: "fake-ocr",
      available: () => true,
      recognize: async () => ({
        engine: "fake-ocr",
        lines: [{ text: "Delete Account", x: 110, y: 205, width: 110, height: 20 }],
        crops: { target: [{ text: "Delete Account", x: 110, y: 205, width: 110, height: 20 }] },
      }),
    };
    const bad = await verifyClickWithOcr({
      png: Buffer.from("not-a-real-png"),
      viewport: { width: 1280, height: 800, dpr: 1 },
      candidate: { elementId: "e1", name: "Add to Cart", rect: RECT },
      ocr: badEngine,
    });
    assert.equal(bad.verdict, "mismatch");
    assert.match(bad.summary, /mismatch; click blocked/);
  });

  test("unavailable OCR is reported, never a silent pass", async () => {
    const res = await verifyClickWithOcr({
      png: Buffer.from("x"),
      candidate: { name: "Add to Cart", rect: RECT },
      ocr: createNoOcrEngine(),
    });
    assert.equal(res.verdict, "unavailable");
    assert.equal(res.engine, "none");
    assert.match(res.summary, /accessibility check only/);
    assert.equal(ocrStatus(createNoOcrEngine()).available, false);
  });
});

describe("agent planner: Amazon size 14 socks", () => {
  const task = parseAgentTask("find size 14 socks and add them to my amazon account");

  test("uses an api-anything search URL when the resolved site has one", () => {
    const resolved: ResolvedSite = { ...AMAZON, searchUrl: "https://www.amazon.com/s?k={k}", opName: "search" };
    const decision = planAgentStep({
      task,
      page: page({ url: "https://www.google.com/" }),
      history: [],
      resolved,
    });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    assert.equal(decision.action.url, "https://www.amazon.com/s?k={k}");
    assert.match(decision.action.key ?? "", /^site-search:/);
    assert.match(decision.note ?? "", /api-anything spec amazon\.search/);
  });

  test("search results with Add to Cart cards are compared before a product is opened", () => {
    const results = page({
      url: "https://www.amazon.com/s?k=size+14+socks",
      title: "Amazon.com: size 14 socks",
      items: [
        item({
          title: "Merino Wool Socks Size 14",
          href: "https://www.amazon.com/dp/B1",
          price: 12.99,
          elementId: "e1",
        }),
        item({ title: "Cotton Crew Socks Size 14", href: "https://www.amazon.com/dp/B2", price: 9.5, elementId: "e2" }),
        item({ title: "Running Socks Size 14", href: "https://www.amazon.com/dp/B3", price: 15, elementId: "e3" }),
      ],
      elements: [
        el({
          id: "e1",
          name: "Merino Wool Socks Size 14",
          role: "link",
          href: "https://www.amazon.com/dp/B1",
          context: "Merino Wool Socks Size 14 $12.99 Add to Cart",
        }),
        el({
          id: "e2",
          name: "Cotton Crew Socks Size 14",
          role: "link",
          href: "https://www.amazon.com/dp/B2",
          context: "Cotton Crew Socks Size 14 $9.50 Add to Cart",
        }),
        el({
          id: "e3",
          name: "Running Socks Size 14",
          role: "link",
          href: "https://www.amazon.com/dp/B3",
          context: "Running Socks Size 14 $15.00 Add to Cart",
        }),
        el({ id: "e4", name: "Add to Cart" }),
        el({ id: "e5", name: "Add to Cart" }),
      ],
    });
    const decision = planAgentStep({
      task,
      page: results,
      history: [nav("https://www.amazon.com/s?k=size+14+socks", "site-search:amazon:size 14 socks")],
      resolved: AMAZON,
    });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    // All three match the query; no sponsored flags, so the cheapest relevant item is first.
    assert.equal(decision.action.url, "https://www.amazon.com/dp/B2");
  });

  test("product page selects size 14, asks before Add to Cart, then clicks once", () => {
    const product = page({
      url: "https://www.amazon.com/dp/B1",
      title: "Merino Wool Socks Size 14 - Amazon.com",
      text: "Merino Wool Socks Size 14 $12.99 In Stock",
      elements: [
        el({ id: "s1", name: "Size", role: "combobox", tag: "select", options: ["Select Size", "13", "14", "15"] }),
        el({ id: "b1", name: "Add to Cart" }),
      ],
    });
    const history: AgentHistoryEntry[] = [
      nav("https://www.amazon.com/s?k=size+14+socks", "site-search:amazon:size 14 socks"),
      nav("https://www.amazon.com/dp/B1", "nav:https://www.amazon.com/dp/B1"),
    ];
    const size = planAgentStep({ task, page: product, history, resolved: AMAZON });
    assert.equal(size.type, "action");
    if (size.type !== "action") return;
    assert.equal(size.action.kind, "select");
    if (size.action.kind !== "select") return;
    assert.equal(size.action.elementId, "s1");
    assert.equal(size.action.value, "14");
    const sizeKey = size.action.key!;
    assert.match(sizeKey, /^select:/);

    const afterSize = [
      ...history,
      {
        type: "action",
        action: "select",
        key: sizeKey,
        ok: true,
        url: product.url,
        urlAfter: product.url,
        expectedName: "Size",
        detail: 'Choose "14"',
      } satisfies AgentHistoryEntry,
    ];
    const question = planAgentStep({ task, page: product, history: afterSize, resolved: AMAZON });
    assert.equal(question.type, "question");
    if (question.type !== "question") return;
    assert.equal(question.question.kind, "confirm");
    assert.equal(question.question.options[0]?.id, "confirm");
    assert.match(question.question.prompt, /Add .*Add to Cart.* to your cart\?/);

    const confirmHistory = [...afterSize, answer(question.question.id, "confirm")];
    const click = planAgentStep({ task, page: product, history: confirmHistory, resolved: AMAZON });
    assert.equal(click.type, "action");
    if (click.type !== "action") return;
    assert.equal(click.action.kind, "click");
    if (click.action.kind !== "click") return;
    assert.equal(click.action.elementId, "b1");
    assert.equal(click.action.expectedName, "Add to Cart");
    const clickKey = click.action.key!;
    assert.match(clickKey, /^click:.*:add to cart:cart$/);

    // After the click, wait once for a slow cart confirmation, then stop: never click twice.
    const afterClick = [
      ...confirmHistory,
      {
        type: "action",
        action: "click",
        key: clickKey,
        ok: true,
        url: product.url,
        urlAfter: product.url,
        expectedName: "Add to Cart",
        detail: 'Click "Add to Cart"',
        verdict: "match",
      } satisfies AgentHistoryEntry,
    ];
    const wait = planAgentStep({ task, page: product, history: afterClick, resolved: AMAZON });
    assert.equal(wait.type, "action");
    if (wait.type !== "action") return;
    assert.equal(wait.action.kind, "wait");
    const afterWait: AgentHistoryEntry[] = [
      ...afterClick,
      {
        type: "action",
        action: "wait",
        key: wait.action.key,
        ok: true,
        url: product.url,
        urlAfter: product.url,
        detail: "Wait 1200 ms",
      },
    ];
    const stop = planAgentStep({ task, page: product, history: afterWait, resolved: AMAZON });
    assert.equal(stop.type, "done");
    if (stop.type === "done") assert.match(stop.summary, /clicked the cart button once/);

    // When the page confirms, report success without clicking again.
    const confirmed = { ...product, text: "Added to cart. Subtotal (1 item) $12.99" };
    const done = planAgentStep({ task, page: confirmed, history: afterClick, resolved: AMAZON });
    assert.equal(done.type, "done");
    if (done.type === "done") {
      assert.match(done.summary, /Added to cart/);
      assert.match(done.summary, /Nothing was purchased/);
    }
  });

  test("an Amazon product URL with keywords is a detail page, not a listing", () => {
    const product = page({
      url: "https://www.amazon.com/Welldaye-Pairs-Ankle-Athletic-wa014/dp/B09P8DM9RH/ref=sr_1_11?dib=abc&dib_tag=se&keywords=size+14+socks&qid=1797754335&sr=8-11",
      title: "14 Pairs Low Cut Ankle Socks - Amazon.com",
      text: "14 Pairs Low Cut Ankle Socks $9.99 Size: 5-10 In Stock Add to Cart",
      items: [
        item({
          title: "14 Pairs Low Cut Ankle Socks",
          href: "https://www.amazon.com/product-reviews/B09P8DM9RH/ref=sspa_dk_detail_sbt",
          price: 9.99,
          elementId: "r1",
        }),
      ],
      elements: [
        el({ id: "s1", name: "Size", role: "combobox", tag: "select", options: ["5-10", "10-13"] }),
        el({ id: "b1", name: "Add to Cart" }),
        el({
          id: "r1",
          name: "14 Pairs Low Cut Ankle Socks",
          role: "link",
          tag: "a",
          href: "https://www.amazon.com/product-reviews/B09P8DM9RH/ref=sspa_dk_detail_sbt",
          context: "14 Pairs Low Cut Ankle Socks $9.99 Add to Cart",
        }),
      ],
    });
    const history = [
      nav("https://www.amazon.com/s?k=size+14+socks", "site-search:amazon:size 14 socks"),
      nav(product.url, `nav:${product.url}`),
    ];
    const decision = planAgentStep({ task, page: product, history, resolved: AMAZON });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    // Size 14 is not offered on this product page: go back instead of opening a reviews link.
    assert.equal(decision.action.kind, "back");
  });

  test("an item without the size goes back to the results page by URL", () => {
    const listingUrl = "https://www.amazon.com/s?k=size+14+socks&page=1";
    const productUrl =
      "https://www.amazon.com/Welldaye-Pairs-Ankle-Athletic-wa014/dp/B09P8DM9RH/ref=sr_1_10?dib=abc&keywords=size+14+socks&qid=1&sr=8-10";
    const product = page({
      url: productUrl,
      title: "14 Pairs Low Cut Ankle Socks - Amazon.com",
      text: "14 Pairs Low Cut Ankle Socks $7.19 Size: 10-13 In Stock Add to Cart",
      elements: [
        el({ id: "s1", name: "Size", role: "combobox", tag: "select", options: ["10-12", "10-13"] }),
        el({ id: "b1", name: "Add to Cart" }),
      ],
    });
    const history: AgentHistoryEntry[] = [
      {
        type: "action",
        action: "navigate",
        key: "site-search:amazon:size 14 socks",
        ok: true,
        url: "https://www.facebook.com/marketplace/item/1/",
        urlAfter: listingUrl,
        detail: `Open ${listingUrl}`,
      },
      {
        type: "action",
        action: "navigate",
        key: `nav:${productUrl}`,
        ok: true,
        url: listingUrl,
        urlAfter: productUrl,
        detail: `Open ${productUrl}`,
      },
    ];
    const decision = planAgentStep({ task, page: product, history, resolved: AMAZON });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    assert.equal(decision.action.url, listingUrl);
    assert.match(decision.action.key ?? "", /^back:/);
  });

  test("a pack count in the title is tried after other results", () => {
    const results = page({
      url: "https://www.amazon.com/s?k=size+14+socks",
      title: "Amazon.com : size 14 socks",
      items: [
        item({
          title: "14 Pairs Low Cut Ankle Socks",
          href: "https://www.amazon.com/dp/B0PACKS",
          price: 7.19,
          elementId: "e1",
        }),
        item({
          title: "Ankle Socks, Size Large",
          href: "https://www.amazon.com/dp/B0ANKLE",
          price: 9.99,
          elementId: "e2",
        }),
      ],
    });
    const history = [nav(results.url, "site-search:amazon:size 14 socks")];
    const decision = planAgentStep({ task, page: results, history, resolved: AMAZON });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    assert.equal(decision.action.url, "https://www.amazon.com/dp/B0ANKLE");
  });

  test("a delivery date range is not size 14", () => {
    const listingUrl = "https://www.amazon.com/s?k=size+14+socks";
    const productUrl = "https://www.amazon.com/Ankle-Socks/dp/B0DATE";
    const product = page({
      url: productUrl,
      title: "Ankle Socks - Amazon.com",
      text: "Ankle Socks $7.99 FREE delivery Dec 14-16 In Stock Add to Cart",
      elements: [el({ id: "b1", name: "Add to Cart" })],
    });
    const history: AgentHistoryEntry[] = [
      {
        type: "action",
        action: "navigate",
        key: "site-search:amazon:size 14 socks",
        ok: true,
        url: "https://www.google.com/",
        urlAfter: listingUrl,
      },
      { type: "action", action: "navigate", key: `nav:${productUrl}`, ok: true, url: listingUrl, urlAfter: productUrl },
    ];
    const decision = planAgentStep({ task, page: product, history, resolved: AMAZON });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    // No size 14 on this page: it must not ask to add it to the cart, it goes back.
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    assert.equal(decision.action.url, listingUrl);
  });

  test("a delivery date range in a card does not make it a size match", () => {
    const results = page({
      url: "https://www.amazon.com/s?k=size+14+socks",
      title: "Amazon.com : size 14 socks",
      items: [
        item({
          title: "Ankle Socks 2 Pack",
          text: "Ankle Socks 2 Pack FREE delivery Dec 14-16 $5.99",
          href: "https://www.amazon.com/dp/B0DATE",
          price: 5.99,
          elementId: "e1",
        }),
        item({
          title: "Crew Socks, Size 14",
          href: "https://www.amazon.com/dp/B0TRUE",
          price: 9.5,
          elementId: "e2",
        }),
      ],
    });
    const history = [nav(results.url, "site-search:amazon:size 14 socks")];
    const decision = planAgentStep({ task, page: results, history, resolved: AMAZON });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    assert.equal(decision.action.url, "https://www.amazon.com/dp/B0TRUE");
  });

  test("Size 14 In Stock is a size match, not inches", () => {
    const listingUrl = "https://www.amazon.com/s?k=size+14+socks";
    const productUrl = "https://www.amazon.com/Merino-Socks/dp/B0STOCK";
    const product = page({
      url: productUrl,
      title: "Merino Socks - Amazon.com",
      text: "Merino Socks $12.99 Size 14 In Stock Add to Cart",
      elements: [el({ id: "b1", name: "Add to Cart" })],
    });
    const history: AgentHistoryEntry[] = [
      {
        type: "action",
        action: "navigate",
        key: "site-search:amazon:size 14 socks",
        ok: true,
        url: "https://www.google.com/",
        urlAfter: listingUrl,
      },
      { type: "action", action: "navigate", key: `nav:${productUrl}`, ok: true, url: listingUrl, urlAfter: productUrl },
    ];
    const decision = planAgentStep({ task, page: product, history, resolved: AMAZON });
    assert.equal(decision.type, "question");
    if (decision.type !== "question") return;
    assert.equal(decision.question.kind, "confirm");
    assert.match(decision.question.prompt, /to your cart/);
  });

  test("a slash date range is not a size range", () => {
    const listingUrl = "https://www.amazon.com/s?k=size+14+socks";
    const productUrl = "https://www.amazon.com/Ankle-Socks/dp/B0SLASH";
    const product = page({
      url: productUrl,
      title: "Ankle Socks - Amazon.com",
      text: "Ankle Socks $7.99 Final sale 12/14-12/16 In Stock Add to Cart",
      elements: [el({ id: "b1", name: "Add to Cart" })],
    });
    const history: AgentHistoryEntry[] = [
      {
        type: "action",
        action: "navigate",
        key: "site-search:amazon:size 14 socks",
        ok: true,
        url: "https://www.google.com/",
        urlAfter: listingUrl,
      },
      { type: "action", action: "navigate", key: `nav:${productUrl}`, ok: true, url: listingUrl, urlAfter: productUrl },
    ];
    const decision = planAgentStep({ task, page: product, history, resolved: AMAZON });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    assert.equal(decision.action.url, listingUrl);
  });

  test("a sock size range that covers the size is chosen", () => {
    const history: AgentHistoryEntry[] = [nav("https://www.amazon.com/dp/B0RANGE", "nav:B0RANGE")];
    const selectPage = page({
      url: "https://www.amazon.com/dp/B0RANGE",
      title: "Crew Socks - Amazon.com",
      text: "Crew Socks $9.99 Size: 10-13 / 13-15 In Stock Add to Cart",
      elements: [
        el({ id: "s1", name: "Size", role: "combobox", tag: "select", options: ["Select Size", "10-13", "13-15"] }),
        el({ id: "b1", name: "Add to Cart" }),
      ],
    });
    const selected = planAgentStep({ task, page: selectPage, history, resolved: AMAZON });
    assert.equal(selected.type, "action");
    if (selected.type !== "action") return;
    assert.equal(selected.action.kind, "select");
    if (selected.action.kind !== "select") return;
    assert.equal(selected.action.value, "13-15");

    const buttonsPage = page({
      url: "https://www.amazon.com/dp/B0RANGE",
      title: "Crew Socks - Amazon.com",
      text: "Crew Socks $9.99 Size: 10-13 / 13-15 In Stock Add to Cart",
      elements: [
        el({ id: "o1", name: "10-13", role: "button", tag: "button" }),
        el({ id: "o2", name: "13-15", role: "button", tag: "button" }),
        el({ id: "b1", name: "Add to Cart" }),
      ],
    });
    const clicked = planAgentStep({ task, page: buttonsPage, history, resolved: AMAZON });
    assert.equal(clicked.type, "action");
    if (clicked.type !== "action") return;
    assert.equal(clicked.action.kind, "click");
    if (clicked.action.kind !== "click") return;
    assert.equal(clicked.action.expectedName, "13-15");
  });

  test("14 pairs is a count, not size 14", () => {
    const results = page({
      url: "https://www.amazon.com/s?k=size+14+socks",
      title: "Amazon.com: size 14 socks",
      items: [
        item({
          title: "14 Pairs Low Cut Ankle Socks",
          href: "https://www.amazon.com/dp/B0A",
          price: 8.99,
          elementId: "e1",
        }),
        item({
          title: "Cotton Crew Socks Size 14",
          href: "https://www.amazon.com/dp/B2",
          price: 12.99,
          elementId: "e2",
        }),
        item({
          title: "Merino Wool Socks Size 14-16",
          href: "https://www.amazon.com/dp/B3",
          price: 14.99,
          elementId: "e3",
        }),
      ],
    });
    const history = [nav("https://www.amazon.com/s?k=size+14+socks", "site-search:amazon:size 14 socks")];
    const decision = planAgentStep({ task, page: results, history, resolved: AMAZON });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    assert.equal(decision.action.url, "https://www.amazon.com/dp/B2");
  });

  test("tracking parameters and ref paths do not hide a product that was already opened", () => {
    const results = page({
      url: "https://www.amazon.com/s?k=size+14+socks",
      title: "Amazon.com: size 14 socks",
      items: [
        item({
          title: "Merino Wool Socks Size 14",
          href: "https://www.amazon.com/dp/B1/ref=sr_1_11?dib=new&qid=22&keywords=size+14+socks&sr=8-1",
          price: 11,
          elementId: "e1",
        }),
        item({
          title: "Cotton Crew Socks Size 14",
          href: "https://www.amazon.com/dp/B2",
          price: 12.99,
          elementId: "e2",
        }),
      ],
    });
    const history: AgentHistoryEntry[] = [
      nav(results.url, "site-search:amazon:size 14 socks"),
      nav(
        "https://www.amazon.com/dp/B1/ref=sr_1_4?dib=old&qid=11&keywords=size+14+socks",
        "nav:https://www.amazon.com/dp/B1/ref=sr_1_4?dib=old&qid=11",
      ),
    ];
    const decision = planAgentStep({ task, page: results, history, resolved: AMAZON });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    assert.equal(decision.action.url, "https://www.amazon.com/dp/B2");
  });

  test("a relative redirect link is unwrapped to the product URL", () => {
    const results = page({
      url: "https://www.amazon.com/s?k=size+14+socks",
      title: "Amazon.com: size 14 socks",
      items: [
        item({
          title: "Cotton Crew Socks Size 14",
          href: "https://www.amazon.com/sspa/click?ie=UTF8&url=%2FCotton-Crew-Socks%2Fdp%2FB2%3Fpsc%3D1%26ref_%3Dsspa",
          price: 12.99,
          elementId: "e1",
        }),
      ],
    });
    const history = [nav("https://www.amazon.com/s?k=size+14+socks", "site-search:amazon:size 14 socks")];
    const decision = planAgentStep({ task, page: results, history, resolved: AMAZON });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    assert.ok(decision.action.url.startsWith("https://www.amazon.com/Cotton-Crew-Socks/dp/B2?psc=1"));
  });

  test("an OCR mismatch blocks the cart button instead of clicking it", () => {
    const product = page({
      url: "https://www.amazon.com/dp/B1",
      title: "Merino Wool Socks Size 14 - Amazon.com",
      text: "Merino Wool Socks Size 14 $12.99 In Stock",
      elements: [el({ id: "b1", name: "Add to Cart" })],
    });
    const q = planAgentStep({
      task,
      page: product,
      history: [nav("https://www.amazon.com/dp/B1", "nav:https://www.amazon.com/dp/B1")],
      resolved: AMAZON,
    });
    assert.equal(q.type, "question");
    if (q.type !== "question") return;
    const qid = q.question.id;
    const history: AgentHistoryEntry[] = [
      nav("https://www.amazon.com/dp/B1", "nav:https://www.amazon.com/dp/B1"),
      answer(qid, "confirm"),
      {
        type: "verification",
        ok: false,
        key: "click:https://www.amazon.com/dp/b1:add to cart:cart",
        elementId: "b1",
        expectedName: "Add to Cart",
        url: product.url,
        verdict: "mismatch",
        detail: "Accessibility “Add to Cart” · OCR “Delete” · mismatch; click blocked.",
      },
    ];
    const decision = planAgentStep({ task, page: product, history, resolved: AMAZON });
    assert.equal(decision.type, "done");
    if (decision.type === "done") {
      assert.match(decision.summary, /OCR and accessibility did not agree on the Add to Cart button/);
      assert.match(decision.summary, /Nothing was added/);
    }
    assert.ok(
      !history.some((h) => h.type === "action" && h.key === "click:https://www.amazon.com/dp/b1:add to cart:cart"),
    );
  });

  test("an OCR mismatch on a size button does not loop or skip to the cart", () => {
    const product = page({
      url: "https://www.amazon.com/dp/B1",
      title: "Merino Wool Socks Size 14 - Amazon.com",
      text: "Merino Wool Socks Size 14 $12.99 In Stock",
      elements: [el({ id: "s14", name: "14", role: "button", tag: "button" }), el({ id: "b1", name: "Add to Cart" })],
    });
    const base: AgentHistoryEntry[] = [nav("https://www.amazon.com/dp/B1", "nav:https://www.amazon.com/dp/B1")];
    const first = planAgentStep({ task, page: product, history: base, resolved: AMAZON });
    assert.equal(first.type, "action");
    if (first.type !== "action") return;
    assert.equal(first.action.kind, "click");
    if (first.action.kind !== "click") return;
    assert.equal(first.action.expectedName, "14");
    const sizeKey = first.action.key!;

    const mismatch: AgentHistoryEntry = {
      type: "verification",
      ok: false,
      key: sizeKey,
      elementId: "s14",
      expectedName: "14",
      url: product.url,
      verdict: "mismatch",
      detail: "Accessibility “14” · OCR “Delete” · mismatch; click blocked.",
    };
    const afterFail = planAgentStep({ task, page: product, history: [...base, mismatch], resolved: AMAZON });
    assert.equal(afterFail.type, "action");
    if (afterFail.type !== "action") return;
    assert.equal(afterFail.action.kind, "back");
    assert.notEqual(afterFail.action.key, sizeKey);
    if (afterFail.action.key) {
      const done = planAgentStep({
        task,
        page: product,
        history: [
          ...base,
          mismatch,
          {
            type: "action",
            action: "back",
            key: afterFail.action.key,
            ok: true,
            url: product.url,
            urlAfter: product.url,
          },
        ],
        resolved: AMAZON,
      });
      assert.equal(done.type, "done");
      if (done.type === "done") assert.match(done.summary, /does not show size 14/);
    }
  });

  test("a result link ending in the size is not clicked as a size option", () => {
    const listing = page({
      url: "https://www.amazon.com/s?k=size+14+socks",
      title: "Amazon.com : size 14 socks",
      text: "Cotton Socks Size 14 $9.50",
      items: [
        item({
          title: "Cotton Socks Size 14",
          href: "https://www.amazon.com/dp/B2",
          price: 9.5,
          elementId: "r2",
        }),
      ],
      elements: [
        el({
          id: "r2",
          name: "Cotton Socks Size 14",
          role: "link",
          tag: "a",
          href: "https://www.amazon.com/dp/B2",
          context: "Cotton Socks Size 14 $9.50 Add to Cart",
        }),
        el({ id: "c2", name: "Add to Cart", role: "button", tag: "button", context: "Cotton Socks Size 14 $9.50" }),
      ],
    });
    const decision = planAgentStep({
      task,
      page: listing,
      history: [nav(listing.url, "nav:https://www.amazon.com/s?k=size+14+socks")],
      resolved: AMAZON,
    });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.ok(!(decision.action.kind === "click" && decision.action.say?.startsWith("Choosing size")));
    assert.ok(decision.action.kind === "navigate" || decision.action.kind === "click");
  });

  test("a buy task with Add to Cart asks for the cart write, not the final purchase", () => {
    const buyTask = parseAgentTask("go to amazon and buy size 14 socks");
    const product = page({
      url: "https://www.amazon.com/dp/B1",
      title: "Merino Wool Socks Size 14",
      text: "Merino Wool Socks Size 14 $12.99",
      elements: [el({ id: "b1", name: "Add to Cart" })],
    });
    const decision = planAgentStep({
      task: buyTask,
      page: product,
      history: [nav("https://www.amazon.com/dp/B1", "nav:https://www.amazon.com/dp/B1")],
      resolved: AMAZON,
    });
    assert.equal(decision.type, "question");
    if (decision.type !== "question") return;
    assert.equal(decision.question.kind, "confirm");
  });

  test("Buy Now is a final purchase step and needs explicit confirmation once", () => {
    const product = page({
      url: "https://www.amazon.com/dp/B9",
      title: "Gaming PC RTX 3060",
      text: "Gaming PC RTX 3060 $699",
      elements: [el({ id: "buy", name: "Buy Now" })],
    });
    const buyTask = parseAgentTask("go to amazon and buy a 3060 pc");
    const base: AgentHistoryEntry[] = [nav("https://www.amazon.com/dp/B9", "nav:https://www.amazon.com/dp/B9")];
    const q = planAgentStep({ task: buyTask, page: product, history: base, resolved: AMAZON });
    assert.equal(q.type, "question");
    if (q.type !== "question") return;
    assert.equal(q.question.kind, "purchase");
    const qid = q.question.id;
    const click = planAgentStep({
      task: buyTask,
      page: product,
      history: [...base, answer(qid, "confirm")],
      resolved: AMAZON,
    });
    assert.equal(click.type, "action");
    if (click.type !== "action") return;
    assert.equal(click.action.kind, "click");
    if (click.action.kind !== "click") return;
    assert.match(click.action.key ?? "", /^final:/);
    assert.equal(click.action.expectedName, "Buy Now");

    const clicked: AgentHistoryEntry[] = [
      ...base,
      answer(qid, "confirm"),
      {
        type: "action",
        action: "click",
        key: click.action.key,
        ok: true,
        url: product.url,
        urlAfter: product.url,
        expectedName: "Buy Now",
        detail: 'Click "Buy Now"',
      },
    ];
    const done = planAgentStep({
      task: buyTask,
      page: { ...product, title: "Order confirmation" },
      history: clicked,
      resolved: AMAZON,
    });
    assert.equal(done.type, "done");
    if (done.type === "done") assert.match(done.summary, /order confirmation/);
    // No new click is proposed after the final click.
    const again = planAgentStep({ task: buyTask, page: product, history: clicked, resolved: AMAZON });
    assert.equal(again.type, "done");
  });
});

describe("agent planner: pauses and checkout", () => {
  test("login page pauses and asks the user to sign in", () => {
    const p = page({
      url: "https://www.facebook.com/login/",
      title: "Log in to Facebook",
      elements: [
        el({ id: "e1", name: "Email", role: "textbox", tag: "input", type: "email" }),
        el({ id: "e2", name: "Password", role: "textbox", tag: "input", type: "password", sensitive: true }),
      ],
    });
    assert.equal(isLoginPage(p), true);
    const decision = planAgentStep({
      task: parseAgentTask("go to facebook and find a 3060 pc"),
      page: p,
      history: [],
      resolved: FACEBOOK,
    });
    assert.equal(decision.type, "question");
    if (decision.type !== "question") return;
    assert.equal(decision.question.kind, "login");
    assert.equal(decision.question.options[0]?.id, "logged-in");
  });

  test("payment field pauses without proposing any fill", () => {
    const p = page({
      url: "https://www.amazon.com/checkout/payment",
      title: "Checkout",
      elements: [
        el({
          id: "c1",
          name: "Card number",
          role: "textbox",
          tag: "input",
          type: "text",
          autocomplete: "cc-number",
          sensitive: true,
        }),
      ],
    });
    assert.equal(isPaymentPage(p), true);
    const decision = planAgentStep({
      task: parseAgentTask("buy size 14 socks on amazon"),
      page: p,
      history: [],
      resolved: AMAZON,
    });
    assert.equal(decision.type, "question");
    if (decision.type !== "question") return;
    assert.equal(decision.question.kind, "payment");
    assert.equal(decision.question.options[0]?.id, "payment-done");
  });

  test("final place-order button on a checkout page needs confirmation", () => {
    const task = parseAgentTask("add size 14 socks to my amazon cart and go to checkout");
    const p = page({
      url: "https://www.amazon.com/checkout/review",
      title: "Checkout - Review your order",
      text: "Review your order. Total $12.99",
      elements: [el({ id: "place", name: "Place your order" })],
    });
    const history: AgentHistoryEntry[] = [nav(p.url, `nav:${p.url}`)];
    const q = planAgentStep({ task, page: p, history, resolved: AMAZON });
    assert.equal(q.type, "question");
    if (q.type !== "question") return;
    assert.equal(q.question.kind, "purchase");
    const qid = q.question.id;
    // Cancel stops.
    const stopped = planAgentStep({ task, page: p, history: [...history, answer(qid, "stop")], resolved: AMAZON });
    assert.equal(stopped.type, "done");
    if (stopped.type === "done") assert.match(stopped.summary, /Stopped before purchase/);
    // Confirm sends the final click once.
    const click = planAgentStep({ task, page: p, history: [...history, answer(qid, "confirm")], resolved: AMAZON });
    assert.equal(click.type, "action");
    if (click.type !== "action") return;
    assert.equal(click.action.kind, "click");
    if (click.action.kind !== "click") return;
    assert.equal(click.action.expectedName, "Place your order");
    assert.match(click.action.key ?? "", /^final:/);
    const after = [
      ...history,
      answer(qid, "confirm"),
      {
        type: "action",
        action: "click",
        key: click.action.key,
        ok: true,
        url: p.url,
        urlAfter: p.url,
        expectedName: "Place your order",
        detail: 'Click "Place your order"',
      } satisfies AgentHistoryEntry,
    ];
    const done = planAgentStep({ task, page: p, history: after, resolved: AMAZON });
    assert.equal(done.type, "done");
    if (done.type === "done") assert.match(done.summary, /sent once/);
    // OCR mismatch on the final button means nothing was ordered.
    const mismatch = planAgentStep({
      task,
      page: p,
      history: [
        ...history,
        answer(qid, "confirm"),
        {
          type: "verification",
          ok: false,
          key: click.action.key,
          expectedName: "Place your order",
          url: p.url,
          verdict: "mismatch",
          detail: "mismatch",
        },
      ],
      resolved: AMAZON,
    });
    assert.equal(mismatch.type, "done");
    if (mismatch.type === "done") assert.match(mismatch.summary, /Nothing was ordered/);
  });

  test("a payment-method banner on a search page does not pause as a payment page", () => {
    const task = parseAgentTask("go to amazon and find size 14 socks");
    const search = page({
      url: "https://www.amazon.com/s?k=size+14+socks",
      title: "Amazon.com : size 14 socks",
      text: "Your Prime benefits are suspended. Add a valid payment method to regain access. Results for size 14 socks $9.50",
      elements: [
        el({ id: "q", name: "Search", role: "searchbox", tag: "input", type: "search", filled: false }),
        el({ id: "gift", name: "Gift Cards", role: "link", tag: "a", href: "https://www.amazon.com/gift-cards" }),
        el({ id: "pay", name: "Payment options", role: "link", tag: "a", href: "https://www.amazon.com/payment" }),
      ],
    });
    assert.equal(isPaymentPage(search), false);
    const decision = planAgentStep({
      task,
      page: search,
      history: [nav(search.url, "nav:https://www.amazon.com/s?k=size+14+socks")],
      resolved: AMAZON,
    });
    assert.ok(!(decision.type === "question" && decision.question.kind === "payment"));
  });

  test("an Amazon bot-check page pauses and asks the user to clear it", () => {
    const p = page({
      url: "https://www.amazon.com/checkpoint/continue?token=abc",
      title: "Amazon.com",
      text: `${Array.from({ length: 300 }, (_, i) => `skip link ${i}`).join(" ")} Check the box to continue. I am human`,
    });
    assert.equal(isSecurityCheck(p), true);
    const decision = planAgentStep({
      task: parseAgentTask("go to amazon and find size 14 socks"),
      page: p,
      history: [nav(p.url, `nav:${p.url}`)],
      resolved: AMAZON,
    });
    assert.equal(decision.type, "question");
    if (decision.type !== "question") return;
    assert.equal(decision.question.kind, "choice");
    assert.match(decision.question.prompt, /security check/i);
  });

  test("consent banner is dismissed before shopping steps", () => {
    const p = page({
      url: "https://www.facebook.com/",
      title: "Facebook",
      text: "Allow the use of cookies from Facebook on this browser?",
      elements: [
        el({ id: "c", name: "Decline optional cookies" }),
        el({ id: "log", name: "Log In", role: "link", href: "https://www.facebook.com/login" }),
      ],
    });
    const decision = planAgentStep({
      task: parseAgentTask("go to facebook and find a 3060 pc"),
      page: p,
      history: [nav(p.url, "site:https://www.facebook.com")],
      resolved: FACEBOOK,
    });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "click");
    if (decision.action.kind !== "click") return;
    assert.equal(decision.action.elementId, "c");
  });
});

describe("agent planner: Facebook 3060 PC within 100 miles", () => {
  const task = parseAgentTask("go to facebook and find the cheapest 3060 pc within 100 miles");

  test("starts at the resolved Facebook site", () => {
    const decision = planAgentStep({
      task,
      page: page({ url: "https://www.google.com/" }),
      history: [],
      resolved: FACEBOOK,
    });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    assert.equal(decision.action.url, "https://www.facebook.com");
  });

  test("filters by 100 miles, ignores sponsored, and opens the cheapest", () => {
    const results = page({
      url: "https://www.facebook.com/marketplace/search/?query=3060%20pc",
      title: "Marketplace",
      items: [
        item({
          title: "RTX 3060 Gaming PC",
          href: "https://www.facebook.com/marketplace/item/1",
          price: 650,
          distanceMiles: 30,
          elementId: "e1",
        }),
        item({
          title: "RTX 3060 PC far away",
          href: "https://www.facebook.com/marketplace/item/2",
          price: 450,
          distanceMiles: 130,
          elementId: "e2",
        }),
        item({
          title: "3060 PC budget build",
          href: "https://www.facebook.com/marketplace/item/3",
          price: 520,
          distanceMiles: 80,
          elementId: "e3",
        }),
        item({
          title: "Sponsored 3060 PC",
          href: "https://www.facebook.com/marketplace/item/4",
          price: 300,
          distanceMiles: 20,
          sponsored: true,
          elementId: "e4",
        }),
      ],
      elements: [
        el({ id: "e1", name: "RTX 3060 Gaming PC", role: "link", href: "https://www.facebook.com/marketplace/item/1" }),
      ],
    });
    const history = [nav("https://www.facebook.com", "site:https://www.facebook.com")];
    const decision = planAgentStep({ task, page: results, history, resolved: FACEBOOK });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    assert.equal(decision.action.url, "https://www.facebook.com/marketplace/item/3");
  });

  test("a result with a javascript link is clicked by element instead of navigated", () => {
    const results = page({
      url: "https://www.facebook.com/marketplace/search/?query=3060%20pc",
      title: "Marketplace",
      items: [
        item({
          title: "RTX 3060 Gaming PC",
          href: "javascript:void(0)",
          price: 600,
          distanceMiles: 20,
          elementId: "e9",
        }),
      ],
      elements: [
        el({
          id: "e9",
          name: "RTX 3060 Gaming PC",
          role: "link",
          href: "javascript:void(0)",
          context: "RTX 3060 Gaming PC $600 · 20 miles",
        }),
      ],
    });
    const history = [nav("https://www.facebook.com", "site:https://www.facebook.com")];
    const decision = planAgentStep({ task, page: results, history, resolved: FACEBOOK });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "click");
    if (decision.action.kind !== "click") return;
    assert.equal(decision.action.elementId, "e9");
  });

  test("opens the chosen listing and reports price and distance", () => {
    const listing = page({
      url: "https://www.facebook.com/marketplace/item/3",
      title: "RTX 3060 Gaming PC - Marketplace",
      text: "RTX 3060 Gaming PC $520 · 80 miles away · Los Angeles, CA",
    });
    const history = [
      nav("https://www.facebook.com", "site:https://www.facebook.com"),
      nav(listing.url, `nav:${listing.url}`),
    ];
    const decision = planAgentStep({ task, page: listing, history, resolved: FACEBOOK });
    assert.equal(decision.type, "done");
    if (decision.type !== "done") return;
    assert.match(decision.summary, /RTX 3060 Gaming PC/);
    assert.match(decision.summary, /\$520/);
    assert.match(decision.summary, /80 miles/);
  });

  test("an opened listing does not type in the site search box before it reports the match", () => {
    const listing = page({
      url: "https://www.facebook.com/marketplace/item/1572160601591959/?ref=search&tracking=browse_serp%3Aa749",
      title: "(7) Marketplace - RTX 3060 Gaming PC | i5 | 16GB RAM | 4TB | Facebook",
      text: "Marketplace RTX 3060 Gaming PC | i5 | 16GB RAM | 4TB $525 Xenia, OH · 12 miles away",
      elements: [
        el({ id: "s1", name: "Search Marketplace", role: "searchbox", tag: "input", type: "search", filled: true }),
        el({ id: "s2", name: "Search", role: "button", tag: "button" }),
      ],
    });
    const history = [
      nav("https://www.facebook.com/", "site:https://www.facebook.com"),
      nav("https://www.facebook.com/marketplace/category/search/?query=pc-rtx-3060", "nav:category"),
      nav(listing.url, `nav:${listing.url}`),
    ];
    const decision = planAgentStep({ task, page: listing, history, resolved: FACEBOOK });
    assert.equal(decision.type, "done");
    if (decision.type !== "done") return;
    assert.match(decision.summary, /^Opened “Marketplace - RTX 3060 Gaming PC/);
    assert.match(decision.summary, /\$525/);
    assert.match(decision.summary, /12 miles/);
    assert.doesNotMatch(decision.summary, /\(7\)/);
  });

  test("a Marketplace search page opens the cheapest matching item instead of reporting the page", () => {
    const market = page({
      url: "https://www.facebook.com/marketplace/category/search/?query=pc-rtx-3060",
      title: "Facebook",
      text: "Dayton · 12 mi Marketplace listings RTX 3060 Gaming PC $525 Xenia, OH",
      items: [
        item({
          title: "RTX 3060ti Gaming PC",
          href: "https://www.facebook.com/marketplace/item/11/?ref=search",
          price: 750,
          elementId: "e1",
        }),
        item({
          title: "RTX 3060 Gaming PC | i5 | 16GB RAM",
          href: "https://www.facebook.com/marketplace/item/12/?ref=search",
          price: 525,
          elementId: "e2",
        }),
        item({
          title: "Gaming pc",
          href: "https://www.facebook.com/marketplace/item/13/?ref=search",
          price: 500,
          elementId: "e3",
        }),
        item({
          title: "Gaming PC RTX 3070",
          href: "https://www.facebook.com/marketplace/item/14/?ref=search",
          price: 600,
          elementId: "e4",
        }),
      ],
    });
    const history = [nav(market.url, `nav:${market.url}`)];
    const decision = planAgentStep({ task, page: market, history, resolved: FACEBOOK });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    // "Gaming pc" does not mention 3060, so the cheapest full match wins over cheaper partial matches.
    assert.equal(decision.action.url, "https://www.facebook.com/marketplace/item/12/?ref=search");
  });

  test("a named-site task started on a Google results tab still opens the site when no site result is on it", () => {
    const google = page({
      url: "https://www.google.com/search?q=weather",
      title: "weather - Google Search",
      elements: [
        el({
          id: "g1",
          name: "Weather forecast - Weather.com",
          role: "link",
          tag: "a",
          href: "https://weather.com/",
          context: "Local weather forecast",
        }),
      ],
    });
    const decision = planAgentStep({ task, page: google, history: [], resolved: FACEBOOK });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    assert.equal(decision.action.url, "https://www.facebook.com");
  });

  test("after a site search through Google, opens the top site result and not the site home", () => {
    const google = page({
      url: "https://www.google.com/search?q=site%3Afacebook.com+3060+PC",
      title: "site:facebook.com 3060 PC - Google Search",
      elements: [
        el({
          id: "g1",
          name: "Facebook",
          role: "link",
          tag: "a",
          href: "https://www.facebook.com/",
          context: "https://www.facebook.com",
        }),
        el({
          id: "g2",
          name: "New and used Pc-rtx-3060 for sale - Marketplace",
          role: "link",
          tag: "a",
          href: "https://www.facebook.com/marketplace/category/search/?query=pc-rtx-3060",
          context:
            "New and used Pc-rtx-3060 for sale - Marketplace Facebook Custom Gaming PC – ASUS TUF RTX 3060 12GB New Price drop $450",
        }),
        el({
          id: "g3",
          name: 'Search results for "8gb-gpu-3060" - Marketplace',
          role: "link",
          tag: "a",
          href: "https://www.facebook.com/marketplace/category/search/?query=8gb-gpu-3060",
          context: 'Search results for "8gb-gpu-3060" - Marketplace Facebook Starter 3060 PC $750',
        }),
      ],
    });
    const home = "https://www.facebook.com/";
    const history: AgentHistoryEntry[] = [
      {
        type: "action",
        action: "fill",
        key: "fill-search:www.facebook.com:home:3060 PC",
        ok: true,
        url: home,
        urlAfter: home,
      },
      {
        type: "action",
        action: "wait",
        key: "wait:after-fill:www.facebook.com:home",
        ok: true,
        url: home,
        urlAfter: home,
      },
      nav(google.url, "xray:facebook.com:3060 pc"),
    ];
    const decision = planAgentStep({ task, page: google, history, resolved: FACEBOOK });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    assert.equal(decision.action.url, "https://www.facebook.com/marketplace/category/search/?query=pc-rtx-3060");
  });

  test("a site root link and a card's Add to Cart button are not treated as results", () => {
    const market = page({
      url: "https://www.facebook.com/marketplace/category/search/?query=pc-rtx-3060",
      title: "Facebook",
      items: [
        item({
          title: "Facebook 3060 PC",
          text: "3060 PC $100",
          href: "https://www.facebook.com/",
          price: 100,
          elementId: "logo",
        }),
        item({
          title: "RTX 3060 Gaming PC",
          href: "https://www.facebook.com/marketplace/item/12/",
          price: 525,
          elementId: "e2",
        }),
      ],
      elements: [
        el({
          id: "logo",
          name: "Facebook",
          role: "link",
          tag: "a",
          href: "https://www.facebook.com/",
          context: "Facebook 3060 PC $100",
        }),
        el({ id: "cart", name: "Add to Cart", role: "button", context: "RTX 3060 Gaming PC $500" }),
        el({
          id: "e2",
          name: "RTX 3060 Gaming PC",
          role: "link",
          tag: "a",
          href: "https://www.facebook.com/marketplace/item/12/",
          context: "RTX 3060 Gaming PC $525",
        }),
      ],
    });
    const history = [nav(market.url, `nav:${market.url}`)];
    const decision = planAgentStep({ task, page: market, history, resolved: FACEBOOK });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    assert.equal(decision.action.url, "https://www.facebook.com/marketplace/item/12/");
  });

  test("an opened Marketplace item reports the item and does not jump to related listings", () => {
    const listing = page({
      url: "https://www.facebook.com/marketplace/item/12/?ref=search",
      title: "RTX 3060 Gaming PC | i5 | 16GB RAM | 4TB - Marketplace",
      text: "RTX 3060 Gaming PC | i5 | 16GB RAM | 4TB $525 Xenia, OH · 24 miles away",
      items: [
        item({
          title: "RTX 3060 Gaming PC cheap",
          href: "https://www.facebook.com/marketplace/item/99/",
          price: 400,
          elementId: "e9",
        }),
      ],
    });
    const history = [
      nav("https://www.facebook.com/marketplace/category/search/?query=pc-rtx-3060", "nav:search"),
      nav(listing.url, `nav:${listing.url}`),
    ];
    const decision = planAgentStep({ task, page: listing, history, resolved: FACEBOOK });
    assert.equal(decision.type, "done");
    if (decision.type !== "done") return;
    assert.match(decision.summary, /\$525/);
    assert.match(decision.summary, /24 miles/);
  });

  test("a page without a distance gets a clear warning", () => {
    const listing = page({
      url: "https://www.facebook.com/marketplace/item/3",
      title: "RTX 3060 Gaming PC - Marketplace",
      text: "RTX 3060 Gaming PC $520 · Los Angeles, CA",
    });
    const decision = planAgentStep({
      task,
      page: listing,
      history: [nav(listing.url, `nav:${listing.url}`)],
      resolved: FACEBOOK,
    });
    assert.equal(decision.type, "done");
    if (decision.type === "done") assert.match(decision.summary, /does not show a distance/);
  });
});

describe("agent planner: informational search", () => {
  const task = parseAgentTask("find me a fun vacation");

  test("searches Google, asks which result to open, then opens it", () => {
    const start = page({ url: "https://example.com/" });
    const search = planAgentStep({ task, page: start, history: [] });
    assert.equal(search.type, "action");
    if (search.type !== "action") return;
    assert.equal(search.action.kind, "navigate");
    if (search.action.kind !== "navigate") return;
    assert.equal(search.action.url, "https://www.google.com/search?q=fun%20vacation");

    const google = page({
      url: "https://www.google.com/search?q=fun+vacation",
      title: "fun vacation - Google Search",
      elements: [
        el({
          id: "g1",
          name: "25 Fun Vacation Ideas for 2027",
          role: "link",
          href: "https://travel.example/fun-vacations",
          context: "25 Fun Vacation Ideas for 2027 travel.example",
        }),
        el({
          id: "g2",
          name: "Cheap beach vacations",
          role: "link",
          href: "https://other.example/beach",
          context: "Cheap beach vacations other.example",
        }),
        el({
          id: "g3",
          name: "Sign in",
          role: "link",
          href: "https://accounts.google.com/ServiceLogin",
          context: "Sign in",
        }),
      ],
    });
    const history = [nav(google.url, "search:fun vacation")];
    const question = planAgentStep({ task, page: google, history });
    assert.equal(question.type, "question");
    if (question.type !== "question") return;
    assert.equal(question.question.kind, "choice");
    assert.ok(question.question.options.some((o) => o.id === "result-1"));
    assert.ok(question.question.options.some((o) => o.id === "stop"));
    const qid = question.question.id;

    const open = planAgentStep({ task, page: google, history: [...history, answer(qid, "result-1")] });
    assert.equal(open.type, "action");
    if (open.type !== "action") return;
    assert.equal(open.action.kind, "navigate");
    if (open.action.kind !== "navigate") return;
    assert.equal(open.action.url, "https://travel.example/fun-vacations");

    // The opened article reports done even when its title does not repeat the search words.
    const article = page({
      url: "https://travel.example/fun-vacations",
      title: "Top Escapes",
      text: "Pack your bags for a week away.",
    });
    const done = planAgentStep({
      task,
      page: article,
      history: [...history, answer(qid, "result-1"), nav(article.url, `nav:${article.url}`)],
    });
    assert.equal(done.type, "done");
    if (done.type === "done") assert.match(done.summary, /Top Escapes/);
  });

  test("a search form is filled when no results could be read", () => {
    const google = page({
      url: "https://www.google.com/search?q=fun+vacation",
      title: "Google",
      elements: [el({ id: "q", name: "Search", role: "searchbox", tag: "input", type: "search", filled: false })],
    });
    const decision = planAgentStep({ task, page: google, history: [nav(google.url, "search:fun vacation")] });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "fill");
    if (decision.action.kind !== "fill") return;
    assert.equal(decision.action.elementId, "q");
    assert.equal(decision.action.text, "fun vacation");
    assert.equal(decision.action.submit, true);
  });
});

describe("extension manifest and server", () => {
  test("manifest key gives the fixed extension ID the server pairs with", () => {
    const manifestPath = join(ROOT, "extension", "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      key: string;
      manifest_version: number;
      side_panel: { default_path: string };
      content_scripts: { js: string[] }[];
    };
    assert.equal(manifest.manifest_version, 3);
    const hash = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex").slice(0, 32);
    const id = [...hash].map((c) => String.fromCharCode(97 + Number.parseInt(c, 16))).join("");
    assert.equal(id, EXTENSION_ID);
    assert.equal(id, "nbhbcnjgkopbjbdcengeljinjeggoecp");
    assert.equal(EXTENSION_ORIGIN, `chrome-extension://${id}`);
    for (const rel of [
      "extension/background.js",
      "extension/content.js",
      "extension/sidepanel.html",
      "extension/sidepanel.css",
      "extension/sidepanel.js",
      "extension/mic.html",
      "extension/mic.css",
      "extension/mic.js",
      "extension/icons/icon16.png",
      "extension/icons/icon32.png",
      "extension/icons/icon48.png",
      "extension/icons/icon128.png",
    ]) {
      assert.equal(existsSync(join(ROOT, rel)), true, `${rel} exists`);
    }
    const panel = readFileSync(join(ROOT, "extension", "sidepanel.html"), "utf8");
    assert.match(panel, /id="voice-toggle"/);
    assert.match(panel, /id="stop-button"/);
    assert.match(panel, /id="task-input"/);
    const panelScript = readFileSync(join(ROOT, "extension", "sidepanel.js"), "utf8");
    assert.match(panelScript, /openMicPermissionWindow/);
    assert.match(panelScript, /mic\.html/);
    assert.match(panelScript, /AA_MIC_GRANTED/);
    assert.match(panelScript, /AA_REVEAL/);
    const micPage = readFileSync(join(ROOT, "extension", "mic.js"), "utf8");
    assert.match(micPage, /getUserMedia\(\{ audio: true \}\)/);
    const content = readFileSync(join(ROOT, "extension", "content.js"), "utf8");
    assert.match(content, /I will not type into a password or payment field/);
    assert.match(content, /isSensitiveField/);
    assert.match(content, /AA_REVEAL/);
    assert.match(content, /scrollIntoView\(\{ block: "center"/);
  });

  test("AgentEngine resolves a site through the catalog and plans a navigation", async () => {
    const catalog: PilotCatalog = {
      lookup: async (): Promise<PilotSiteCandidate[]> => [
        { site: "amazon", title: "Amazon", baseUrl: "https://www.amazon.com", hosts: ["amazon.com"] },
      ],
      operations: (): PilotOperationInfo[] => [],
    } as unknown as PilotCatalog;
    const engine = new AgentEngine({ catalog, ocr: createNoOcrEngine() });
    const res = await engine.plan(
      "go to amazon and add size 14 socks to my cart",
      page({ url: "https://www.google.com/" }),
      [],
    );
    assert.equal(res.task.site, "amazon");
    assert.equal(res.task.action, "add_to_cart");
    assert.equal(res.decision.type, "action");
    if (res.decision.type === "action") {
      assert.equal(res.decision.action.kind, "navigate");
      if (res.decision.action.kind === "navigate") assert.equal(res.decision.action.url, "https://www.amazon.com");
    }
  });

  test("server pairs only with the extension origin and requires the token", async () => {
    const engine = new AgentEngine({
      catalog: { lookup: async () => [], operations: () => [] } as unknown as PilotCatalog,
      ocr: createNoOcrEngine(),
    });
    const served = await serveAgent({ port: 0, engine, log: () => {} });
    const base = served.url;
    try {
      // Help page is public and names the extension folder.
      const help = await fetch(`${base}/extension`);
      assert.equal(help.status, 200);
      const html = await help.text();
      assert.match(html, /api-anything Browser Operator/);
      assert.match(html, new RegExp(served.extensionPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").slice(-20)));
      assert.equal(help.headers.get("x-frame-options"), "DENY");

      // Pairing requires the exact extension origin.
      const pairNoOrigin = await fetch(`${base}/api/pair`, { method: "POST", body: "{}" });
      assert.equal(pairNoOrigin.status, 403);
      const pairWrong = await fetch(`${base}/api/pair`, {
        method: "POST",
        headers: { origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
        body: "{}",
      });
      assert.equal(pairWrong.status, 403);
      const preflight = await fetch(`${base}/api/agent/plan`, {
        method: "OPTIONS",
        headers: { origin: EXTENSION_ORIGIN, "access-control-request-method": "POST" },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), EXTENSION_ORIGIN);
      const pair = await fetch(`${base}/api/pair`, {
        method: "POST",
        headers: { origin: EXTENSION_ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ client: "api-anything-browser-operator" }),
      });
      assert.equal(pair.status, 200);
      assert.equal(pair.headers.get("access-control-allow-origin"), EXTENSION_ORIGIN);
      const paired = (await pair.json()) as { ok: boolean; token: string; ocr: { available: boolean } };
      assert.equal(paired.ok, true);
      assert.ok(paired.token.length >= 24);
      assert.equal(paired.ocr.available, false);

      // Every /api/agent route requires the bearer token.
      const noToken = await fetch(`${base}/api/agent/health`);
      assert.equal(noToken.status, 401);
      const wrongToken = await fetch(`${base}/api/agent/health`, { headers: { authorization: "Bearer nope" } });
      assert.equal(wrongToken.status, 401);
      const health = await fetch(`${base}/api/agent/health`, {
        headers: { authorization: `Bearer ${paired.token}`, origin: EXTENSION_ORIGIN },
      });
      assert.equal(health.status, 200);
      const healthJson = (await health.json()) as { ok: boolean; paired: boolean; extensionPath: string };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.paired, true);
      assert.equal(healthJson.extensionPath, served.extensionPath);

      // A plan call works with the token.
      const plan = await fetch(`${base}/api/agent/plan`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${paired.token}`,
          origin: EXTENSION_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          task: "find me a fun vacation",
          page: page({ url: "https://example.com/" }),
          history: [],
        }),
      });
      assert.equal(plan.status, 200);
      const planned = (await plan.json()) as {
        ok: boolean;
        decision: { type: string; action?: { kind: string; url?: string } };
      };
      assert.equal(planned.ok, true);
      assert.equal(planned.decision.type, "action");
      assert.equal(planned.decision.action?.kind, "navigate");
      assert.equal(planned.decision.action?.url, "https://www.google.com/search?q=fun%20vacation");

      // Verify returns an explicit unavailable verdict instead of a silent pass.
      const verify = await fetch(`${base}/api/agent/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${paired.token}`,
          origin: EXTENSION_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          screenshot: PNG_1X1,
          viewport: { width: 1, height: 1, dpr: 1 },
          candidate: { name: "Add to Cart", rect: RECT },
        }),
      });
      assert.equal(verify.status, 200);
      const verified = (await verify.json()) as { ok: boolean; verification: { verdict: string; summary: string } };
      assert.equal(verified.ok, true);
      assert.equal(verified.verification.verdict, "unavailable");
      assert.match(verified.verification.summary, /accessibility check only/);

      // Bad verify input is refused clearly.
      const badVerify = await fetch(`${base}/api/agent/verify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${paired.token}`,
          origin: EXTENSION_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ screenshot: "data:image/jpeg;base64,AAAA", candidate: { name: "x", rect: RECT } }),
      });
      assert.equal(badVerify.status, 400);

      // Stop accepts the token; bad plan input is refused.
      const stop = await fetch(`${base}/api/agent/stop`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${paired.token}`,
          origin: EXTENSION_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ reason: "test" }),
      });
      assert.equal(stop.status, 200);
      const badPlan = await fetch(`${base}/api/agent/plan`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${paired.token}`,
          origin: EXTENSION_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ task: "x", page: { url: "chrome://extensions" }, history: [] }),
      });
      assert.equal(badPlan.status, 400);
    } finally {
      await served.close();
    }
  });

  test("server refuses a foreign Host header", async () => {
    const served = await serveAgent({
      port: 0,
      engine: new AgentEngine({ ocr: createNoOcrEngine() }),
      log: () => {},
    });
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: served.port,
            path: "/extension",
            method: "GET",
            headers: { host: "evil.example" },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(status, 403);
    } finally {
      await served.close();
    }
  });
});

describe("agent pick from an api-anything result", () => {
  const opts = { baseUrl: "https://www.amazon.com", hosts: ["amazon.com"], opName: "search" };

  test("picks the cheapest phrase-matching item and skips other hosts", () => {
    const task = parseAgentTask("find the cheapest diesel heater on amazon");
    const pick = pickFromResult(
      [
        {
          asin: "B1",
          title: "Engine Block Heater for 1995-2003 F250 F350 F450 7.3L V8 Diesel",
          price: "$52.99",
          url: "https://www.amazon.com/Engine-Block-Heater/dp/B1/ref=sr_1_7",
        },
        {
          asin: "B2",
          title: "VEVOR Diesel Heater 12V 5L Fuel Tank, 8KW, Basic, Orange",
          price: "$76.25",
          url: "https://www.amazon.com/VEVOR-Diesel-Heater/dp/B2/ref=sr_1_4",
        },
        {
          asin: "B3",
          title: "VEVOR 8KW Diesel Heater with Bluetooth App Control",
          price: "$90.90",
          url: "https://www.amazon.com/VEVOR-8KW-Heater/dp/B3",
        },
        {
          asin: "B4",
          title: "Diesel Heater on another site",
          price: "$10.00",
          url: "https://evil.example/diesel-heater",
        },
      ],
      task,
      opts,
    );
    assert.equal(pick?.url, "https://www.amazon.com/VEVOR-Diesel-Heater/dp/B2/ref=sr_1_4");
    assert.equal(pick?.price, 76.25);
    assert.equal(pick?.currency, "USD");
    assert.equal(pick?.op, "search");
  });

  test("reads nested lists and relative links, and drops root or script links", () => {
    const task = parseAgentTask("find merino socks on amazon");
    const pick = pickFromResult(
      {
        results: {
          items: [
            { name: "Merino Socks", href: "/" },
            { name: "Merino Socks", href: "javascript:void(0)" },
            { name: "Merino Socks", href: "/dp/B1" },
          ],
        },
      },
      task,
      opts,
    );
    assert.equal(pick?.url, "https://www.amazon.com/dp/B1");
    assert.equal(pick?.price, undefined);
  });

  test("prefers a size label over a same-number pack count and respects a budget", () => {
    const task = parseAgentTask("find size 14 socks under $20 on amazon");
    assert.equal(task.maxPrice, 20);
    assert.equal(task.size, "14");
    const pick = pickFromResult(
      [
        { title: "14 Pairs Mens Ankle Socks", price: "$7.19", url: "https://www.amazon.com/dp/B1" },
        { title: "Merino Wool Socks Size 14", price: "$29.99", url: "https://www.amazon.com/dp/B3" },
        { title: "Cotton Crew Socks Size 14", price: "$9.50", url: "https://www.amazon.com/dp/B2" },
      ],
      task,
      opts,
    );
    assert.equal(pick?.url, "https://www.amazon.com/dp/B2");
  });

  test("fills an item URL from an id when the answer has no link (YouTube watch URL)", () => {
    const task = parseAgentTask("youtube horses play", { siteNames: ["youtube"] });
    const youtubeOpts = {
      baseUrl: "https://www.youtube.com",
      hosts: ["youtube.com"],
      opName: "search",
      details: [{ template: "https://www.youtube.com/watch?v={videoId}", param: "videoId" }],
    };
    const pick = pickFromResult(
      [
        { id: "abc_123-XYZ", title: "Horse Riding in the Mountains", channel: "Trail Rider", views: "1.2M views" },
        { id: "no spaces allowed", title: "Horse Care Basics", channel: "Farm", views: "10K views" },
        { id: "other999", title: "Cooking Pasta", channel: "Chef", views: "3M views" },
      ],
      task,
      youtubeOpts,
    );
    assert.equal(pick?.url, "https://www.youtube.com/watch?v=abc_123-XYZ");
    assert.equal(pick?.title, "Horse Riding in the Mountains");
    assert.equal(pick?.op, "search");
    // A link from the answer still wins over the template; a channel name is not an id.
    const linked = pickFromResult(
      [{ id: "ignored1", title: "Horse Riding", url: "https://www.youtube.com/watch?v=linked1" }],
      task,
      youtubeOpts,
    );
    assert.equal(linked?.url, "https://www.youtube.com/watch?v=linked1");
    assert.equal(pickFromResult([{ title: "Horse Riding", channel: "Trail Rider" }], task, youtubeOpts), undefined);
  });
});

describe("agent planner: direct jump to the api-anything pick", () => {
  const searchUrl = "https://www.amazon.com/s?k=diesel+heater&page=1";
  const pick = {
    url: "https://www.amazon.com/VEVOR-Diesel-Heater/dp/B2",
    title: "VEVOR Diesel Heater 12V 5L Fuel Tank, 8KW, Basic, Orange",
    price: 76.25,
    currency: "USD",
    op: "search",
  };
  const task = parseAgentTask("find the cheapest diesel heater on amazon");
  const resolved: ResolvedSite = { ...AMAZON, searchUrl, opName: "search", pick };

  test("opens the picked item from another page instead of the results page", () => {
    const decision = planAgentStep({
      task,
      page: page({ url: "https://www.google.com/" }),
      history: [],
      resolved,
    });
    assert.equal(decision.type, "action");
    if (decision.type !== "action" || decision.action.kind !== "navigate") return assert.fail("expected a navigate");
    assert.equal(decision.action.url, pick.url);
    assert.equal(decision.action.key, "site-pick:amazon:diesel heater");
    assert.match(decision.note ?? "", /api-anything amazon\.search found “VEVOR Diesel Heater/);
    assert.match(decision.note ?? "", /\$76\.25\. Opening it directly\./);
  });

  test("opens the picked item from the site's home page, but not from an open item page", () => {
    const home = planAgentStep({
      task,
      page: page({ url: "https://www.amazon.com/" }),
      history: [],
      resolved,
    });
    assert.equal(home.type, "action");
    if (home.type === "action" && home.action.kind === "navigate") assert.equal(home.action.url, pick.url);
    else assert.fail("expected a navigate to the pick");

    const product = planAgentStep({
      task,
      page: page({
        url: "https://www.amazon.com/Some-Other-Heater/dp/B9",
        title: "Some Other Diesel Heater - Amazon.com",
        text: "Some Other Diesel Heater $88.00",
      }),
      history: [],
      resolved,
    });
    assert.equal(product.type, "done");
  });

  test("falls back to the site's search URL when the pick was already tried and did not open", () => {
    const decision = planAgentStep({
      task,
      page: page({ url: "https://www.google.com/" }),
      history: [nav("https://www.google.com/", "site-pick:amazon:diesel heater")],
      resolved,
    });
    assert.equal(decision.type, "action");
    if (decision.type !== "action" || decision.action.kind !== "navigate") return assert.fail("expected a navigate");
    assert.equal(decision.action.url, searchUrl);
    assert.equal(decision.action.key, "site-search:amazon:diesel heater");
  });

  test("does not use the pick for an open task", () => {
    const decision = planAgentStep({
      task: parseAgentTask("go to amazon"),
      page: page({ url: "https://www.google.com/" }),
      history: [],
      resolved,
    });
    assert.equal(decision.type, "action");
    if (decision.type === "action" && decision.action.kind === "navigate") {
      assert.equal(decision.action.url, "https://www.amazon.com");
    } else {
      assert.fail("expected a navigate to the site");
    }
  });

  test("keeps a bare leading site name as a site only when it is a known site", () => {
    const names = ["amazon", "Amazon"];
    const known = parseAgentTask("amazon diesel heater", { siteNames: names });
    assert.equal(known.site, "amazon");
    assert.equal(known.query, "diesel heater");
    const unknown = parseAgentTask("ebay diesel heater", { siteNames: names });
    assert.equal(unknown.site, undefined);
    assert.equal(unknown.query, "ebay diesel heater");
    assert.equal(parseAgentTask("amazon", { siteNames: names }).site, undefined);
  });

  test("keeps a page reached by the pick as the item page on any URL path", () => {
    const shop: ResolvedSite = {
      name: "example.test",
      title: "Example Shop",
      baseUrl: "https://www.example.test",
      hosts: ["example.test"],
      domain: "example.test",
      opName: "search",
      pick: {
        url: "https://www.example.test/deal/42?utm_source=test",
        title: "Diesel Heater 8KW 12V",
        price: 89,
        currency: "USD",
        op: "search",
      },
    };
    const itemTask = parseAgentTask("find the cheapest diesel heater on example.test");
    const landedUrl = "https://www.example.test/item-page/42";
    const landed = page({
      url: landedUrl,
      title: "Diesel Heater 8KW 12V",
      text: "Diesel Heater 8KW 12V $89.00",
    });
    const history: AgentHistoryEntry[] = [
      {
        type: "action",
        action: "navigate",
        key: "site-pick:example.test:diesel heater",
        ok: true,
        url: "https://www.google.com/",
        urlAfter: landedUrl,
        detail: "Open https://www.example.test/deal/42?utm_source=test",
      },
    ];
    const decision = planAgentStep({ task: itemTask, page: landed, history, resolved: shop });
    assert.equal(decision.type, "done");
    if (decision.type === "done") assert.match(decision.summary, /Opened “Diesel Heater 8KW 12V”/);
  });

  test("an unavailable size after a pick goes back instead of reopening the pick", () => {
    const pickTask = parseAgentTask("find size 14 socks and add them to my amazon account");
    const pickUrl = "https://www.amazon.com/Cotton-Crew-Socks/dp/B0PICK/ref=sr_1_1?keywords=size+14+socks";
    const landedUrl = "https://www.amazon.com/Cotton-Crew-Socks/dp/B0PICK";
    const resolvedPick: ResolvedSite = {
      ...AMAZON,
      searchUrl: "https://www.amazon.com/s?k=size+14+socks",
      opName: "search",
      pick: { url: pickUrl, title: "Cotton Crew Socks Size 14", price: 9.5, currency: "USD", op: "search" },
    };
    const product = page({
      url: landedUrl,
      title: "Cotton Crew Socks - Amazon.com",
      text: "Cotton Crew Socks $9.50 In Stock Add to Cart",
      elements: [
        el({ id: "s1", name: "Size", role: "combobox", tag: "select", options: ["Select Size", "10-13"] }),
        el({ id: "b1", name: "Add to Cart" }),
      ],
    });
    const history: AgentHistoryEntry[] = [
      {
        type: "action",
        action: "navigate",
        key: "site-pick:amazon:size 14 socks",
        ok: true,
        url: "https://www.google.com/",
        urlAfter: landedUrl,
        detail: `Open ${pickUrl}`,
      },
    ];
    const decision = planAgentStep({ task: pickTask, page: product, history, resolved: resolvedPick });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "back");
  });
});

describe("agent planner: site search results without prices (YouTube)", () => {
  const task = parseAgentTask("go to youtube and search for ice cream");
  const searchUrl = "https://www.youtube.com/results?search_query=ice%20cream&sp=EgIQAQ%3D%3D";
  const youtube: ResolvedSite = {
    name: "youtube",
    title: "YouTube",
    baseUrl: "https://www.youtube.com",
    hosts: ["youtube.com"],
    domain: "youtube.com",
    searchUrl,
    opName: "search",
  };

  test("parses the task as a YouTube search", () => {
    assert.equal(task.action, "find");
    assert.equal(task.site, "youtube");
    assert.equal(task.query, "ice cream");
  });

  test("opens the best matching video from the results page instead of searching Google", () => {
    const results = page({
      url: "https://www.youtube.com/results?search_query=ice+cream&sp=EgIQAQ%3D%3D",
      title: "ice cream - YouTube",
      items: [],
      elements: [
        el({ id: "logo", name: "YouTube", role: "link", tag: "a", href: "https://www.youtube.com/" }),
        el({ id: "home", name: "Home", role: "link", tag: "a", href: "https://www.youtube.com/feed/subscriptions" }),
        el({ id: "q", name: "Search", role: "searchbox", tag: "input", type: "search", filled: true }),
        el({
          id: "v1",
          name: "Ice Cream Song | Fun Kids Videos",
          role: "link",
          tag: "a",
          href: "https://www.youtube.com/watch?v=icecream1",
          context: "Ice Cream Song | Fun Kids Videos 2:41 1M views",
        }),
        el({
          id: "v2",
          name: "Chocolate Cake Recipe",
          role: "link",
          tag: "a",
          href: "https://www.youtube.com/watch?v=cake2",
          context: "Chocolate Cake Recipe 8:10 500K views",
        }),
        el({
          id: "ch",
          name: "Ice Cream Channel",
          role: "link",
          tag: "a",
          href: "https://www.youtube.com/@icecream",
          context: "Ice Cream Channel",
        }),
      ],
    });
    const history = [nav(results.url, "site-search:youtube:ice cream")];
    const decision = planAgentStep({ task, page: results, history, resolved: youtube });
    assert.equal(decision.type, "action");
    if (decision.type !== "action") return;
    assert.equal(decision.action.kind, "navigate");
    if (decision.action.kind !== "navigate") return;
    assert.equal(decision.action.url, "https://www.youtube.com/watch?v=icecream1");
  });

  test("a YouTube watch page is the item page, not a page to search again", () => {
    const watch = page({
      url: "https://www.youtube.com/watch?v=icecream1",
      title: "Ice Cream Song | Fun Kids Videos - YouTube",
      text: "Ice Cream Song | Fun Kids Videos 2:41 1M views",
      elements: [
        el({ id: "q", name: "Search", role: "searchbox", tag: "input", type: "search", filled: true }),
        el({
          id: "rel",
          name: "Ice Cream Truck Song",
          role: "link",
          tag: "a",
          href: "https://www.youtube.com/watch?v=icecream2",
          context: "Ice Cream Truck Song 3:02",
        }),
      ],
    });
    const history = [
      nav("https://www.youtube.com/results?search_query=ice+cream&sp=EgIQAQ%3D%3D", "site-search:youtube:ice cream"),
      nav(watch.url, `nav:${watch.url}`),
    ];
    const decision = planAgentStep({ task, page: watch, history, resolved: youtube });
    assert.equal(decision.type, "done");
    if (decision.type === "done") assert.match(decision.summary, /Opened “Ice Cream Song/);
  });

  test("ignores channel, profile and shorts links that come before the video results", () => {
    const musicTask = parseAgentTask("go to youtube and search for music");
    const results = page({
      url: "https://www.youtube.com/results?search_query=music",
      title: "music - YouTube",
      elements: [
        el({ id: "logo", name: "YouTube", role: "link", tag: "a", href: "https://www.youtube.com/" }),
        el({ id: "guide", name: "Music", role: "link", tag: "a", href: "https://www.youtube.com/channel/UC-123" }),
        el({ id: "handle", name: "Music Channel", role: "link", tag: "a", href: "https://www.youtube.com/@music" }),
        el({ id: "short", name: "Music Short", role: "link", tag: "a", href: "https://www.youtube.com/shorts/abc" }),
        el({
          id: "v1",
          name: "Relaxing Music",
          role: "link",
          tag: "a",
          href: "https://www.youtube.com/watch?v=music1",
          context: "Relaxing Music 3:00 2M views",
        }),
      ],
    });
    const history = [nav(results.url, "site-search:youtube:music")];
    const decision = planAgentStep({ task: musicTask, page: results, history, resolved: youtube });
    assert.equal(decision.type, "action");
    if (decision.type !== "action" || decision.action.kind !== "navigate") return assert.fail("expected a navigate");
    assert.equal(decision.action.url, "https://www.youtube.com/watch?v=music1");
  });

  test("a dollar amount in a title or an off-site ad card does not displace the video results", () => {
    const results = page({
      url: "https://www.youtube.com/results?search_query=ice+cream",
      title: "ice cream - YouTube",
      elements: [
        el({
          id: "ad",
          name: "Ice Cream Maker $49.99",
          role: "link",
          tag: "a",
          href: "https://www.walmart.com/ip/123",
        }),
        el({
          id: "v1",
          name: "Ice Cream Song | Fun Kids Videos",
          role: "link",
          tag: "a",
          href: "https://www.youtube.com/watch?v=icecream1",
          context: "Ice Cream Song | Fun Kids Videos 2:41 1M views",
        }),
        el({
          id: "v2",
          name: "I Spent $1000 on Ice Cream",
          role: "link",
          tag: "a",
          href: "https://www.youtube.com/watch?v=icecream2",
          context: "I Spent $1000 on Ice Cream 12:00 3M views",
        }),
      ],
    });
    const history = [nav(results.url, "site-search:youtube:ice cream")];
    const decision = planAgentStep({ task, page: results, history, resolved: youtube });
    assert.equal(decision.type, "action");
    if (decision.type !== "action" || decision.action.kind !== "navigate") return assert.fail("expected a navigate");
    assert.equal(decision.action.url, "https://www.youtube.com/watch?v=icecream1");
  });

  test("a typed query that does not match the result titles opens the first video on the results page", () => {
    const typo = parseAgentTask("go to youtube and search for icecream");
    const results = page({
      url: "https://www.youtube.com/results?search_query=icecream",
      title: "icecream - YouTube",
      elements: [
        el({ id: "q", name: "Search", role: "searchbox", tag: "input", type: "search", filled: true }),
        el({ id: "home", name: "Home", role: "link", tag: "a", href: "https://www.youtube.com/feed/subscriptions" }),
        el({
          id: "v1",
          name: "Ice Cream Song | Fun Kids Videos",
          role: "link",
          tag: "a",
          href: "https://www.youtube.com/watch?v=icecream1",
          context: "Ice Cream Song | Fun Kids Videos 2:41 1M views",
        }),
      ],
    });
    const history = [nav(results.url, "site-search:youtube:icecream")];
    const decision = planAgentStep({ task: typo, page: results, history, resolved: youtube });
    assert.equal(decision.type, "action");
    if (decision.type !== "action" || decision.action.kind !== "navigate") return assert.fail("expected a navigate");
    assert.equal(decision.action.url, "https://www.youtube.com/watch?v=icecream1");
  });

  test("a site results page with no usable link stops instead of searching Google", () => {
    const results = page({
      url: "https://www.youtube.com/results?search_query=zzzz",
      title: "zzzz - YouTube",
      elements: [
        el({ id: "q", name: "Search", role: "searchbox", tag: "input", type: "search", filled: true }),
        el({ id: "home", name: "Home", role: "link", tag: "a", href: "https://www.youtube.com/feed/subscriptions" }),
        el({ id: "ch", name: "zzzz Channel", role: "link", tag: "a", href: "https://www.youtube.com/@zzzz" }),
      ],
    });
    const zzzz = parseAgentTask("go to youtube and search for zzzz");
    const history = [nav(results.url, "site-search:youtube:zzzz")];
    const decision = planAgentStep({ task: zzzz, page: results, history, resolved: youtube });
    assert.equal(decision.type, "done");
    if (decision.type === "done") assert.match(decision.summary, /could not find a matching result on YouTube/);
  });

  test("a plain YouTube search stops on the results page without opening a video", () => {
    const cookieTask = parseAgentTask("youtube cookie", { siteNames: ["youtube", "YouTube"] });
    const cookieSearchUrl = "https://www.youtube.com/results?search_query=cookie&sp=EgIQAQ%3D%3D";
    const resolved: ResolvedSite = { ...youtube, searchUrl: cookieSearchUrl };
    const fromGoogle = planAgentStep({
      task: cookieTask,
      page: page({ url: "https://www.google.com/" }),
      history: [],
      resolved,
    });
    assert.equal(fromGoogle.type, "action");
    if (fromGoogle.type !== "action" || fromGoogle.action.kind !== "navigate")
      return assert.fail("expected a navigate");
    assert.equal(fromGoogle.action.url, cookieSearchUrl);
    assert.equal(fromGoogle.action.key, "site-search:youtube:cookie");

    const results = page({
      url: cookieSearchUrl,
      title: "cookie - YouTube",
      elements: [
        el({
          id: "v1",
          name: "Chocolate Chip Cookies | Easy Recipe",
          role: "link",
          tag: "a",
          href: "https://www.youtube.com/watch?v=cookie1",
          context: "Chocolate Chip Cookies | Easy Recipe 4:10 2M views",
        }),
      ],
    });
    const history = [nav(cookieSearchUrl, "site-search:youtube:cookie")];
    const decision = planAgentStep({ task: cookieTask, page: results, history, resolved });
    assert.equal(decision.type, "done");
    if (decision.type === "done") {
      assert.match(decision.summary, /Showing YouTube results for “cookie”/);
      assert.doesNotMatch(decision.summary, /Opened/);
    }
  });

  test("a plain YouTube search on a matching video page or a Google result still goes to results", () => {
    const cookieTask = parseAgentTask("youtube cookie", { siteNames: ["youtube", "YouTube"] });
    const cookieSearchUrl = "https://www.youtube.com/results?search_query=cookie&sp=EgIQAQ%3D%3D";
    const resolved: ResolvedSite = { ...youtube, searchUrl: cookieSearchUrl };
    const cookieWatch = page({
      url: "https://www.youtube.com/watch?v=cookie1",
      title: "Chocolate Chip Cookies Recipe - YouTube",
      text: "Chocolate Chip Cookies Recipe",
    });
    const fromWatch = planAgentStep({ task: cookieTask, page: cookieWatch, history: [], resolved });
    assert.equal(fromWatch.type, "action");
    if (fromWatch.type !== "action" || fromWatch.action.kind !== "navigate") return assert.fail("expected a navigate");
    assert.equal(fromWatch.action.url, cookieSearchUrl);
    assert.equal(fromWatch.action.key, "site-search:youtube:cookie");

    const google = page({
      url: "https://www.google.com/search?q=youtube+cookie+recipe",
      title: "youtube cookie recipe - Google Search",
      elements: [
        el({
          id: "g1",
          name: "Chocolate Chip Cookies Recipe - YouTube",
          role: "link",
          tag: "a",
          href: "https://www.youtube.com/watch?v=cookie1",
          context: "Chocolate Chip Cookies Recipe youtube.com",
        }),
      ],
    });
    const fromGoogle = planAgentStep({
      task: cookieTask,
      page: google,
      history: [nav(google.url, `search:${cookieTask.query}`)],
      resolved,
    });
    assert.equal(fromGoogle.type, "action");
    if (fromGoogle.type !== "action" || fromGoogle.action.kind !== "navigate")
      return assert.fail("expected a navigate");
    assert.equal(fromGoogle.action.url, cookieSearchUrl);
    assert.equal(fromGoogle.action.key, "site-search:youtube:cookie");
  });

  test("a new search typed on a video page goes to the results instead of stopping", () => {
    const watch = page({
      url: "https://www.youtube.com/watch?v=icecream1",
      title: "BLACKPINK - 'Ice Cream' M/V - YouTube",
      text: "BLACKPINK Ice Cream M/V",
    });
    const horsesUrl = "https://www.youtube.com/results?search_query=horses&sp=EgIQAQ%3D%3D";
    const horsesResolved: ResolvedSite = { ...youtube, searchUrl: horsesUrl };
    const search = parseAgentTask("go to youtube and search for horses", { siteNames: ["youtube"] });
    const decision = planAgentStep({ task: search, page: watch, history: [], resolved: horsesResolved });
    assert.equal(decision.type, "action");
    if (decision.type !== "action" || decision.action.kind !== "navigate") return assert.fail("expected a navigate");
    assert.equal(decision.action.url, horsesUrl);
    assert.equal(decision.action.key, "site-search:youtube:horses");

    const play = parseAgentTask("youtube horses play", { siteNames: ["youtube"] });
    assert.equal(play.play, true);
    const playDecision = planAgentStep({ task: play, page: watch, history: [], resolved: horsesResolved });
    assert.equal(playDecision.type, "action");
    if (playDecision.type !== "action" || playDecision.action.kind !== "navigate")
      return assert.fail("expected a navigate");
    assert.equal(playDecision.action.url, horsesUrl);
  });

  test("a play task opens the top video and reports it as playing", () => {
    const horsesPlay = parseAgentTask("youtube horses play", { siteNames: ["youtube"] });
    const horsesUrl = "https://www.youtube.com/results?search_query=horses";
    const resolved: ResolvedSite = { ...youtube, searchUrl: horsesUrl };
    const results = page({
      url: horsesUrl,
      title: "horses - YouTube",
      elements: [
        el({ id: "home", name: "Home", role: "link", tag: "a", href: "https://www.youtube.com/feed/subscriptions" }),
        el({
          id: "v1",
          name: "Horse Riding in the Mountains",
          role: "link",
          tag: "a",
          href: "https://www.youtube.com/watch?v=horse1",
          context: "Horse Riding in the Mountains 12:01 1M views",
        }),
      ],
    });
    const history = [nav(horsesUrl, "site-search:youtube:horses")];
    const open = planAgentStep({ task: horsesPlay, page: results, history, resolved });
    assert.equal(open.type, "action");
    if (open.type !== "action" || open.action.kind !== "navigate") return assert.fail("expected a navigate");
    assert.equal(open.action.url, "https://www.youtube.com/watch?v=horse1");

    const watch = page({
      url: "https://www.youtube.com/watch?v=horse1",
      title: "Horse Riding in the Mountains - YouTube",
      text: "Horse Riding in the Mountains",
    });
    const done = planAgentStep({
      task: horsesPlay,
      page: watch,
      history: [...history, nav(watch.url, "nav:https://www.youtube.com/watch?v=horse1")],
      resolved,
    });
    assert.equal(done.type, "done");
    if (done.type === "done") {
      assert.match(done.summary, /^Playing “Horse Riding in the Mountains - YouTube”/);
      assert.match(done.say, /^Playing Horse Riding in the Mountains - YouTube/);
    }
  });
});

describe("agent planner: eBay search without an API answer", () => {
  const ebay: ResolvedSite = {
    name: "ebay",
    title: "eBay",
    baseUrl: "https://www.ebay.com",
    hosts: ["ebay.com"],
    domain: "ebay.com",
    searchUrl: "https://www.ebay.com/sch/i.html?_nkw=cars",
    opName: "search",
  };

  test("ebay cars opens the eBay results URL and stops on the results page", () => {
    const task = parseAgentTask("ebay cars", { siteNames: ["ebay", "eBay"] });
    const fromGoogle = planAgentStep({
      task,
      page: page({ url: "https://www.google.com/" }),
      history: [],
      resolved: ebay,
    });
    assert.equal(fromGoogle.type, "action");
    if (fromGoogle.type !== "action" || fromGoogle.action.kind !== "navigate")
      return assert.fail("expected a navigate");
    assert.equal(fromGoogle.action.url, ebay.searchUrl);
    assert.equal(fromGoogle.action.key, "site-search:ebay:cars");

    const results = page({
      url: ebay.searchUrl!,
      title: "cars for sale | eBay",
      items: [
        item({ title: "Hot Wheels Cars Lot", href: "https://www.ebay.com/itm/100", price: 12, elementId: "e1" }),
        item({ title: "Diecast Model Cars", href: "https://www.ebay.com/itm/101", price: 25, elementId: "e2" }),
      ],
    });
    const history = [nav(ebay.searchUrl!, "site-search:ebay:cars")];
    const decision = planAgentStep({ task, page: results, history, resolved: ebay });
    assert.equal(decision.type, "done");
    if (decision.type === "done") assert.match(decision.summary, /Showing eBay results for “cars”/);
  });

  test("ebay find a chevy tahoe opens a Chevy Tahoe item from the eBay results", () => {
    const task = parseAgentTask("ebay find a chevy tahoe", { siteNames: ["ebay", "eBay"] });
    const resultsUrl = "https://www.ebay.com/sch/i.html?_nkw=chevy%20tahoe";
    const resolved: ResolvedSite = { ...ebay, searchUrl: resultsUrl };
    const fromGoogle = planAgentStep({
      task,
      page: page({ url: "https://www.google.com/" }),
      history: [],
      resolved,
    });
    assert.equal(fromGoogle.type, "action");
    if (fromGoogle.type !== "action" || fromGoogle.action.kind !== "navigate")
      return assert.fail("expected a navigate");
    assert.equal(fromGoogle.action.url, resultsUrl);
    assert.equal(fromGoogle.action.key, "site-search:ebay:chevy tahoe");

    const results = page({
      url: resultsUrl,
      title: "chevy tahoe for sale | eBay",
      items: [
        item({ title: "2015 Ford F-150 XLT 4x4", href: "https://www.ebay.com/itm/111", price: 21000 }),
        item({ title: "2019 Chevrolet Tahoe LT 4WD", href: "https://www.ebay.com/itm/222", price: 34900 }),
        item({ title: "Chevy Tahoe 2018 LT Edition", href: "https://www.ebay.com/itm/333", price: 31500 }),
      ],
    });
    const history = [nav(resultsUrl, "site-search:ebay:chevy tahoe")];
    const open = planAgentStep({ task, page: results, history, resolved });
    assert.equal(open.type, "action");
    if (open.type !== "action" || open.action.kind !== "navigate") return assert.fail("expected a navigate");
    assert.equal(open.action.url, "https://www.ebay.com/itm/333");

    const itemPage = page({
      url: "https://www.ebay.com/itm/333",
      title: "Chevy Tahoe 2018 LT Edition | eBay",
      text: "Chevy Tahoe 2018 LT Edition $31,500.00",
    });
    const done = planAgentStep({
      task,
      page: itemPage,
      history: [...history, nav(itemPage.url, "nav:https://www.ebay.com/itm/333")],
      resolved,
    });
    assert.equal(done.type, "done");
    if (done.type === "done") assert.match(done.summary, /^Opened “Chevy Tahoe 2018 LT Edition/);
  });
});

describe("AgentEngine: api-anything pick", () => {
  const ops: PilotOperationInfo[] = [
    {
      name: "search",
      description: "Search Amazon.com products",
      readOnly: true,
      triggerUrl: "https://www.amazon.com/s?k={k}&page={page}",
      params: [
        { name: "k", type: "string", required: true, description: "Search keywords" },
        { name: "page", type: "string", required: false, default: "1" },
      ],
    },
  ];
  const site = {
    lookup: async (): Promise<PilotSiteCandidate[]> => [
      { site: "amazon", title: "Amazon", baseUrl: "https://www.amazon.com", hosts: ["amazon.com"] },
    ],
    operations: () => ops,
  };
  const items = [
    {
      asin: "B1",
      title: "Engine Block Heater for 1995-2003 F250 F350 F450 7.3L V8 Diesel",
      price: "$52.99",
      url: "https://www.amazon.com/Engine-Block-Heater/dp/B1/ref=sr_1_7",
    },
    {
      asin: "B2",
      title: "VEVOR Diesel Heater 12V 5L Fuel Tank, 8KW, Basic, Orange",
      price: "$76.25",
      url: "https://www.amazon.com/VEVOR-Diesel-Heater/dp/B2/ref=sr_1_4",
    },
  ];

  test("calls the site operation once per query and opens the picked item", async () => {
    const calls: { site: string; op: string; args: Record<string, unknown> }[] = [];
    const catalog = {
      ...site,
      names: () => ["amazon", "Amazon"],
      call: async (siteName: string, op: string, args: Record<string, unknown>) => {
        calls.push({ site: siteName, op, args });
        return { ok: true, data: items };
      },
    } as unknown as PilotCatalog;
    const engine = new AgentEngine({ catalog, ocr: createNoOcrEngine() });
    const google = page({ url: "https://www.google.com/" });
    // A bare site name first, as in "amazon cheapest diesel heater".
    const first = await engine.plan("amazon cheapest diesel heater", google, []);
    assert.equal(first.task.site, "amazon");
    assert.equal(first.task.query, "diesel heater");
    assert.equal(first.decision.type, "action");
    if (first.decision.type !== "action" || first.decision.action.kind !== "navigate")
      return assert.fail("expected a navigate");
    assert.equal(first.decision.action.url, "https://www.amazon.com/VEVOR-Diesel-Heater/dp/B2/ref=sr_1_4");
    assert.equal(first.decision.action.key, "site-pick:amazon:diesel heater");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { site: "amazon", op: "search", args: { page: "1", k: "diesel heater" } });

    // The item page opens next; the same query does not call the site again.
    const product = page({
      url: "https://www.amazon.com/VEVOR-Diesel-Heater/dp/B2/ref=sr_1_4",
      title: "VEVOR Diesel Heater 12V 5L Fuel Tank, 8KW, Basic, Orange - Amazon.com",
      // The first amount in the page text is a coupon; the pick price is the item price.
      text: "$10.00 off coupon. VEVOR Diesel Heater 12V 5L Fuel Tank, 8KW, Basic, Orange $76.25 In Stock",
    });
    const second = await engine.plan("amazon cheapest diesel heater", product, [
      nav(product.url, "site-pick:amazon:diesel heater"),
    ]);
    assert.equal(calls.length, 1);
    assert.equal(second.decision.type, "done");
    if (second.decision.type === "done") {
      assert.match(second.decision.summary, /Opened “VEVOR Diesel Heater/);
      assert.match(second.decision.summary, /\$76\.25/);
    }
  });

  test("falls back to the site's results URL when the call fails or there is no item", async () => {
    let calls = 0;
    const failing = {
      ...site,
      call: async () => {
        calls += 1;
        return { ok: false, reason: "tier 1 was blocked" };
      },
    } as unknown as PilotCatalog;
    const engine = new AgentEngine({ catalog: failing, ocr: createNoOcrEngine() });
    const res = await engine.plan(
      "find the cheapest diesel heater on amazon",
      page({ url: "https://www.google.com/" }),
      [],
    );
    assert.equal(res.decision.type, "action");
    if (res.decision.type === "action" && res.decision.action.kind === "navigate") {
      assert.equal(res.decision.action.url, "https://www.amazon.com/s?k=diesel%20heater&page=1");
      assert.equal(res.decision.action.key, "site-search:amazon:diesel heater");
    } else {
      assert.fail("expected a navigate to the search URL");
    }
    // A failed answer is remembered too: the next step does not call the site again.
    await engine.plan("find the cheapest diesel heater on amazon", page({ url: "https://www.google.com/" }), []);
    assert.equal(calls, 1);
  });

  test("does not call the site when the tab is already on its item page or the task is open", async () => {
    let calls = 0;
    const catalog = {
      ...site,
      call: async () => {
        calls += 1;
        return { ok: true, data: items };
      },
    } as unknown as PilotCatalog;
    const engine = new AgentEngine({ catalog, ocr: createNoOcrEngine() });
    const product = page({
      url: "https://www.amazon.com/Some-Other-Heater/dp/B9",
      title: "Some Other Diesel Heater - Amazon.com",
      text: "Some Other Diesel Heater $88.00",
    });
    await engine.plan("find the cheapest diesel heater on amazon", product, []);
    await engine.plan("go to amazon", product, []);
    assert.equal(calls, 0);
  });

  test("does not call the site for a distance task", async () => {
    let calls = 0;
    const catalog = {
      ...site,
      lookup: async (): Promise<PilotSiteCandidate[]> => [
        { site: "facebook", title: "Facebook", baseUrl: "https://www.facebook.com", hosts: ["facebook.com"] },
      ],
      operations: (): PilotOperationInfo[] => [
        {
          name: "search",
          description: "Search Marketplace listings",
          readOnly: true,
          triggerUrl: "https://www.facebook.com/marketplace/search/?query={query}",
          params: [{ name: "query", type: "string", required: true, description: "Search query" }],
        },
      ],
      call: async () => {
        calls += 1;
        return { ok: true, data: items };
      },
    } as unknown as PilotCatalog;
    const engine = new AgentEngine({ catalog, ocr: createNoOcrEngine() });
    const res = await engine.plan(
      "go to facebook and find the cheapest 3060 pc within 100 miles",
      page({ url: "https://www.google.com/" }),
      [],
    );
    assert.equal(calls, 0);
    assert.equal(res.decision.type, "action");
    if (res.decision.type === "action" && res.decision.action.kind === "navigate") {
      assert.equal(res.decision.action.key, "site-search:facebook:3060 pc");
      assert.match(res.decision.action.url, /^https:\/\/www\.facebook\.com\/marketplace\/search\/\?query=3060/);
    } else {
      assert.fail("expected a navigate to the site search URL");
    }
  });

  test("retries a failed pick after a short pause and keeps a good answer", async () => {
    let calls = 0;
    let clock = Date.parse("2026-12-21T10:00:00Z");
    const catalog = {
      ...site,
      call: async () => {
        calls += 1;
        return calls === 1 ? { ok: false, reason: "tier 1 was blocked" } : { ok: true, data: items };
      },
    } as unknown as PilotCatalog;
    const engine = new AgentEngine({ catalog, ocr: createNoOcrEngine(), now: () => new Date(clock) });
    const google = page({ url: "https://www.google.com/" });
    const text = "find the cheapest diesel heater on amazon";
    const first = await engine.plan(text, google, []);
    assert.equal(calls, 1);
    assert.equal(first.decision.type, "action");
    // The failure is remembered for a minute: the next step does not call the site again.
    await engine.plan(text, google, []);
    assert.equal(calls, 1);
    clock += 61_000;
    const retried = await engine.plan(text, google, []);
    assert.equal(calls, 2);
    if (retried.decision.type !== "action" || retried.decision.action.kind !== "navigate")
      return assert.fail("expected a navigate to the pick");
    assert.equal(retried.decision.action.key, "site-pick:amazon:diesel heater");
    // A good pick stays cached.
    clock += 3_600_000;
    const cached = await engine.plan(text, google, []);
    assert.equal(calls, 2);
    if (cached.decision.type !== "action" || cached.decision.action.kind !== "navigate")
      return assert.fail("expected a navigate to the pick");
    assert.equal(cached.decision.action.key, "site-pick:amazon:diesel heater");
  });

  test("youtube horses play opens the watch URL built from the search answer's video id", async () => {
    const youtubeOps: PilotOperationInfo[] = [
      {
        name: "search",
        description: "Search YouTube videos using an optional combined search filter code",
        readOnly: true,
        triggerUrl: "https://www.youtube.com/results?search_query={q}&sp={filter}",
        params: [
          { name: "q", type: "string", required: true, description: "Search terms" },
          { name: "filter", type: "string", required: false, default: "EgIQAQ%3D%3D" },
        ],
      },
      {
        name: "getVideo",
        description: "Get public video details from its watch page",
        readOnly: true,
        triggerUrl: "https://www.youtube.com/watch?v={videoId}",
        params: [{ name: "videoId", type: "string", required: true, description: "YouTube video ID" }],
      },
      {
        name: "getChannel",
        description: "Get a public channel's details by handle",
        readOnly: true,
        triggerUrl: "https://www.youtube.com/@{handle}/videos",
        params: [{ name: "handle", type: "string", required: true }],
      },
    ];
    const calls: { op: string; args: Record<string, unknown> }[] = [];
    const catalog = {
      lookup: async (): Promise<PilotSiteCandidate[]> => [
        { site: "youtube", title: "YouTube", baseUrl: "https://www.youtube.com", hosts: ["youtube.com"] },
      ],
      names: () => ["youtube", "YouTube"],
      operations: () => youtubeOps,
      call: async (_site: string, op: string, args: Record<string, unknown>) => {
        calls.push({ op, args });
        return {
          ok: true,
          data: [
            { id: "cook123", title: "Cookie Recipe Easy", channel: "Bake", views: "1M views" },
            { id: "horse456", title: "Horse Ride at Sunset", channel: "Trail", views: "2M views" },
          ],
        };
      },
    } as unknown as PilotCatalog;
    const engine = new AgentEngine({ catalog, ocr: createNoOcrEngine() });
    const res = await engine.plan("youtube horses play", page({ url: "https://www.google.com/" }), []);
    assert.equal(res.task.site, "youtube");
    assert.equal(res.task.play, true);
    assert.equal(res.task.query, "horses");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.op, "search");
    assert.equal(res.decision.type, "action");
    if (res.decision.type !== "action" || res.decision.action.kind !== "navigate")
      return assert.fail("expected a navigate to the watch page");
    assert.equal(res.decision.action.url, "https://www.youtube.com/watch?v=horse456");
    assert.equal(res.decision.action.key, "site-pick:youtube:horses");
  });

  test("a plain youtube search skips the site call and the results URL follows each task query", async () => {
    const youtubeOps: PilotOperationInfo[] = [
      {
        name: "search",
        description: "Search YouTube videos",
        readOnly: true,
        triggerUrl: "https://www.youtube.com/results?search_query={q}",
        params: [{ name: "q", type: "string", required: true, description: "Search terms" }],
      },
    ];
    let calls = 0;
    const catalog = {
      lookup: async (): Promise<PilotSiteCandidate[]> => [
        { site: "youtube", title: "YouTube", baseUrl: "https://www.youtube.com", hosts: ["youtube.com"] },
      ],
      names: () => ["youtube", "YouTube"],
      operations: () => youtubeOps,
      call: async () => {
        calls += 1;
        return { ok: true, data: [] };
      },
    } as unknown as PilotCatalog;
    const engine = new AgentEngine({ catalog, ocr: createNoOcrEngine() });
    const google = page({ url: "https://www.google.com/" });
    const cookie = await engine.plan("youtube cookie", google, []);
    assert.equal(cookie.task.site, "youtube");
    assert.equal(cookie.task.action, "search");
    assert.equal(calls, 0);
    assert.equal(cookie.decision.type, "action");
    if (cookie.decision.type !== "action" || cookie.decision.action.kind !== "navigate")
      return assert.fail("expected a navigate to the results page");
    assert.equal(cookie.decision.action.url, "https://www.youtube.com/results?search_query=cookie");
    assert.equal(cookie.decision.action.key, "site-search:youtube:cookie");

    // A second task on the same site gets its own query's results URL, and a play task calls the site.
    const horses = await engine.plan("youtube horses play", google, []);
    assert.equal(horses.decision.type, "action");
    if (horses.decision.type !== "action" || horses.decision.action.kind !== "navigate")
      return assert.fail("expected a navigate");
    assert.equal(horses.decision.action.url, "https://www.youtube.com/results?search_query=horses");
    assert.equal(horses.decision.action.key, "site-search:youtube:horses");
    assert.equal(calls, 1);
  });
});
