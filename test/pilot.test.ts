import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type BrowserContext, chromium, type Page } from "playwright-core";
import { browserAvailable, browserChoice } from "../src/browser.js";
import {
  Pilot,
  type PilotBrowser,
  type PilotCatalog,
  type PilotField,
  type PilotOperationInfo,
  type PilotQuestion,
  type PilotSiteCandidate,
  type PilotSnapshot,
  type SiteGuide,
} from "../src/pilot.js";
import { createPlaywrightPilot } from "../src/pilot-browser.js";
import { createPilotCatalog } from "../src/pilot-catalog.js";
import {
  chooseOperation,
  extractDomOptions,
  extractTravelOptions,
  guideHints,
  humanDate,
  isPaymentField,
  isStopCommand,
  parseDateText,
  parseTask,
  roleOfAction,
  roleOfField,
} from "../src/pilot-parse.js";
import { servePilot } from "../src/pilot-serve.js";
import { parseSite } from "../src/spec.js";
import { saveSite } from "../src/store.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOME = mkdtempSync(join(tmpdir(), "aa-pilot-test-"));
const SAVED_HOME = process.env.API_ANYTHING_HOME;
process.env.API_ANYTHING_HOME = HOME;
after(() => {
  if (SAVED_HOME === undefined) delete process.env.API_ANYTHING_HOME;
  else process.env.API_ANYTHING_HOME = SAVED_HOME;
  rmSync(HOME, { recursive: true, force: true });
});

const NOW = new Date("2026-12-20T12:00:00Z");
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function field(selector: string, label: string, type = "text", extra: Partial<PilotField> = {}): PilotField {
  return { selector, label, type, filled: false, ...extra };
}

function snap(partial: Partial<PilotSnapshot> = {}): PilotSnapshot {
  return {
    url: partial.url ?? "https://demo.test/flights",
    title: partial.title ?? "",
    text: partial.text ?? "",
    fields: partial.fields ?? [],
    actions: partial.actions ?? [],
    results: partial.results ?? [],
    login: partial.login ?? false,
    payment: partial.payment ?? false,
  };
}

async function waitFor<T>(fn: () => T | undefined | false | null, timeoutMs = 4000): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = fn();
    if (value) return value;
    await sleep(10);
  }
  throw new Error("timed out waiting for the pilot");
}

const waitQuestion = (pilot: Pilot, kind?: PilotQuestion["kind"]) =>
  waitFor(() => {
    const q = pilot.snapshot().question;
    return q && (!kind || q.kind === kind) ? q : undefined;
  });

const waitStatus = (pilot: Pilot, status: string) =>
  waitFor(() => {
    const s = pilot.snapshot();
    return s.status === status ? s : undefined;
  });

class FakeBrowser implements PilotBrowser {
  current: PilotSnapshot;
  opened: string[] = [];
  clicked: string[] = [];
  filled: { selector: string; value: string }[] = [];
  selected: { selector: string; value: string }[] = [];
  closeCount = 0;
  onOpen?: (url: string, signal: AbortSignal) => Promise<PilotSnapshot> | PilotSnapshot;
  onClick?: (selector: string, signal: AbortSignal) => Promise<PilotSnapshot> | PilotSnapshot;
  onFill?: (selector: string, value: string) => void;
  onSelect?: (selector: string, value: string) => void;
  constructor(initial: PilotSnapshot = snap()) {
    this.current = initial;
  }
  async open(url: string, signal: AbortSignal): Promise<PilotSnapshot> {
    this.opened.push(url);
    if (this.onOpen) this.current = await this.onOpen(url, signal);
    return this.current;
  }
  async snapshot(_signal: AbortSignal): Promise<PilotSnapshot> {
    return this.current;
  }
  async click(selector: string, signal: AbortSignal): Promise<PilotSnapshot> {
    this.clicked.push(selector);
    if (this.onClick) this.current = await this.onClick(selector, signal);
    return this.current;
  }
  async fill(selector: string, value: string, _signal: AbortSignal): Promise<void> {
    this.filled.push({ selector, value });
    this.onFill?.(selector, value);
  }
  async select(selector: string, value: string, _signal: AbortSignal): Promise<void> {
    this.selected.push({ selector, value });
    this.onSelect?.(selector, value);
  }
  async close(): Promise<void> {
    this.closeCount++;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

class FakeCatalog implements PilotCatalog {
  candidates: PilotSiteCandidate[];
  ops: PilotOperationInfo[];
  opSite: string;
  apiData: unknown;
  apiOk = true;
  calls: { site: string; op: string; args: Record<string, unknown> }[] = [];
  contextQueries: string[] = [];
  lookups: string[] = [];
  guides = new Map<string, SiteGuide>();
  recorded: string[] = [];
  constructor(
    opts: { candidates?: PilotSiteCandidate[]; site?: string; ops?: PilotOperationInfo[]; apiData?: unknown } = {},
  ) {
    this.candidates = opts.candidates ?? [];
    this.ops = opts.ops ?? [];
    this.opSite = opts.site ?? this.candidates[0]?.site ?? "demo";
    this.apiData = opts.apiData;
  }
  context(query: string): PilotSiteCandidate[] {
    this.contextQueries.push(query);
    return this.candidates;
  }
  lookup(text: string): PilotSiteCandidate[] {
    this.lookups.push(text);
    return this.candidates.filter((c) => c.site.toLowerCase() === text.toLowerCase());
  }
  operations(site: string): PilotOperationInfo[] {
    return site === this.opSite ? this.ops : [];
  }
  async call(site: string, op: string, args: Record<string, unknown>) {
    this.calls.push({ site, op, args: { ...args } });
    return this.apiOk ? { ok: true, data: this.apiData } : { ok: false, reason: "api failed" };
  }
  guide(url: string): SiteGuide | undefined {
    return this.guides.get(hostOf(url));
  }
  recordGuide(url: string, snapshot: PilotSnapshot): SiteGuide {
    const key = hostOf(url);
    const saved: SiteGuide = {
      origin: key,
      ...(snapshot.title ? { title: snapshot.title } : {}),
      hints: guideHints(snapshot),
      learnedAt: NOW.toISOString(),
    };
    this.guides.set(key, saved);
    this.recorded.push(key);
    return saved;
  }
}

const demoCandidate: PilotSiteCandidate = { site: "demo", title: "Demo Air", baseUrl: "https://demo.test" };
const FLIGHT_OPS: PilotOperationInfo[] = [
  {
    name: "searchFlights",
    description: "search flights",
    readOnly: true,
    triggerUrl: "https://demo.test/flights?from={origin}&to={destination}&date={date}&passengers={passengers}",
    params: [
      { name: "origin", required: true },
      { name: "destination", required: true },
      { name: "date", required: true },
      { name: "passengers", type: "number", required: false, default: 1 },
    ],
  },
];

/* ------------------------------------------------------------------ parsing */

test("parseTask reads the flight examples, a domain task, an ISO date and a hotel", () => {
  const a = parseTask("book me 2 plane tickets to Miami Florida", { now: NOW });
  assert.equal(a.kind, "flight");
  assert.equal(a.action, "book");
  assert.equal(a.passengers, 2);
  assert.equal(a.to, "Miami Florida");
  assert.equal(a.from, undefined);
  assert.equal(a.site, undefined);
  assert.equal(a.date, undefined);

  const b = parseTask("go to priceline and book the cheapest flight from here to Miami Florida on December 14th 2027", {
    now: NOW,
  });
  assert.equal(b.kind, "flight");
  assert.equal(b.action, "book");
  assert.equal(b.site, "priceline");
  assert.equal(b.from, "here");
  assert.equal(b.to, "Miami Florida");
  assert.equal(b.date, "2027-12-14");
  assert.equal(b.preference, "cheapest");

  const c = parseTask("Find the fastest flight with Delta from SFO to JFK on 2027-01-05 for 3 passengers", {
    now: NOW,
  });
  assert.equal(c.action, "search");
  assert.equal(c.preference, "fastest");
  assert.equal(c.airline, "Delta");
  assert.equal(c.from, "SFO");
  assert.equal(c.to, "JFK");
  assert.equal(c.date, "2027-01-05");
  assert.equal(c.passengers, 3);

  const d = parseTask("go to https://demo.test/flights and book 2 tickets to Miami Florida on 2027-12-14", {
    now: NOW,
  });
  assert.equal(d.url, "https://demo.test/flights");
  assert.equal(d.site, undefined);
  assert.equal(d.to, "Miami Florida");
  assert.equal(d.passengers, 2);
  assert.equal(d.date, "2027-12-14");

  const e = parseTask("go to newair.example and book 2 tickets to Miami Florida on December 14th 2027", {
    now: NOW,
  });
  assert.equal(e.site, "newair.example");
  assert.equal(e.to, "Miami Florida");
  assert.equal(e.passengers, 2);

  const f = parseTask("find a hotel in Miami on 2027-12-14 for 2 guests", { now: NOW });
  assert.equal(f.kind, "hotel");
  assert.equal(f.to, "Miami");
  assert.equal(f.passengers, 2);
  assert.equal(f.date, "2027-12-14");
  assert.equal(f.action, "search");
});

test("dates, stop commands, field roles and action roles", () => {
  assert.equal(parseDateText("December 14th 2027", NOW), "2027-12-14");
  assert.equal(parseDateText("2027-12-14", NOW), "2027-12-14");
  assert.equal(parseDateText("14 Dec 2027", NOW), "2027-12-14");
  assert.equal(parseDateText("December 14", NOW), "2027-12-14");
  assert.equal(parseDateText("December 25", NOW), "2026-12-25");
  assert.equal(parseDateText("not a date", NOW), undefined);
  assert.equal(humanDate("2027-12-14"), "December 14, 2027");

  for (const yes of ["stop", "Stop!", "please stop", "emergency stop", "STOP NOW", "stop the automation", "abort"])
    assert.equal(isStopCommand(yes), true, yes);
  for (const no of ["stop at the store", "stopover", "nonstop flight", "cancel my booking", "do not stop"])
    assert.equal(isStopCommand(no), false, no);

  assert.equal(roleOfField(field("#a", "Where from")), "origin");
  assert.equal(roleOfField(field("#b", "Where to")), "destination");
  assert.equal(roleOfField(field("#c", "Departure date", "date")), "date");
  assert.equal(roleOfField(field("#d", "Departure city")), "origin");
  assert.equal(roleOfField(field("#e", "Return date")), "returnDate");
  assert.equal(roleOfField(field("#f", "Adults")), "passengers");
  assert.equal(roleOfField(field("#g", "Password", "password")), undefined);
  assert.equal(roleOfField(field("#h", "Card number", "text", { name: "cardNumber" })), undefined);
  assert.equal(roleOfField(field("#i", "Name on card")), undefined);
  assert.equal(
    isPaymentField(field("#j", "Card number")),
    true,
    "a card label without a name is still a payment field",
  );
  assert.equal(isPaymentField(field("#k", "From")), false);

  assert.equal(roleOfAction("Search flights"), "search");
  assert.equal(roleOfAction("Sign in"), "login");
  assert.equal(roleOfAction("Continue to payment"), "advance");
  assert.equal(roleOfAction("Select"), "advance");
  assert.equal(roleOfAction("Book now"), "final");
  assert.equal(roleOfAction("Place order"), "final");
  assert.equal(roleOfAction("Confirm and pay"), "final");
  assert.equal(roleOfAction("Cancel"), "other");
  assert.equal(roleOfAction("Reserve"), "final");
  assert.equal(roleOfAction("Pay $240"), "final");
  assert.equal(roleOfAction("Submit", { checkout: true }), "final");
  assert.equal(roleOfAction("Confirm", { checkout: true }), "final");
  assert.equal(roleOfAction("Complete passenger details", { checkout: true }), "final");
  assert.equal(roleOfAction("Continue to payment", { checkout: true }), "advance");
  assert.equal(roleOfAction("Continue to checkout", { checkout: true }), "advance");
});

test("operation choice and option extraction are deterministic", () => {
  const ops: PilotOperationInfo[] = [
    {
      name: "priceCalendar",
      description: "flight price calendar",
      readOnly: true,
      params: [
        { name: "origin", required: true },
        { name: "destination", required: true },
        { name: "start", required: true },
        { name: "end", required: true },
      ],
    },
    {
      name: "topDeals",
      description: "top flight deals",
      readOnly: true,
      params: [{ name: "origin", required: true }],
    },
    FLIGHT_OPS[0]!,
    { name: "bookFlight", description: "book a flight", readOnly: false, params: [] },
  ];
  const task = parseTask("book the cheapest flight from SFO to Miami on December 14th 2027 for 2 passengers", {
    now: NOW,
  });
  const picked = chooseOperation(ops, task)!;
  assert.equal(picked.operation.name, "searchFlights");
  assert.deepEqual(picked.args, {
    origin: "SFO",
    destination: "Miami",
    date: "2027-12-14",
    passengers: 2,
  });
  assert.equal(picked.missingParams.length, 0);

  const partial = chooseOperation(ops, parseTask("book a flight to Miami", { now: NOW }))!;
  assert.equal(partial.operation.name, "searchFlights");
  assert.deepEqual(partial.missingParams.map((p) => p.name).sort(), ["date", "origin"]);

  const options = extractTravelOptions(
    {
      result: {
        flights: [
          { airline: "Delta", price: 240, departTime: "08:00", arriveTime: "11:00", duration: 180, stops: 0 },
          { airline: ["United"], price: "$199", currency: "USD", durationMinutes: 300, stops: 1 },
        ],
      },
    },
    "flight",
  );
  assert.equal(options.length, 2);
  assert.equal(options[0]!.airline, "Delta");
  assert.equal(options[0]!.price, 240);
  assert.match(options[0]!.label, /\$240/);
  assert.match(options[0]!.description ?? "", /08:00–11:00/);
  assert.match(options[0]!.description ?? "", /nonstop/);
  assert.match(options[0]!.description ?? "", /3h/);
  assert.equal(options[1]!.airline, "United");
  assert.equal(options[1]!.price, 199);
  assert.match(options[1]!.label, /\$199/);
  assert.equal(options[1]!.durationMinutes, 300);

  const dom = extractDomOptions(
    snap({
      results: [
        { selector: "#r1", text: "Delta Air Lines · 08:00–11:00 · nonstop $240" },
        { selector: "#r2", text: "United · 09:00–13:00 · 1 stop $199" },
      ],
    }),
    "flight",
  );
  assert.equal(dom.length, 2);
  assert.equal(dom[0]!.airline, "Delta Air Lines");
  assert.equal(dom[0]!.price, 240);
  assert.equal(dom[1]!.airline, "United");
  assert.equal(dom[1]!.price, 199);
  assert.equal(dom[1]!.selector, "#r2");
});

/* ------------------------------------------------------------------- engine */

test("cheapest flight: API args, form fill, payment pause, one final purchase click", async () => {
  const search = snap({
    url: "https://demo.test/flights",
    fields: [
      field("#from", "From", "text", { name: "from", placeholder: "Origin" }),
      field("#to", "To", "text", { name: "to", placeholder: "Destination" }),
      field("#date", "Departure date", "text", { name: "date" }),
      field("#pax", "Passengers", "number", { name: "passengers" }),
    ],
    actions: [{ selector: "#search", text: "Search flights", kind: "button" }],
  });
  const results = snap({
    url: "https://demo.test/results",
    results: [
      { selector: "#row-delta", text: "Delta Air Lines · 08:00–11:00 · nonstop $240 · Select" },
      { selector: "#row-united", text: "United · 09:00–13:00 · 1 stop $199 · Select" },
    ],
  });
  const checkout = snap({
    url: "https://demo.test/checkout",
    actions: [{ selector: "#continue", text: "Continue to payment", kind: "button" }],
  });
  const payment = snap({
    url: "https://demo.test/payment",
    payment: true,
    fields: [
      field("#card", "Card number", "text", { name: "cardNumber", autocomplete: "cc-number" }),
      field("#cvv", "Security code", "text", { name: "cvv" }),
    ],
    actions: [{ selector: "#pay", text: "Pay now", kind: "button" }],
  });
  const confirmation = snap({
    url: "https://demo.test/confirmation",
    text: "Booking confirmed. Confirmation number ABC123.",
  });

  const browser = new FakeBrowser(search);
  browser.onFill = (selector) => {
    const f = browser.current.fields.find((x) => x.selector === selector);
    if (f) f.filled = true;
  };
  browser.onSelect = (selector) => {
    const f = browser.current.fields.find((x) => x.selector === selector);
    if (f) f.filled = true;
  };
  browser.onClick = (selector) => {
    if (selector === "#search") return results;
    if (selector === "#row-united") return checkout;
    if (selector === "#continue") return payment;
    if (selector === "#pay") return confirmation;
    throw new Error(`unexpected click ${selector}`);
  };
  const catalog = new FakeCatalog({
    candidates: [demoCandidate],
    ops: FLIGHT_OPS,
    apiData: {
      flights: [
        { airline: "Delta Air Lines", price: 240, durationMinutes: 180 },
        { airline: "United", price: 199, durationMinutes: 300 },
      ],
    },
  });
  const pilot = new Pilot({ browser, catalog, origin: "SFO", now: () => NOW });
  try {
    pilot.start("go to demo and book the cheapest flight from here to Miami Florida on December 14th 2027");
    const payQ = await waitQuestion(pilot, "payment");
    assert.match(payQ.prompt, /payment/i);
    assert.equal(catalog.calls.length, 1);
    assert.deepEqual(catalog.calls[0], {
      site: "demo",
      op: "searchFlights",
      args: { origin: "SFO", destination: "Miami Florida", date: "2027-12-14", passengers: 1 },
    });
    assert.deepEqual(browser.filled, [
      { selector: "#from", value: "SFO" },
      { selector: "#to", value: "Miami Florida" },
      { selector: "#date", value: "December 14, 2027" },
      { selector: "#pax", value: "1" },
    ]);
    assert.ok(!pilot.snapshot().events.some((e) => /Which airline/.test(e.text)));
    assert.equal(pilot.snapshot().status, "waiting");

    for (const f of browser.current.fields) f.filled = true;
    pilot.answer(payQ.id, { optionId: "payment-done" });
    const buyQ = await waitQuestion(pilot, "purchase");
    assert.match(buyQ.prompt, /final purchase/i);
    assert.ok(buyQ.options.some((o) => o.id === "confirm"));
    assert.ok(buyQ.options.some((o) => o.id === "stop"));
    assert.ok(!browser.clicked.includes("#pay"), "the final action must wait for confirmation");

    pilot.answer(buyQ.id, { optionId: "confirm" });
    const done = await waitStatus(pilot, "done");
    assert.equal(done.result?.confirmed, true);
    assert.match(done.result?.summary ?? "", /confirmation/i);
    assert.equal(browser.clicked.filter((s) => s === "#pay").length, 1);
    assert.ok(browser.clicked.includes("#row-united"));
    assert.equal(done.question, undefined);
  } finally {
    await pilot.close();
  }
});

test("missing origin and date are asked, then airline is a multiple-choice question", async () => {
  const results = snap({
    url: "https://demo.test/results",
    results: [
      { selector: "#delta", text: "Delta Air Lines · 08:00–11:00 · nonstop $240" },
      { selector: "#united", text: "United · 09:00–13:00 · 1 stop $220" },
    ],
  });
  const confirmation = snap({ url: "https://demo.test/confirmation", text: "Booking confirmed." });
  const browser = new FakeBrowser();
  browser.onOpen = () => results;
  browser.onClick = (selector) => {
    if (selector === "#united") return confirmation;
    throw new Error(`unexpected click ${selector}`);
  };
  const catalog = new FakeCatalog({
    candidates: [demoCandidate],
    ops: FLIGHT_OPS,
    apiData: {
      flights: [
        { airline: "Delta", price: 240, durationMinutes: 180 },
        { airline: "United", price: 220, durationMinutes: 120 },
      ],
    },
  });
  const pilot = new Pilot({ browser, catalog, now: () => NOW });
  try {
    pilot.start("book me 2 plane tickets to Miami Florida");
    const fromQ = await waitQuestion(pilot, "text");
    assert.match(fromQ.prompt, /flying from/i);
    pilot.answer(fromQ.id, { text: "SFO" });
    const dateQ = await waitQuestion(pilot, "text");
    assert.match(dateQ.prompt, /date/i);
    pilot.answer(dateQ.id, { text: "December 14th 2027" });

    const airlineQ = await waitQuestion(pilot, "choice");
    assert.match(airlineQ.prompt, /Which airline/i);
    assert.deepEqual(
      airlineQ.options.map((o) => o.label),
      ["Delta", "United", "Any airline"],
    );
    assert.equal(airlineQ.options[0]!.description, "from $240");
    assert.equal(airlineQ.options[1]!.description, "from $220");
    const united = airlineQ.options.find((o) => o.label === "United")!;
    pilot.answer(airlineQ.id, { optionId: united.id });

    const done = await waitStatus(pilot, "done");
    assert.equal(done.result?.confirmed, true);
    assert.match(done.result?.option?.label ?? "", /United/);
    assert.deepEqual(catalog.calls[0]?.args, {
      origin: "SFO",
      destination: "Miami Florida",
      date: "2027-12-14",
      passengers: 2,
    });
    assert.deepEqual(browser.filled, []);
    assert.ok(browser.clicked.includes("#united"));
    assert.ok(!browser.clicked.includes("#delta"));
  } finally {
    await pilot.close();
  }
});

test("unknown site: login pause, learned guide, DOM choices, purchase stop, guide reuse", async () => {
  const loginPage = () =>
    snap({
      url: "https://www.newair.example/login",
      title: "Log in",
      login: true,
      fields: [field("#password", "Password", "password", { name: "password", autocomplete: "current-password" })],
      actions: [{ selector: "#signin", text: "Sign in", kind: "button" }],
    });
  const homePage = () =>
    snap({
      url: "https://www.newair.example/",
      title: "Newair",
      fields: [
        field("#from", "From", "text", { name: "from" }),
        field("#to", "To", "text", { name: "to" }),
        field("#date", "Departure date", "text", { name: "date" }),
        field("#pax", "Passengers", "number", { name: "passengers" }),
      ],
      actions: [{ selector: "#go", text: "Search flights", kind: "button" }],
    });
  const results = snap({
    url: "https://www.newair.example/results",
    results: [
      { selector: "#air-delta", text: "Delta Air Lines · 08:00–11:00 · nonstop $240" },
      { selector: "#air-united", text: "United · 09:00–13:00 · 1 stop $210" },
    ],
  });
  const loginAgain = snap({
    url: "https://www.newair.example/login?next=checkout",
    title: "Log in",
    login: true,
    fields: [field("#password", "Password", "password")],
  });
  const checkout = snap({
    url: "https://www.newair.example/checkout",
    actions: [{ selector: "#next", text: "Continue", kind: "button" }],
  });
  const payment = snap({
    url: "https://www.newair.example/payment",
    payment: true,
    fields: [field("#card", "Card number", "text", { name: "cardNumber", autocomplete: "cc-number" })],
    actions: [{ selector: "#place", text: "Place order", kind: "button" }],
  });

  const browser = new FakeBrowser();
  let opens = 0;
  browser.onOpen = () => {
    opens++;
    return opens === 1 ? loginPage() : homePage();
  };
  browser.onFill = (selector) => {
    const f = browser.current.fields.find((x) => x.selector === selector);
    if (f) f.filled = true;
  };
  browser.onSelect = (selector) => {
    const f = browser.current.fields.find((x) => x.selector === selector);
    if (f) f.filled = true;
  };
  browser.onClick = (selector) => {
    if (selector === "#go") return results;
    if (selector === "#air-united") return loginAgain;
    if (selector === "#next") return payment;
    if (selector === "#place") throw new Error("Place order must not be clicked after Stop before purchase");
    throw new Error(`unexpected click ${selector}`);
  };
  const catalog = new FakeCatalog();
  const pilot = new Pilot({ browser, catalog, origin: "SFO", now: () => NOW });
  try {
    pilot.start("go to newair.example and book 2 plane tickets to Miami Florida on December 14th 2027");
    const loginQ = await waitQuestion(pilot, "login");
    assert.equal(loginQ.options[0]?.label, "I have logged in");
    assert.match(loginQ.prompt, /sign in/i);
    browser.current = homePage();
    pilot.confirmLogin(loginQ.id);

    const airlineQ = await waitQuestion(pilot, "choice");
    assert.match(airlineQ.prompt, /Which airline/i);
    assert.deepEqual(
      airlineQ.options.map((o) => o.label),
      ["Delta Air Lines", "United", "Any airline"],
    );
    assert.equal(pilot.snapshot().learnedSites.length, 1);
    assert.equal(catalog.recorded.length, 1);
    const guide = catalog.guides.get("www.newair.example");
    assert.ok(guide);
    assert.equal(guide.hints.fields.find((f) => f.purpose === "origin")?.selector, "#from");
    assert.equal(guide.hints.fields.find((f) => f.purpose === "destination")?.selector, "#to");
    assert.equal(guide.hints.actions[0]?.selector, "#go");
    // Choosing Any airline picks the cheapest DOM row, then asks for sign-in again at checkout.
    const any = airlineQ.options.find((o) => o.label === "Any airline")!;
    pilot.answer(airlineQ.id, { optionId: any.id });

    const loginQ2 = await waitQuestion(pilot, "login");
    browser.current = checkout;
    pilot.confirmLogin(loginQ2.id);

    const payQ = await waitQuestion(pilot, "payment");
    pilot.answer(payQ.id, { optionId: "payment-done" });
    const buyQ = await waitQuestion(pilot, "purchase");
    assert.match(buyQ.prompt, /United/);
    assert.match(buyQ.prompt, /\$210/);
    const stopOption = buyQ.options.find((o) => o.id === "stop")!;
    pilot.answer(buyQ.id, { optionId: stopOption.id });
    const stopped = await waitStatus(pilot, "stopped");
    assert.match(stopped.statusText, /Stopped before purchase/i);
    assert.equal(stopped.result, undefined);
    assert.ok(!browser.clicked.includes("#place"));
    await pilot.wait();

    // Second task on the same site: no new guide is recorded, and the saved selectors fill the form.
    const filledBefore = browser.filled.length;
    browser.onClick = (selector) => {
      if (selector === "#go") return results;
      throw new Error(`unexpected click ${selector}`);
    };
    pilot.start("go to newair.example and book 2 tickets to Miami Florida on December 14th 2027");
    await waitFor(() => pilot.snapshot().events.some((e) => /Using the saved site guide/.test(e.text)));
    await waitFor(() => browser.filled.length >= filledBefore + 4);
    assert.equal(catalog.recorded.length, 1);
    assert.deepEqual(browser.filled.slice(filledBefore), [
      { selector: "#from", value: "SFO" },
      { selector: "#to", value: "Miami Florida" },
      { selector: "#date", value: "December 14, 2027" },
      { selector: "#pax", value: "2" },
    ]);
    pilot.stop("button");
    await pilot.wait();
  } finally {
    await pilot.close();
  }
});

test("stop: voice command and the emergency button end a waiting question and a hung page load", async () => {
  const browser = new FakeBrowser();
  const catalog = new FakeCatalog({ candidates: [demoCandidate], ops: FLIGHT_OPS });
  const pilot = new Pilot({ browser, catalog, origin: "SFO", now: () => NOW });
  try {
    pilot.start("book me 2 plane tickets to Miami Florida");
    await waitQuestion(pilot, "text");
    const stopped = pilot.submit("stop", { voice: true });
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.statusText, "Stopped by voice command.");
    assert.equal(stopped.question, undefined);
    assert.equal((await pilot.wait()).status, "stopped");
    assert.ok(browser.closeCount >= 1);

    // The exported submit keeps its original default stop source when no voice option is given.
    pilot.start("book me 2 plane tickets to Miami Florida");
    await waitQuestion(pilot, "text");
    const defaultStop = pilot.submit("stop");
    assert.equal(defaultStop.status, "stopped");
    assert.equal(defaultStop.statusText, "Stopped by voice command.");
    await pilot.wait();

    browser.onOpen = () => new Promise<PilotSnapshot>(() => {});
    const openedBefore = browser.opened.length;
    pilot.start("go to demo and book the cheapest flight from here to Miami Florida on 2027-12-14");
    await waitFor(() => browser.opened.length > openedBefore);
    const started = Date.now();
    const s2 = pilot.stop("button");
    assert.equal(s2.status, "stopped");
    assert.equal(s2.statusText, "Stopped with the emergency stop button.");
    const done = await pilot.wait();
    assert.equal(done.status, "stopped");
    assert.ok(Date.now() - started < 1000, "stop must not wait for the hung page load");
  } finally {
    await pilot.close();
  }
});

/* -------------------------------------------------------------- HTTP server */

async function rawRequest(
  port: number,
  opts: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

test("control panel server guards host, origin and token, and drives answers, login and stop", async () => {
  const browser = new FakeBrowser();
  const catalog = new FakeCatalog({ candidates: [demoCandidate], ops: FLIGHT_OPS });
  const pilot = new Pilot({ browser, catalog, now: () => NOW });
  const srv = await servePilot({ port: 0, token: "pilot-test-token", pilot, log: () => {} });
  const auth = { authorization: "Bearer pilot-test-token", "content-type": "application/json" };
  try {
    assert.equal(srv.host, "127.0.0.1");
    assert.match(srv.panelUrl, /^http:\/\/127\.0\.0\.1:\d+\/#token=pilot-test-token$/);

    const page = await fetch(`${srv.url}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /EMERGENCY STOP/);
    assert.match(html, /I have logged in/);
    assert.match(html, /SpeechRecognition/);
    assert.match(html, /api\/stop/);
    assert.equal(html.split("stop the automation").length - 1, 1, "the UI reuses the server stop rule once");
    assert.ok(!html.includes("pilot-test-token"));
    assert.equal(page.headers.get("x-frame-options"), "DENY");
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);

    assert.equal((await fetch(`${srv.url}/api/state`)).status, 401);
    assert.equal((await fetch(`${srv.url}/api/state`, { headers: { authorization: "Bearer wrong" } })).status, 401);
    const initial = (await (
      await fetch(`${srv.url}/api/state`, { headers: { authorization: "Bearer pilot-test-token" } })
    ).json()) as { ok: boolean; state: { status: string } };
    assert.equal(initial.ok, true);
    assert.equal(initial.state.status, "idle");

    const badHost = await rawRequest(srv.port, {
      path: "/api/state",
      headers: { host: "evil.example", authorization: "Bearer pilot-test-token" },
    });
    assert.equal(badHost.status, 403);

    const task = { text: "book me 2 plane tickets to Miami Florida" };
    const badOrigin = await fetch(`${srv.url}/api/task`, {
      method: "POST",
      headers: { ...auth, origin: "https://evil.example" },
      body: JSON.stringify(task),
    });
    assert.equal(badOrigin.status, 403);
    const goodOrigin = await fetch(`${srv.url}/api/task`, {
      method: "POST",
      headers: { ...auth, origin: srv.url },
      body: JSON.stringify(task),
    });
    assert.equal(goodOrigin.status, 200);

    const fromQ = await waitQuestion(pilot, "text");
    assert.match(fromQ.prompt, /flying from/i);
    const busy = await fetch(`${srv.url}/api/task`, { method: "POST", headers: auth, body: JSON.stringify(task) });
    assert.equal(busy.status, 409);
    const wrongQuestion = await fetch(`${srv.url}/api/answer`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ questionId: "nope", text: "SFO" }),
    });
    assert.equal(wrongQuestion.status, 409);
    const answered = await fetch(`${srv.url}/api/answer`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ questionId: fromQ.id, text: "SFO" }),
    });
    assert.equal(answered.status, 200);
    const dateQ = await waitQuestion(pilot, "text");
    assert.match(dateQ.prompt, /date/i);

    const voiceStop = await fetch(`${srv.url}/api/stop`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ source: "voice", reason: "stop command" }),
    });
    assert.equal(voiceStop.status, 200);
    const stopped = (await voiceStop.json()) as { ok: boolean; state: { status: string; statusText: string } };
    assert.equal(stopped.ok, true);
    assert.equal(stopped.state.status, "stopped");
    assert.equal(stopped.state.statusText, "Stopped by voice command.");
    await pilot.wait();

    // Stop works even when the body is malformed JSON.
    await fetch(`${srv.url}/api/task`, { method: "POST", headers: auth, body: JSON.stringify(task) });
    await waitQuestion(pilot, "text");
    const rawStop = await rawRequest(srv.port, {
      method: "POST",
      path: "/api/stop",
      headers: {
        host: `127.0.0.1:${srv.port}`,
        authorization: "Bearer pilot-test-token",
        "content-type": "application/json",
      },
      body: "{",
    });
    assert.equal(rawStop.status, 200);
    assert.equal((JSON.parse(rawStop.body) as { state: { status: string } }).state.status, "stopped");
    await pilot.wait();

    // Login prompt confirmation through /api/login.
    browser.onOpen = () =>
      snap({
        url: "https://demo.test/login",
        title: "Log in",
        login: true,
        fields: [field("#password", "Password", "password")],
      });
    await fetch(`${srv.url}/api/task`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        text: "go to demo and book the cheapest flight from here to Miami Florida on 2027-12-14",
        origin: "SFO",
      }),
    });
    const loginQ = await waitQuestion(pilot, "login");
    const badLogin = await fetch(`${srv.url}/api/login`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ questionId: "nope" }),
    });
    assert.equal(badLogin.status, 409);
    browser.current = snap({
      url: "https://demo.test/results",
      results: [{ selector: "#r1", text: "Delta · nonstop $240" }],
    });
    const login = await fetch(`${srv.url}/api/login`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ questionId: loginQ.id }),
    });
    assert.equal(login.status, 200);
    const afterLogin = (await login.json()) as { ok: boolean; state: { status: string } };
    assert.equal(afterLogin.ok, true);
    assert.notEqual(afterLogin.state.status, "needs_login");
    await pilot.wait();
  } finally {
    await srv.close();
  }
});

test("a checkout Reserve button asks for purchase confirmation before any click", async () => {
  const checkout = snap({
    url: "https://demo.test/checkout",
    actions: [{ selector: "#reserve", text: "Reserve", kind: "button" }],
  });
  const confirmation = snap({ url: "https://demo.test/confirmation", text: "Booking confirmed." });
  const browser = new FakeBrowser(checkout);
  browser.onClick = (selector) => {
    if (selector === "#reserve") return confirmation;
    throw new Error(`unexpected click ${selector}`);
  };
  const catalog = new FakeCatalog({
    candidates: [demoCandidate],
    ops: FLIGHT_OPS,
    apiData: { flights: [{ airline: "Delta", price: 240 }] },
  });
  const pilot = new Pilot({ browser, catalog, origin: "SFO", now: () => NOW });
  try {
    pilot.start("go to demo and book the cheapest flight from here to Miami Florida on December 14th 2027");
    const buyQ = await waitQuestion(pilot, "purchase");
    assert.match(buyQ.prompt, /final purchase/i);
    assert.ok(!browser.clicked.includes("#reserve"), "Reserve must wait for explicit confirmation");

    pilot.answer(buyQ.id, { optionId: "confirm" });
    const done = await waitStatus(pilot, "done");
    assert.equal(done.result?.confirmed, true);
    assert.equal(browser.clicked.filter((s) => s === "#reserve").length, 1);
  } finally {
    await pilot.close();
  }
});

test("an empty page is not saved as a site guide, and a later form is learned once", async () => {
  const login = snap({
    url: "https://www.blank.example/login",
    login: true,
    fields: [field("#password", "Password", "password")],
  });
  const blankResults = snap({
    url: "https://www.blank.example/results",
    results: [
      { selector: "#b-delta", text: "Delta · 08:00–11:00 · $240" },
      { selector: "#b-united", text: "United · 09:00–13:00 · $210" },
    ],
  });
  const home = snap({
    url: "https://www.blank.example/",
    fields: [
      field("#from", "From", "text", { name: "from" }),
      field("#to", "To", "text", { name: "to" }),
      field("#date", "Departure date", "text", { name: "date" }),
    ],
    actions: [{ selector: "#go", text: "Search flights", kind: "button" }],
  });
  const browser = new FakeBrowser(login);
  browser.onClick = (selector) => {
    if (selector === "#go") return blankResults;
    throw new Error(`unexpected click ${selector}`);
  };
  const catalog = new FakeCatalog();
  const pilot = new Pilot({ browser, catalog, origin: "SFO", now: () => NOW });
  try {
    pilot.start("go to blank.example and book 2 plane tickets to Miami Florida on December 14th 2027");
    const loginQ = await waitQuestion(pilot, "login");
    browser.current = blankResults;
    pilot.confirmLogin(loginQ.id);
    const choice = await waitQuestion(pilot, "choice");
    assert.match(choice.prompt, /Which airline/i);
    assert.equal(catalog.recorded.length, 0, "a page with no search hints is not saved");
    assert.ok(!pilot.snapshot().events.some((e) => /Learned a site guide/.test(e.text)));
    pilot.stop("button");
    await pilot.wait();

    browser.onOpen = () => home;
    pilot.start("go to blank.example and book 2 tickets to Miami Florida on December 14th 2027");
    await waitFor(() => catalog.recorded.length === 1);
    await waitFor(() => pilot.snapshot().events.some((e) => /Learned a site guide/.test(e.text)));
    const guide = catalog.guides.get("www.blank.example");
    assert.equal(guide?.hints.fields.find((f) => f.purpose === "origin")?.selector, "#from");
    pilot.stop("button");
    await pilot.wait();
  } finally {
    await pilot.close();
  }
});

test("API options with no airline labels ask a multiple-choice option question", async () => {
  const browser = new FakeBrowser(snap({ url: "https://demo.test/results" }));
  const catalog = new FakeCatalog({
    candidates: [demoCandidate],
    ops: FLIGHT_OPS,
    apiData: { flights: [{ price: 240 }, { price: 199 }] },
  });
  const pilot = new Pilot({ browser, catalog, origin: "SFO", now: () => NOW });
  try {
    pilot.start("book 2 plane tickets from SFO to Miami Florida on December 14th 2027");
    const choice = await waitQuestion(pilot, "choice");
    assert.match(choice.prompt, /Which option/i);
    assert.deepEqual(
      choice.options.map((o) => o.label),
      ["Flight 2 — $199", "Flight 1 — $240"],
    );
    pilot.answer(choice.id, { optionId: choice.options[0]!.id });
    await waitFor(() => /Flight 2/.test(pilot.snapshot().result?.option?.label ?? ""));
    pilot.stop("button");
    await pilot.wait();
  } finally {
    await pilot.close();
  }
});

test("Playwright driver: Stop during a slow browser launch closes the late browser", async () => {
  let release!: (ctx: BrowserContext) => void;
  const gate = new Promise<BrowserContext>((resolve) => {
    release = resolve;
  });
  let closed = false;
  const lateContext = {
    close: async () => {
      closed = true;
    },
  } as unknown as BrowserContext;
  const driver = createPlaywrightPilot({
    executablePath: "/nonexistent/chrome",
    profileDir: join(HOME, "launch-cancel-profile"),
    launchPersistentContext: () => gate,
  });
  const ac = new AbortController();
  const opened = driver.open("https://demo.test/", ac.signal).then(
    () => undefined,
    (error: unknown) => error,
  );
  await sleep(10);
  ac.abort();
  const closing = driver.close();
  release(lateContext);
  const error = await opened;
  await closing;
  assert.ok(error instanceof Error);
  assert.equal(error.message, "Stopped.");
  assert.equal(closed, true, "the browser that finished launching after Stop must close");
});

/* ------------------------------------------------------------- real catalog */

test("real catalog adapter: installed spec lookup, context, read call, write refusal, saved guide on disk", async () => {
  const site = await startLocalAir();
  const base = site.base;
  const port = new URL(base).port;
  const specHome = mkdtempSync(join(tmpdir(), "aa-pilot-cat-"));
  const previousHome = process.env.API_ANYTHING_HOME;
  process.env.API_ANYTHING_HOME = specHome;
  try {
    saveSite(
      parseSite({
        name: "pilotfx",
        displayName: "Pilot Fixture",
        baseUrl: base,
        description: "flight search fixture for browser pilot tests",
        operations: [
          {
            name: "searchFlights",
            description: "search flights by origin destination and date",
            readOnly: true,
            trigger: { url: `${base}/flights?from={origin}&to={destination}&date={date}&passengers={passengers}` },
            request: {
              method: "GET",
              url: `${base}/api/flights?from=AMS&to=LIS&date=2027-12-14&passengers=1`,
              headers: {},
            },
            slots: [
              { param: "origin", at: ["query:from"] },
              { param: "destination", at: ["query:to"] },
              { param: "date", at: ["query:date"] },
              { param: "passengers", at: ["query:passengers"] },
            ],
            params: [
              { name: "origin", example: "AMS" },
              { name: "destination", example: "LIS" },
              { name: "date", example: "2027-12-14" },
              { name: "passengers", type: "number", required: false, default: 1, example: 1 },
            ],
            response: { extract: "flights", pick: ["airline", "price", "durationMinutes", "stops"] },
          },
          {
            name: "priceCalendar",
            description: "flight price calendar",
            readOnly: true,
            trigger: { url: `${base}/flights?from={origin}&to={destination}&date={date}` },
            request: {
              method: "GET",
              url: `${base}/api/flights?from=AMS&to=LIS&date=2027-12-14`,
              headers: {},
            },
            slots: [
              { param: "origin", at: ["query:from"] },
              { param: "destination", at: ["query:to"] },
              { param: "date", at: ["query:date"] },
            ],
            params: [
              { name: "origin", example: "AMS" },
              { name: "destination", example: "LIS" },
              { name: "date", example: "2027-12-14" },
            ],
            response: { extract: "flights" },
          },
          {
            name: "bookFlight",
            description: "book a flight",
            readOnly: false,
            trigger: { url: `${base}/flights` },
            request: {
              method: "POST",
              url: `${base}/api/book`,
              headers: { "content-type": "application/json" },
              body: "{}",
            },
            params: [],
          },
        ],
      }),
    );

    const catalog = createPilotCatalog();
    const matches = await catalog.lookup("pilotfx");
    assert.ok(matches.some((m) => m.site === "pilotfx" && m.baseUrl === base));
    assert.ok((await catalog.lookup("Pilot Fixture")).some((m) => m.site === "pilotfx"));
    const fromContext = await catalog.context("flight search fixture", "flight");
    assert.ok(
      fromContext.some((m) => m.site === "pilotfx"),
      JSON.stringify(fromContext),
    );

    const ops = catalog.operations("pilotfx");
    const task = parseTask("book the cheapest flight from SFO to Miami on December 14th 2027", { now: NOW });
    const picked = chooseOperation(ops, task)!;
    assert.equal(picked.operation.name, "searchFlights");
    assert.deepEqual(picked.args, {
      origin: "SFO",
      destination: "Miami",
      date: "2027-12-14",
      passengers: 1,
    });
    assert.equal(
      catalog.pageUrl?.("pilotfx", picked.operation, picked.args),
      `${base}/flights?from=SFO&to=Miami&date=2027-12-14&passengers=1`,
    );
    const called = await catalog.call("pilotfx", "searchFlights", picked.args);
    assert.equal(called.ok, true, called.reason);
    const options = extractTravelOptions(called.data, "flight");
    assert.equal(options.length, 2);
    assert.equal(options.find((o) => o.airline === "United")?.price, 199);
    const refused = await catalog.call("pilotfx", "bookFlight", {});
    assert.equal(refused.ok, false);
    assert.match(refused.reason ?? "", /write/i);

    const pageSnap = snap({
      url: `${base}/flights?from=SFO&to=Miami&date=2027-12-14&passengers=1`,
      title: "Pilot Fixture",
      fields: [field("#origin", "From"), field("#destination", "To"), field("#when", "Departure date")],
      actions: [{ selector: "#search", text: "Search flights" }],
    });
    const saved = catalog.recordGuide(pageSnap.url, pageSnap);
    assert.equal(saved.origin, `127.0.0.1:${port}`);
    const dir = join(specHome, "pilot", "guides");
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    const raw = readFileSync(join(dir, files[0]!), "utf8");
    const parsedGuide = JSON.parse(raw) as SiteGuide;
    assert.equal(parsedGuide.hints.fields.find((f) => f.purpose === "origin")?.selector, "#origin");
    assert.equal(parsedGuide.hints.fields.find((f) => f.purpose === "destination")?.selector, "#destination");
    assert.equal(parsedGuide.hints.fields.find((f) => f.purpose === "date")?.selector, "#when");
    assert.equal(parsedGuide.hints.actions[0]?.selector, "#search");
    assert.ok(!raw.includes("SFO") && !raw.includes("Miami"), "guides never store field values");

    const reopened = createPilotCatalog();
    const reused = reopened.guide(`${base}/flights?other=1&from=LAX`);
    assert.ok(reused);
    assert.equal(reused.hints.fields.length, 3);
    assert.equal(reused.hints.actions[0]?.selector, "#search");
  } finally {
    if (previousHome === undefined) delete process.env.API_ANYTHING_HOME;
    else process.env.API_ANYTHING_HOME = previousHome;
    rmSync(specHome, { recursive: true, force: true });
    await site.close();
  }
});

/* ---------------------------------------------------------------------- CLI */

test("CLI browser command prints one JSON line, serves the panel and exits 0 on SIGTERM", async () => {
  const home = mkdtempSync(join(tmpdir(), "aa-pilot-cli-"));
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "browser", "--no-open", "--port", "0"], {
    cwd: ROOT,
    env: { ...process.env, API_ANYTHING_HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const rl = createInterface({ input: child.stdout });
  try {
    const line = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for browser startup: ${stderr}`)), 20_000);
      rl.once("line", (l) => {
        clearTimeout(timer);
        resolve(l);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`CLI exited early (${code}): ${stderr}`));
      });
    });
    const info = JSON.parse(line) as { ok: boolean; url: string; address: string; port: number };
    assert.equal(info.ok, true);
    assert.match(info.address, /^http:\/\/127\.0\.0\.1:\d+$/);
    const address = new URL(info.address);
    assert.equal(info.port, Number(address.port));
    const panel = new URL(info.url);
    assert.equal(panel.origin, info.address);
    assert.equal(panel.pathname, "/");
    const token = decodeURIComponent(panel.hash.replace(/^#token=/, ""));
    assert.ok(token.length >= 16);

    const page = await fetch(`${info.address}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /EMERGENCY STOP/);
    const stateRes = await fetch(`${info.address}/api/state`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as { ok: boolean; state: { status: string } };
    assert.equal(state.ok, true);
    assert.equal(state.state.status, "idle");

    child.kill("SIGTERM");
    const [code, signal] = await once(child, "exit");
    // Windows stops a child at once for SIGTERM instead of delivering Node's handler.
    if (process.platform === "win32") assert.ok(code === 0 || signal === "SIGTERM");
    else assert.equal(code, 0);
  } finally {
    rl.close();
    if (child.exitCode === null) child.kill("SIGKILL");
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI help lists the browser command and its flags", () => {
  const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "browser", "--help"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /api-anything browser \[--port 8790\]/);
  assert.match(r.stdout, /--origin/);
  const usage = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--help"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(usage.status, 0, usage.stderr);
  assert.match(usage.stdout, /api-anything browser/);
});

/* --------------------------------------------------------------- Playwright */

async function startLocalAir(opts: { login?: boolean } = {}) {
  const writes: URLSearchParams[] = [];
  const searches: URLSearchParams[] = [];
  const page = (body: string) =>
    `<!doctype html><html><head><title>Local Air</title></head><body>${body}</body></html>`;
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://fixture");
    const send = (body: string) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(body);
    };
    if (u.pathname === "/api/flights") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          flights: [
            { airline: "Delta Air Lines", price: 240, durationMinutes: 180, stops: 0 },
            { airline: "United", price: 199, durationMinutes: 300, stops: 1 },
          ],
        }),
      );
      return;
    }
    if (u.pathname === "/login") {
      send(
        page(`<h1>Sign in</h1>
          <label for="pw">Password</label><input id="pw" type="password" name="password" autocomplete="current-password">
          <button type="button">Sign in</button>`),
      );
      return;
    }
    if (u.pathname === "/flights") {
      if (opts.login && !(req.headers.cookie ?? "").includes("signed_in=1")) {
        send(
          page(`<h1>Sign in</h1>
          <label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="current-password">
          <button type="button">Sign in</button>
          <script>setTimeout(function () { document.cookie = "signed_in=1; path=/"; location.href = "/flights"; }, 5000);</script>`),
        );
        return;
      }
      send(
        page(`<h1>Search flights</h1>
        <form id="search-form" action="/results" method="get">
          <label for="origin">From</label><input id="origin" name="from" placeholder="Origin city or airport">
          <label for="destination">To</label><input id="destination" name="to" placeholder="Destination city">
          <label for="depart">Departure date</label><input id="depart" name="date" type="date">
          <label for="pax">Passengers</label><select id="pax" name="passengers"><option value="1">1 adult</option><option value="2">2 adults</option><option value="3">3 adults</option></select>
          <button id="search-btn" type="submit">Search flights</button>
        </form>`),
      );
      return;
    }
    if (u.pathname === "/results") {
      searches.push(u.searchParams);
      const passengers = u.searchParams.get("passengers") ?? "1";
      send(
        page(`<h1>Flights</h1>
        <p>${u.searchParams.get("from")} to ${u.searchParams.get("to")} on ${u.searchParams.get("date")} for ${passengers}</p>
        <article class="flight-row" data-testid="result-row">
          <div>Delta Air Lines</div><div>08:00 – 11:00</div><div>nonstop</div><span class="price">$240</span>
          <button type="button" onclick="location.href='/checkout?airline=delta&passengers=${passengers}'">Select</button>
        </article>
        <article class="flight-row" data-testid="result-row">
          <div>United</div><div>09:00 – 13:00</div><div>1 stop</div><span class="price">$199</span>
          <button type="button" onclick="location.href='/checkout?airline=united&passengers=${passengers}'">Select</button>
        </article>`),
      );
      return;
    }
    if (u.pathname === "/checkout") {
      const airline = u.searchParams.get("airline") ?? "delta";
      const passengers = u.searchParams.get("passengers") ?? "1";
      send(
        page(`<h1>Review your trip</h1>
        <p>${airline === "united" ? "United" : "Delta Air Lines"} · ${passengers} passenger(s)</p>
        <button id="continue-btn" type="button" onclick="location.href='/payment?airline=${airline}&passengers=${passengers}'">Continue to payment</button>`),
      );
      return;
    }
    if (u.pathname === "/payment") {
      send(
        page(`<h1>Payment</h1>
        <form action="/api/book" method="post">
          <input type="hidden" name="airline" value="${u.searchParams.get("airline") ?? "delta"}">
          <input type="hidden" name="passengers" value="${u.searchParams.get("passengers") ?? "1"}">
          <label for="card">Card number</label><input id="card" name="cardNumber" autocomplete="cc-number">
          <label for="cvc">Security code</label><input id="cvc" name="cvc">
          <button id="place-order" type="submit">Place order</button>
        </form>`),
      );
      return;
    }
    if (u.pathname === "/api/book" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        writes.push(form);
        send(
          page(
            `<h1>Booking confirmed</h1><p>Confirmation number LOC123. ${form.get("airline")} for ${form.get("passengers")} passenger(s).</p>`,
          ),
        );
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    writes,
    searches,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function writeLocalAirSpec(base: string): void {
  saveSite(
    parseSite({
      name: "localfx",
      displayName: "Local Air",
      baseUrl: base,
      description: "local flight search and booking fixture",
      operations: [
        {
          name: "searchFlights",
          description: "search flights by origin destination date and passengers",
          readOnly: true,
          trigger: { url: `${base}/flights?from={origin}&to={destination}&date={date}&passengers={passengers}` },
          request: {
            method: "GET",
            url: `${base}/api/flights?from=AMS&to=LIS&date=2027-12-14&passengers=1`,
            headers: {},
          },
          slots: [
            { param: "origin", at: ["query:from"] },
            { param: "destination", at: ["query:to"] },
            { param: "date", at: ["query:date"] },
            { param: "passengers", at: ["query:passengers"] },
          ],
          params: [
            { name: "origin", example: "AMS" },
            { name: "destination", example: "LIS" },
            { name: "date", example: "2027-12-14" },
            { name: "passengers", type: "number", required: false, default: 1, example: 1 },
          ],
          response: { extract: "flights", pick: ["airline", "price", "durationMinutes", "stops"] },
        },
        {
          name: "bookFlight",
          description: "book a flight",
          readOnly: false,
          trigger: { url: `${base}/flights` },
          request: {
            method: "POST",
            url: `${base}/api/book`,
            headers: { "content-type": "application/json" },
            body: "{}",
          },
          params: [],
        },
      ],
    }),
  );
}

describe("Playwright pilot driver", { skip: !browserAvailable() && "no Chromium browser installed" }, () => {
  test("snapshots forms and results, fills and selects, clicks rows, and refuses password/card fields", async () => {
    const site = await startLocalAir();
    const browser = createPlaywrightPilot({ headless: true });
    const ctrl = new AbortController();
    try {
      const first = await browser.open(`${site.base}/flights`, ctrl.signal);
      assert.equal(first.login, false);
      assert.deepEqual(
        first.fields.map((f) => [f.label, f.type]),
        [
          ["From", "text"],
          ["To", "text"],
          ["Departure date", "date"],
          ["Passengers", "select"],
        ],
      );
      const byLabel = (label: string) => {
        const found = first.fields.find((f) => f.label === label);
        assert.ok(found, `no field labelled ${label}`);
        return found;
      };
      await browser.fill(byLabel("From").selector, "SFO", ctrl.signal);
      await browser.fill(byLabel("To").selector, "Miami", ctrl.signal);
      await browser.fill(byLabel("Departure date").selector, "2027-12-14", ctrl.signal);
      await browser.select(byLabel("Passengers").selector, "2", ctrl.signal);
      const filled = await browser.snapshot(ctrl.signal);
      assert.ok(filled.fields.every((f) => f.filled));
      for (const f of filled.fields) assert.ok(!("value" in f), "snapshots never carry field values");
      const search = filled.actions.find((a) => a.text === "Search flights");
      assert.ok(search);

      const results = await browser.click(search.selector, ctrl.signal);
      assert.match(results.url, /\/results\?/);
      assert.ok(results.results.length >= 2, JSON.stringify(results.results));
      assert.ok(results.results.some((r) => /Delta/.test(r.text) && /240/.test(r.text)));
      const dom = extractDomOptions(results, "flight");
      assert.ok(dom.some((o) => o.price === 199 && /United/.test(o.airline ?? "")));
      const united = dom.find((o) => o.price === 199)!;
      assert.ok(united.selector);

      const checkout = await browser.click(united.selector, ctrl.signal);
      assert.match(checkout.url, /\/checkout/);
      const next = checkout.actions.find((a) => /Continue to payment/i.test(a.text));
      assert.ok(next);
      const payment = await browser.click(next.selector, ctrl.signal);
      assert.equal(payment.payment, true);
      const card = payment.fields.find((f) => /card/i.test(`${f.label} ${f.name ?? ""}`));
      assert.ok(card);
      await assert.rejects(browser.fill(card.selector, "4111111111111111", ctrl.signal), /password or payment/);
      assert.equal(payment.fields.find((f) => f.selector === card.selector)?.filled, false);

      const login = await browser.open(`${site.base}/login`, ctrl.signal);
      assert.equal(login.login, true);
      const password = login.fields.find((f) => f.type === "password");
      assert.ok(password);
      await assert.rejects(browser.fill(password.selector, "secret", ctrl.signal), /password or payment/);
    } finally {
      await browser.close();
      await site.close();
    }
  });
});

function waitUiStatus(page: Page, status: string) {
  return page.waitForFunction(
    (wanted) => document.getElementById("status-badge")?.textContent?.trim() === wanted,
    status,
  );
}

async function waitUiPrompt(page: Page, text: RegExp) {
  try {
    await page.waitForFunction((source) => {
      const card = document.getElementById("question-card");
      if (!card || card.hidden) return false;
      return new RegExp(source, "i").test(document.getElementById("question-prompt")?.textContent ?? "");
    }, text.source);
  } catch (error) {
    console.error(
      "UI on timeout:",
      await page.locator("#status-badge").innerText(),
      await page.locator("#status-text").innerText(),
      await page.locator("#events").innerText(),
    );
    throw error;
  }
}

async function withLocalPilotUi(
  fn: (ctx: {
    site: Awaited<ReturnType<typeof startLocalAir>>;
    served: Awaited<ReturnType<typeof servePilot>>;
    uiBrowser: Awaited<ReturnType<typeof chromium.launch>>;
  }) => Promise<void>,
  opts: { origin?: string; login?: boolean } = {},
): Promise<void> {
  const site = await startLocalAir({ ...(opts.login ? { login: true } : {}) });
  const home = mkdtempSync(join(tmpdir(), "aa-pilot-e2e-"));
  const previous = process.env.API_ANYTHING_HOME;
  process.env.API_ANYTHING_HOME = home;
  let served: Awaited<ReturnType<typeof servePilot>> | undefined;
  let uiBrowser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    writeLocalAirSpec(site.base);
    served = await servePilot({ port: 0, ...(opts.origin ? { origin: opts.origin } : {}), headless: true });
    uiBrowser = await chromium.launch({ executablePath: browserChoice()?.bin, headless: true });
    await fn({ site, served, uiBrowser });
  } finally {
    await uiBrowser?.close().catch(() => {});
    await served?.close().catch(() => {});
    await site.close();
    if (previous === undefined) delete process.env.API_ANYTHING_HOME;
    else process.env.API_ANYTHING_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
}

describe("browser pilot end to end in Chromium", {
  skip: !browserChoice()?.bin && "no Chromium browser installed",
}, () => {
  test("control panel UI: missing details, airline choice, payment pause, final confirmation", async () => {
    await withLocalPilotUi(async ({ site, served, uiBrowser }) => {
      const page = await uiBrowser.newPage({ viewport: { width: 1000, height: 900 } });
      const consoleErrors: string[] = [];
      page.on("pageerror", (error) => consoleErrors.push(error.message));
      try {
        await page.goto(served.panelUrl, { waitUntil: "domcontentloaded" });
        await waitUiStatus(page, "idle");
        assert.ok(!page.url().includes("token="), "the token is removed from the address bar");
        assert.equal(await page.evaluate(() => sessionStorage.getItem("apiAnythingPilotToken")), served.token);
        const stopBar = await page.locator("#stop-button").evaluate((el) => {
          const button = getComputedStyle(el);
          const bar = getComputedStyle(el.parentElement as HTMLElement);
          return {
            position: bar.position,
            bottom: bar.bottom,
            background: button.backgroundColor,
            text: el.textContent ?? "",
          };
        });
        assert.equal(stopBar.position, "fixed");
        assert.equal(stopBar.bottom, "0px");
        assert.match(stopBar.background, /rgb\(200, 30, 30\)/);
        assert.match(stopBar.text, /EMERGENCY STOP/);

        await page.locator("#task-input").fill("book me 2 plane tickets to Miami Florida");
        await page.locator("#start-button").click();
        await waitUiPrompt(page, /Which site/i);
        await page.locator("#question-options button", { hasText: "Local Air" }).click();
        await waitUiPrompt(page, /flying from/i);
        assert.match(await page.locator("#intent").innerText(), /2 tickets/i);
        await page.locator("#text-answer").fill("SFO");
        await page.locator("#text-answer-form button[type=submit]").click();
        await waitUiPrompt(page, /what date/i);
        await page.locator("#text-answer").fill("December 14th 2027");
        await page.locator("#text-answer-form button[type=submit]").click();
        await waitUiPrompt(page, /Which airline/i);
        assert.deepEqual(await page.locator("#question-options button").allInnerTexts(), [
          "Delta Air Lines\nfrom $240",
          "United\nfrom $199",
          "Any airline\nUse the cheapest option across all airlines",
        ]);
        await page.locator("#question-options button", { hasText: "United" }).click();
        await waitUiPrompt(page, /payment details/i);
        await page.locator("#question-options button", { hasText: "I have finished payment" }).click();
        await waitUiPrompt(page, /final purchase/i);
        assert.equal(site.writes.length, 0, "nothing is ordered before the final confirmation");
        const finalPrompt = await page.locator("#question-prompt").innerText();
        assert.match(finalPrompt, /United — \$199 for 2 passengers/);
        assert.doesNotMatch(finalPrompt, /\$199.*\$199/);
        await page.locator("#question-options button", { hasText: "Confirm and place order" }).click();
        await waitUiStatus(page, "done");
        await page.locator("#result-card").waitFor({ state: "visible" });
        const summary = await page.locator("#result-summary").innerText();
        assert.match(summary, /confirmation/i);
        assert.match(summary, /United/);
        assert.equal(await page.locator("#question-card").isHidden(), true);
        assert.equal(site.writes.length, 1, "the order is sent once");
        const order = site.writes[0]!;
        assert.equal(order.get("airline"), "united");
        assert.equal(order.get("passengers"), "2");
        assert.equal(order.get("cardNumber"), "", "the pilot never types card details");
        assert.equal(order.get("cvc"), "");
        assert.equal(site.searches.length, 1);
        assert.deepEqual(Object.fromEntries(site.searches[0]!), {
          from: "SFO",
          to: "Miami Florida",
          date: "2027-12-14",
          passengers: "2",
        });
        const events = await page.locator("#events .event").allInnerTexts();
        assert.ok(events.some((event) => /book me 2 plane tickets/.test(event)));
        assert.ok(events.some((event) => /Which airline/.test(event)));
        assert.ok(events.some((event) => /site shows a confirmation/i.test(event)));
        assert.deepEqual(consoleErrors, []);
      } finally {
        await page.close();
      }
    });
  });

  test("control panel UI: simulated voice stop, typed stop, and the emergency stop button", async () => {
    await withLocalPilotUi(
      async ({ site, served, uiBrowser }) => {
        const page = await uiBrowser.newPage({ viewport: { width: 1000, height: 900 } });
        const consoleErrors: string[] = [];
        page.on("pageerror", (error) => consoleErrors.push(error.message));
        await page.addInitScript(`
        window.__fakeSay = function (transcript) {
          var r = [{ transcript: transcript }];
          r.isFinal = true;
          window.__fakeRecognition.onresult({ resultIndex: 0, results: [r] });
        };
        (function () {
          function FakeRecognition() { this.continuous = false; this.interimResults = false; this.lang = ""; }
          FakeRecognition.prototype.start = function () { window.__fakeRecognition = this; if (this.onstart) this.onstart(); };
          FakeRecognition.prototype.stop = function () { window.__fakeStopCalls = (window.__fakeStopCalls || 0) + 1; if (this.onend) this.onend(); };
          window.SpeechRecognition = FakeRecognition;
        })();
      `);
        try {
          await page.goto(served.panelUrl, { waitUntil: "domcontentloaded" });
          await waitUiStatus(page, "idle");

          assert.equal(await page.locator("#mic-button").isDisabled(), false);
          await page.locator("#mic-button").click();
          assert.equal(await page.locator("#mic-button").getAttribute("aria-pressed"), "true");
          assert.match(await page.locator("#voice-status").innerText(), /Listening/);
          await page.evaluate(`window.__fakeSay("book me 2 plane tickets to Miami Florida")`);
          await waitUiPrompt(page, /Which site/i);
          await page.locator("#question-options button", { hasText: "Local Air" }).click();
          await waitUiPrompt(page, /what date/i);
          assert.match(await page.locator("#voice-status").innerText(), /starting/i);
          await page.evaluate(`window.__fakeSay("stop")`);
          assert.ok(
            await page.evaluate("window.__fakeStopCalls >= 1"),
            "voice stop stops recognition before any request",
          );
          await waitUiStatus(page, "stopped");
          assert.equal(await page.locator("#status-text").innerText(), "Stopped by voice command.");
          assert.equal(await page.locator("#question-card").isHidden(), true);
          assert.match(await page.locator("#voice-status").innerText(), /stopping/i);
          assert.equal(await page.locator("#mic-button").getAttribute("aria-pressed"), "false");

          await page.locator("#task-input").fill("go to localfx and book me 2 plane tickets to Miami Florida");
          await page.locator("#start-button").click();
          await waitUiPrompt(page, /what date/i);
          await page.locator("#task-input").fill("stop");
          await page.locator("#start-button").click();
          await waitUiStatus(page, "stopped");
          assert.equal(await page.locator("#status-text").innerText(), "Automation stopped.");
          assert.equal(await page.locator("#question-card").isHidden(), true);

          await page
            .locator("#task-input")
            .fill("go to localfx and book the cheapest flight from here to Miami Florida on December 14th 2027");
          await page.locator("#start-button").click();
          await waitUiPrompt(page, /payment details/i);
          assert.equal(site.writes.length, 0);
          await page.locator("#stop-button").click();
          await waitUiStatus(page, "stopped");
          assert.equal(await page.locator("#status-text").innerText(), "Stopped with the emergency stop button.");
          assert.equal(await page.locator("#question-card").isHidden(), true);
          assert.match(await page.locator("#events .event-stopped").last().innerText(), /stop button/i);
          assert.equal(site.writes.length, 0, "stopping at payment never places the order");
          assert.deepEqual(consoleErrors, []);
        } finally {
          await page.close();
        }
      },
      { origin: "SFO" },
    );
  });

  test("control panel UI: sign-in pause with “I have logged in” continues the booking flow", async () => {
    await withLocalPilotUi(
      async ({ site, served, uiBrowser }) => {
        const page = await uiBrowser.newPage({ viewport: { width: 1000, height: 900 } });
        const consoleErrors: string[] = [];
        page.on("pageerror", (error) => consoleErrors.push(error.message));
        try {
          await page.goto(served.panelUrl, { waitUntil: "domcontentloaded" });
          await waitUiStatus(page, "idle");
          await page
            .locator("#task-input")
            .fill("go to localfx and book the cheapest flight from here to Miami Florida on December 14th 2027");
          await page.locator("#start-button").click();
          await waitUiPrompt(page, /needs you to sign in/i);
          assert.match((await page.locator("#question-kind").textContent()) ?? "", /sign in needed/i);
          assert.match(await page.locator("#login-button").innerText(), /I have logged in/);
          assert.equal(await page.locator("#question-options button").count(), 0);
          // The fixture's login page finishes sign-in itself after 5 s (as a user would in the opened window).
          await page.waitForTimeout(5300);
          await page.locator("#login-button").click();
          await waitUiPrompt(page, /payment details/i);
          assert.equal(site.writes.length, 0);
          const events = await page.locator("#events .event").allInnerTexts();
          assert.ok(events.some((event) => /Sign-in confirmed/i.test(event)));
          await page.locator("#stop-button").click();
          await waitUiStatus(page, "stopped");
          assert.equal(site.writes.length, 0);
          assert.deepEqual(consoleErrors, []);
        } finally {
          await page.close();
        }
      },
      { origin: "SFO", login: true },
    );
  });
});
