/**
 * Logic-based browser pilot. A user's words become a small task object, api-anything's catalog
 * supplies the site, operations and page hints, and every missing or ambiguous choice goes back to
 * the user as a multiple-choice question. No model runs here. The browser never types a password
 * or card number, and the final purchase button waits for an explicit confirmation.
 */
import { randomUUID } from "node:crypto";
import {
  chooseOperation,
  extractDomOptions,
  extractTravelOptions,
  type FieldRole,
  fillTemplate,
  formatPrice,
  guideHints,
  humanDate,
  isPaymentField,
  isStopCommand,
  parseDateText,
  parseTask,
  roleOfAction,
  roleOfField,
  type TravelOption,
} from "./pilot-parse.js";

export type TaskKind = "flight" | "hotel" | "generic";
export type TaskAction = "book" | "search" | "open" | "unknown";

export interface PilotTask {
  text: string;
  action: TaskAction;
  kind: TaskKind;
  site?: string;
  url?: string;
  from?: string;
  to?: string;
  date?: string;
  returnDate?: string;
  passengers?: number;
  preference?: "cheapest" | "fastest";
  airline?: string;
}

export interface PilotOption {
  id: string;
  label: string;
  description?: string;
  value?: string;
}

export interface PilotQuestion {
  id: string;
  kind: "choice" | "text" | "login" | "purchase" | "payment";
  prompt: string;
  options: PilotOption[];
  allowText?: boolean;
  placeholder?: string;
  hint?: string;
}

export type PilotEventType =
  | "user"
  | "status"
  | "action"
  | "question"
  | "login"
  | "answer"
  | "result"
  | "stopped"
  | "error"
  | "done";

export interface PilotEvent {
  seq: number;
  at: string;
  type: PilotEventType;
  text: string;
  data?: Record<string, unknown>;
}

export type PilotStatus = "idle" | "running" | "waiting" | "needs_login" | "stopped" | "done" | "error";

export interface PilotResult {
  summary: string;
  site?: string;
  url?: string;
  confirmed?: boolean;
  option?: { label: string; description?: string };
}

export interface PilotState {
  id?: string;
  status: PilotStatus;
  statusText: string;
  taskText?: string;
  intent?: PilotTask;
  site?: string;
  siteTitle?: string;
  url?: string;
  question?: PilotQuestion;
  events: PilotEvent[];
  result?: PilotResult;
  error?: string;
  context?: {
    site?: string;
    source?: "api" | "guide";
    operations?: string[];
  };
  learnedSites: string[];
}

export interface PilotField {
  selector: string;
  label: string;
  name?: string;
  type: string;
  placeholder?: string;
  autocomplete?: string;
  filled: boolean;
}

export interface PilotAction {
  selector: string;
  text: string;
  kind?: "button" | "link";
  href?: string;
}

export interface PilotResultItem {
  selector: string;
  text: string;
  href?: string;
}

export interface PilotSnapshot {
  url: string;
  title: string;
  text: string;
  fields: PilotField[];
  actions: PilotAction[];
  results: PilotResultItem[];
  /** the page asks for a password or is a sign-in route */
  login: boolean;
  /** the page shows card or payment fields */
  payment: boolean;
}

/** The browser surface the pilot drives. The HTTP layer, tests and Playwright all use this shape. */
export interface PilotBrowser {
  open(url: string, signal: AbortSignal): Promise<PilotSnapshot>;
  snapshot(signal: AbortSignal): Promise<PilotSnapshot>;
  click(selector: string, signal: AbortSignal): Promise<PilotSnapshot>;
  fill(selector: string, value: string, signal: AbortSignal): Promise<void>;
  select(selector: string, value: string, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

export interface PilotParamInfo {
  name: string;
  required?: boolean;
  default?: unknown;
  type?: string;
  description?: string;
  hint?: string;
  pattern?: string;
  enum?: string[];
  example?: unknown;
}

export interface PilotOperationInfo {
  name: string;
  description?: string;
  readOnly: boolean;
  triggerUrl?: string;
  params: PilotParamInfo[];
}

export interface PilotSiteCandidate {
  site: string;
  title?: string;
  baseUrl?: string;
  description?: string;
  hosts?: string[];
}

export interface PilotHints {
  fields: { purpose: FieldRole; selector: string; label?: string }[];
  actions: { purpose: "search"; selector: string; text?: string }[];
}

export interface SiteGuide {
  origin: string;
  title?: string;
  hints: PilotHints;
  learnedAt: string;
}

export interface PilotCallResult {
  ok: boolean;
  data?: unknown;
  reason?: string;
}

export interface PilotCatalog {
  context(query: string, kind: TaskKind): Promise<PilotSiteCandidate[]> | PilotSiteCandidate[];
  lookup(text: string): Promise<PilotSiteCandidate[]> | PilotSiteCandidate[];
  /** Names a task may start with: installed and bundled site names and display names, except sites flagged `genericName` (ordinary words such as trip or steam). */
  names?(): string[];
  install?(site: string): Promise<PilotSiteCandidate | undefined>;
  operations(site: string): PilotOperationInfo[];
  call(site: string, op: string, args: Record<string, unknown>): Promise<PilotCallResult>;
  guide(url: string): SiteGuide | undefined;
  recordGuide(url: string, snapshot: PilotSnapshot): SiteGuide;
  pageUrl?(site: string, operation: PilotOperationInfo | undefined, args: Record<string, unknown>): string | undefined;
}

export interface PilotDeps {
  browser: PilotBrowser;
  catalog: PilotCatalog;
  /** what "here" means when the user does not give a starting place */
  origin?: string;
  now?: () => Date;
}

export interface StartOptions {
  origin?: string;
  voice?: boolean;
}

export interface AnswerInput {
  optionId?: string;
  text?: string;
}

export class PilotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PilotError";
  }
}

export class PilotBusyError extends PilotError {
  constructor(message = "A task is already running. Stop it first.") {
    super(message);
    this.name = "PilotBusyError";
  }
}

class PilotStopped extends Error {
  constructor(message = "Stopped.") {
    super(message);
    this.name = "PilotStopped";
  }
}

const STOPPED = new PilotStopped();
const MAX_EVENTS = 250;
const MAX_LOOP = 16;

interface Waiting {
  question: PilotQuestion;
  resolve: (value: string) => void;
  reject: (error: unknown) => void;
}

function throwIfStopped(signal: AbortSignal): void {
  if (signal.aborted) throw STOPPED;
}

/** Await a promise, but let an emergency stop end the wait at once. */
function untilAborted<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(STOPPED);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(STOPPED);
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

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

const titleOf = (site: PilotSiteCandidate): string => site.title || site.site;

function defaultSiteUrl(name: string): string {
  const host = name
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/[^a-z0-9.-]+/g, "");
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)) return `https://${host.startsWith("www.") ? host : `www.${host}`}`;
  return `https://www.${host}.com`;
}

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "option"
  );
}

function asUrl(value: string | undefined, base?: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value, base);
    return /^https?:$/.test(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function hostSiteLike(text: string): string | undefined {
  const trimmed = text.trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9-]{1,30}$/.test(trimmed)) return trimmed;
  if (trimmed.length <= 80 && !trimmed.includes("..") && /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(trimmed))
    return trimmed.replace(/^www\./, "");
  return undefined;
}

function summarizeTask(task: PilotTask): string {
  const parts: string[] = [];
  if (task.action !== "unknown") parts.push(task.action);
  if (task.passengers && task.kind === "flight")
    parts.push(`${task.passengers} ticket${task.passengers === 1 ? "" : "s"}`);
  if (task.kind !== "generic") parts.push(task.kind);
  if (task.from) parts.push(`from ${task.from}`);
  if (task.to) parts.push(`to ${task.to}`);
  if (task.date) parts.push(`on ${task.date}`);
  if (task.returnDate) parts.push(`returning ${task.returnDate}`);
  if (task.airline) parts.push(`airline ${task.airline}`);
  if (task.preference) parts.push(task.preference);
  if (task.site) parts.push(`on ${task.site}`);
  return parts.join(" ") || task.text;
}

function optionText(option: TravelOption): string {
  return option.description ? `${option.label} (${option.description})` : option.label;
}

function resultOf(
  site: PilotSiteCandidate,
  url: string,
  chosen: TravelOption,
  summary: string,
  confirmed?: boolean,
): PilotResult {
  return {
    summary,
    site: site.site,
    url,
    ...(confirmed !== undefined ? { confirmed } : {}),
    option: { label: chosen.label, ...(chosen.description ? { description: chosen.description } : {}) },
  };
}

/** One running task at a time. State is immutable snapshots for the UI and HTTP surface. */
export class Pilot {
  private browser: PilotBrowser;
  private catalog: PilotCatalog;
  private defaultOrigin?: string;
  private now: () => Date;
  private state: PilotState = { status: "idle", statusText: "Ready.", events: [], learnedSites: [] };
  private events: PilotEvent[] = [];
  private seq = 0;
  private runId: string | undefined;
  private controller: AbortController | undefined;
  private pending: Waiting | undefined;
  private done: Promise<void> = Promise.resolve();
  private closed: Promise<void> = Promise.resolve();

  constructor(deps: PilotDeps) {
    this.browser = deps.browser;
    this.catalog = deps.catalog;
    this.defaultOrigin = deps.origin;
    this.now = deps.now ?? (() => new Date());
  }

  snapshot(): PilotState {
    return structuredClone(this.state);
  }

  /** Start a task, or treat "stop" as the voice stop command. */
  submit(text: string, opts: StartOptions = {}): PilotState {
    if (isStopCommand(text)) return this.stop("voice", "stop command");
    return this.start(text, opts);
  }

  start(text: string, opts: StartOptions = {}): PilotState {
    const taskText = typeof text === "string" ? text.trim() : "";
    if (!taskText) throw new PilotError("Say or type a task first.");
    if (taskText.length > 4000) throw new PilotError("The task is too long. Keep it under 4000 characters.");
    if (this.active()) throw new PilotBusyError();
    if (isStopCommand(taskText)) return this.stop(opts.voice ? "voice" : "api", "stop command");

    const runId = randomUUID();
    const controller = new AbortController();
    this.runId = runId;
    this.controller = controller;
    this.pending = undefined;
    this.events = [];
    this.seq = 0;
    this.state = {
      id: runId,
      status: "running",
      statusText: "Starting…",
      taskText,
      events: this.events,
      learnedSites: [],
    };
    this.emit("user", taskText, opts.voice ? { voice: true } : undefined);

    const run = this.execute(taskText, opts, controller.signal, runId)
      .then(() => {
        if (this.runId !== runId || controller.signal.aborted) return;
        if (this.state.status !== "done") {
          this.state.status = "done";
          this.state.statusText = this.state.result?.summary ?? "Task finished.";
          this.emit("done", this.state.statusText);
        }
      })
      .catch((error: unknown) => {
        if (this.runId !== runId) return;
        if (error instanceof PilotStopped || controller.signal.aborted) {
          if (this.state.status !== "stopped") {
            this.state.status = "stopped";
            const message =
              error instanceof PilotStopped && error.message !== "Stopped." ? error.message : "Automation stopped.";
            this.state.statusText = message;
            this.state.result = undefined;
            this.emit("stopped", message);
          }
          return;
        }
        const message = (error as Error)?.message?.split("\n")[0] || "The task failed.";
        this.state.status = "error";
        this.state.statusText = message;
        this.state.error = message;
        this.state.result = undefined;
        this.emit("error", message);
      })
      .finally(() => {
        if (this.runId === runId) {
          this.state.question = undefined;
          this.pending = undefined;
          this.controller = undefined;
        }
      });
    this.done = run;
    return this.snapshot();
  }

  /** Wait for the current task to finish, fail or stop. */
  async wait(): Promise<PilotState> {
    await this.done;
    return this.snapshot();
  }

  answer(questionId: string, input: AnswerInput): PilotState {
    const waiting = this.pending;
    const question = this.state.question;
    if (!waiting || !question || waiting.question.id !== questionId || question.id !== questionId)
      throw new PilotError("That question is no longer active.");
    let value: string;
    let label: string;
    if (input.optionId !== undefined) {
      const option = question.options.find((o) => o.id === input.optionId);
      if (!option) throw new PilotError("Choose one of the listed options.");
      value = option.value ?? option.id;
      label = option.label;
    } else if (question.allowText && typeof input.text === "string" && input.text.trim()) {
      value = input.text.trim().slice(0, 500);
      label = value;
    } else {
      throw new PilotError(
        question.allowText ? "Choose an option or type an answer." : "Choose one of the listed options.",
      );
    }
    this.pending = undefined;
    this.state.question = undefined;
    this.state.status = "running";
    this.state.statusText = "Working…";
    this.emit("answer", label, { questionId, ...(input.optionId !== undefined ? { optionId: input.optionId } : {}) });
    waiting.resolve(value);
    return this.snapshot();
  }

  /** The button labelled "I have logged in". */
  confirmLogin(questionId: string): PilotState {
    const question = this.state.question;
    if (question?.kind !== "login" || question.id !== questionId)
      throw new PilotError("There is no active sign-in prompt.");
    const option = question.options[0];
    if (!option) throw new PilotError("There is no active sign-in prompt.");
    return this.answer(questionId, { optionId: option.id });
  }

  /** Emergency stop: button, voice or API. It ends waits and closes the pilot's browser at once. */
  stop(source: "button" | "voice" | "api" = "api", reason?: string): PilotState {
    if (!this.active() && !this.controller && !this.pending) return this.snapshot();
    const message =
      source === "voice"
        ? "Stopped by voice command."
        : source === "button"
          ? "Stopped with the emergency stop button."
          : "Automation stopped.";
    this.controller?.abort();
    const waiting = this.pending;
    this.pending = undefined;
    this.state.question = undefined;
    this.state.status = "stopped";
    this.state.statusText = message;
    this.state.error = undefined;
    this.state.result = undefined;
    this.emit("stopped", reason && reason !== "stop command" ? `${message} (${reason})` : message, { source });
    waiting?.reject(STOPPED);
    this.closed = this.browser.close().catch(() => {});
    this.controller = undefined;
    return this.snapshot();
  }

  /** Release any browser or catalog resources when the control panel closes. */
  async close(): Promise<void> {
    this.stop("api");
    await this.closed;
    await this.browser.close().catch(() => {});
  }

  private active(): boolean {
    return ["running", "waiting", "needs_login"].includes(this.state.status);
  }

  private emit(type: PilotEventType, text: string, data?: Record<string, unknown>): void {
    const event: PilotEvent = {
      seq: ++this.seq,
      at: this.now().toISOString(),
      type,
      text,
      ...(data ? { data } : {}),
    };
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
  }

  private setStatus(status: PilotStatus, text: string): void {
    this.state.status = status;
    this.state.statusText = text;
  }

  private ask(question: Omit<PilotQuestion, "id">, signal: AbortSignal): Promise<string> {
    throwIfStopped(signal);
    return new Promise<string>((resolve, reject) => {
      const id = randomUUID();
      const full: PilotQuestion = { id, ...question };
      let settled = false;
      const onAbort = () => {
        if (this.pending?.question.id === id) this.pending = undefined;
        if (this.state.question?.id === id) this.state.question = undefined;
        fail(STOPPED);
      };
      const cleanup = () => signal.removeEventListener("abort", onAbort);
      const succeed = (value: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      this.pending = { question: full, resolve: succeed, reject: fail };
      signal.addEventListener("abort", onAbort, { once: true });
      this.state.question = full;
      this.setStatus(
        question.kind === "login" ? "needs_login" : "waiting",
        question.kind === "login"
          ? "Waiting for you to sign in."
          : question.kind === "purchase"
            ? "Waiting for your purchase confirmation."
            : question.kind === "payment"
              ? "Waiting for payment details."
              : "Waiting for your answer.",
      );
      this.emit(question.kind === "login" ? "login" : "question", question.prompt, {
        questionId: id,
        kind: question.kind,
        options: question.options,
      });
    });
  }

  private askChoice(
    prompt: string,
    choices: { label: string; description?: string; value?: string }[],
    signal: AbortSignal,
  ): Promise<string> {
    const used = new Set<string>();
    const options: PilotOption[] = choices.map((choice, index) => {
      let id = choice.value ? slug(choice.value) : `choice-${index + 1}`;
      while (used.has(id)) id = `${id}-${index + 1}`;
      used.add(id);
      return {
        id,
        label: choice.label,
        ...(choice.description ? { description: choice.description } : {}),
        value: choice.value ?? choice.label,
      };
    });
    return this.ask({ kind: "choice", prompt, options, allowText: false }, signal);
  }

  private askText(
    prompt: string,
    signal: AbortSignal,
    extra: { placeholder?: string; hint?: string } = {},
  ): Promise<string> {
    return this.ask({ kind: "text", prompt, options: [], allowText: true, ...extra }, signal);
  }

  private async askDate(prompt: string, signal: AbortSignal): Promise<string> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const raw = await this.askText(
        attempt === 0 ? prompt : `${prompt} I could not read that date. Type a date such as 2027-12-14.`,
        signal,
        { placeholder: "YYYY-MM-DD", hint: "a date in the future" },
      );
      const parsed = parseDateText(raw, this.now());
      if (parsed) return parsed;
    }
    throw new PilotError("I still could not read the date.");
  }

  private async resolveSite(task: PilotTask, signal: AbortSignal): Promise<PilotSiteCandidate> {
    const explicitUrl = task.url ? asUrl(task.url) : undefined;
    if (explicitUrl) {
      const host = hostOf(explicitUrl);
      let matches: PilotSiteCandidate[] = [];
      try {
        matches = await untilAborted(signal, Promise.resolve(this.catalog.lookup(explicitUrl)));
      } catch (error) {
        if (error instanceof PilotStopped) throw error;
      }
      if (matches[0]) {
        this.emit("status", `Using ${titleOf(matches[0])} from api-anything.`);
        return { ...matches[0], baseUrl: matches[0].baseUrl ?? new URL(explicitUrl).origin };
      }
      const derived = host
        .replace(/^www\./, "")
        .split(".")[0]!
        .toLowerCase();
      return { site: derived || "site", title: host, baseUrl: new URL(explicitUrl).origin };
    }

    let choices: PilotSiteCandidate[] = [];
    if (task.site) {
      const wanted = task.site.trim();
      choices = await untilAborted(signal, Promise.resolve(this.catalog.lookup(wanted)));
      if (!choices.length) {
        choices = await untilAborted(signal, Promise.resolve(this.catalog.context(wanted, task.kind)));
      }
      if (!choices.length) {
        const token = hostSiteLike(wanted);
        if (token) {
          const guessed: PilotSiteCandidate = {
            site: token,
            title: token.charAt(0).toUpperCase() + token.slice(1),
            baseUrl: defaultSiteUrl(token),
          };
          this.emit(
            "status",
            `No api-anything site matched "${wanted}". I will open ${guessed.baseUrl} and learn a guide for it the first time.`,
          );
          return guessed;
        }
        const answer = await this.askText(
          `I could not find "${wanted}" in api-anything. Type the website address to use.`,
          signal,
          { placeholder: "https://example.com" },
        );
        const url = asUrl(answer.startsWith("http") ? answer : `https://${answer}`);
        if (!url) throw new PilotError(`"${answer}" is not a website address.`);
        return this.resolveSite({ ...task, site: undefined, url }, signal);
      }
    } else {
      const kindWord = task.kind === "flight" ? "flights" : task.kind === "hotel" ? "hotels" : "";
      const query = [kindWord, task.to ?? "", task.kind === "flight" ? "airline tickets" : task.text]
        .filter(Boolean)
        .join(" ");
      choices = await untilAborted(signal, Promise.resolve(this.catalog.context(query, task.kind)));
      if (!choices.length) {
        const answer = await this.askText(
          "I could not find a site for this task in api-anything. Type a website address to use.",
          signal,
          { placeholder: "https://example.com" },
        );
        const url = asUrl(answer.startsWith("http") ? answer : `https://${answer}`);
        if (!url) throw new PilotError(`"${answer}" is not a website address.`);
        return this.resolveSite({ ...task, site: undefined, url }, signal);
      }
    }

    const unique = [...new Map(choices.map((c) => [c.site, c])).values()];
    if (unique.length > 1) {
      const exact = unique.filter((c) => c.site.toLowerCase() === (task.site ?? "").toLowerCase());
      if (exact.length !== 1) {
        const picked = await this.askChoice(
          task.site ? `Which site did you mean by "${task.site}"?` : "Which site should I use?",
          unique.slice(0, 8).map((c) => ({
            label: titleOf(c),
            description: [c.baseUrl, c.description?.slice(0, 120)].filter(Boolean).join(" · ") || undefined,
            value: c.site,
          })),
          signal,
        );
        const chosen = unique.find((c) => c.site === picked) ?? unique[0]!;
        this.emit("status", `Using ${titleOf(chosen)} from api-anything.`);
        return chosen;
      }
      this.emit("status", `Using ${titleOf(exact[0]!)} from api-anything.`);
      return exact[0]!;
    }
    const only = unique[0]!;
    this.emit("status", `Using ${titleOf(only)} from api-anything.`);
    return only;
  }

  private async execute(text: string, opts: StartOptions, signal: AbortSignal, runId: string): Promise<void> {
    const task = parseTask(text, { now: this.now() });
    this.state.intent = task;
    this.emit("status", `Understood: ${summarizeTask(task)}.`);

    const resolved = await this.resolveSite(task, signal);
    throwIfStopped(signal);
    const { site, operations } = await this.loadSite(resolved, signal);
    await this.collectTaskDetails(task, opts, signal);
    const queried = await this.queryCatalog(site, task, operations, signal);
    const { operation, args } = queried;
    let { options } = queried;

    // The browser opens once; the flow continues from wherever the API or page left it.
    const opened = await this.openSite(site, task, operations, operation, args, signal);
    let snap = opened.snap;
    const guide = opened.guide;
    options = this.mergePageOptions(options, snap, task.kind, 2);
    // The API may have returned options while the opened page still shows a search form. Fill and
    // submit it so the chosen option can also be found on the page.
    if ((task.kind === "flight" || task.kind === "hotel") && (options.length === 0 || snap.results.length === 0)) {
      snap = await this.submitSearch(snap, site, task, guide, signal);
      options = this.mergePageOptions(options, snap, task.kind, 1);
    }

    if (!options.length) {
      throw new PilotError(
        `I could not find any ${task.kind === "generic" ? "" : `${task.kind} `}options on ${titleOf(site)}. The page is open in the browser.`,
      );
    }

    const chosen = await this.chooseOption(options, task, signal);
    this.emit("status", `Chosen: ${optionText(chosen)}.`);
    this.state.result = resultOf(site, snap.url, chosen, `Working on ${chosen.label} at ${titleOf(site)}.`);

    // Move from the list to the chosen option's page, either by its link or by a matching row/button.
    snap = await this.openChosen(snap, site, chosen, signal);
    const checkout = await this.runCheckout(snap, task, site, chosen, signal);
    snap = checkout.snap;
    const { completed, sawConfirmation } = checkout;

    if (completed) {
      const textDone =
        task.kind === "flight" ? `Booking flow finished for ${chosen.label}` : `Finished on ${titleOf(site)}`;
      const summary = sawConfirmation
        ? `${textDone}. The site shows a confirmation.`
        : "The final action was sent. Check the opened browser for the site's confirmation.";
      this.state.result = resultOf(site, snap.url, chosen, summary, sawConfirmation);
      this.emit("result", summary);
    } else {
      const summary = `Opened ${titleOf(site)} with ${chosen.label}. No further checkout step was found, so finish in the opened browser.`;
      this.state.result = resultOf(site, snap.url, chosen, summary, false);
      this.emit("status", "I could not find another checkout step. The page is open for you to finish.");
      this.emit("result", summary);
    }

    // The run id changes if a stop starts a fresh task; the check keeps old runs from touching new state.
    if (this.runId !== runId) return;
  }

  private async loadSite(
    initial: PilotSiteCandidate,
    signal: AbortSignal,
  ): Promise<{ site: PilotSiteCandidate; operations: PilotOperationInfo[] }> {
    let site = initial;
    this.setStatus("running", "Looking up site operations…");
    try {
      const installed = await untilAborted(signal, Promise.resolve(this.catalog.install?.(site.site)));
      if (installed) site = { ...site, ...installed };
    } catch (error) {
      if (error instanceof PilotStopped) throw error;
      this.emit("status", `The shared site could not be installed (${(error as Error).message.split("\n")[0]}).`);
    }
    this.state.site = site.site;
    this.state.siteTitle = site.title;
    let operations: PilotOperationInfo[] = [];
    try {
      operations = this.catalog.operations(site.site);
    } catch (error) {
      this.emit(
        "status",
        `The site's api-anything spec could not be read (${(error as Error).message.split("\n")[0]}).`,
      );
    }
    this.state.context = {
      site: site.site,
      source: operations.length ? "api" : "guide",
      operations: operations.filter((o) => o.readOnly).map((o) => o.name),
    };
    if (operations.length) {
      const reads = operations.filter((o) => o.readOnly).length;
      this.emit("status", `api-anything has ${reads} read operation${reads === 1 ? "" : "s"} for ${titleOf(site)}.`);
    } else {
      this.emit(
        "status",
        `No api-anything operations are installed for ${titleOf(site)}. I will use the site page directly.`,
      );
    }
    return { site, operations };
  }

  private async collectTaskDetails(task: PilotTask, opts: StartOptions, signal: AbortSignal): Promise<void> {
    const knownOrigin = opts.origin?.trim() || this.defaultOrigin?.trim();
    if (task.kind === "flight") {
      if (!task.from || /^here$/i.test(task.from.trim())) task.from = knownOrigin || undefined;
      if (!task.from) {
        task.from = await this.askText("Where are you flying from? Type an airport code or city.", signal, {
          placeholder: "e.g. SFO or San Francisco",
        });
      }
      if (!task.to) {
        task.to = await this.askText("Where are you flying to? Type a city or airport.", signal, {
          placeholder: "e.g. Miami",
        });
      }
      if (!task.date) task.date = await this.askDate("What date do you want to travel?", signal);
      if (!task.passengers) task.passengers = 1;
    } else if (task.kind === "hotel") {
      if (!task.to) {
        task.to = await this.askText("Where are you staying? Type a city, area or hotel.", signal, {
          placeholder: "e.g. Miami",
        });
      }
      if (!task.date) task.date = await this.askDate("What is the check-in date?", signal);
    }
    this.state.intent = { ...task };
  }

  private async queryCatalog(
    site: PilotSiteCandidate,
    task: PilotTask,
    operations: PilotOperationInfo[],
    signal: AbortSignal,
  ): Promise<{ operation?: PilotOperationInfo; args: Record<string, unknown>; options: TravelOption[] }> {
    let operation: PilotOperationInfo | undefined;
    let args: Record<string, unknown> = {};
    let options: TravelOption[] = [];
    const picked = chooseOperation(operations, task);
    if (picked) {
      operation = picked.operation;
      args = { ...picked.args };
      for (const param of picked.missingParams) {
        let value: string;
        if (param.enum?.length) {
          value = await this.askChoice(
            `Choose ${param.description || param.name}.`,
            param.enum.map((v) => ({ label: v, value: v })),
            signal,
          );
        } else {
          value = await this.askText(
            `What is ${param.description || param.hint || param.name.replace(/[_-]+/g, " ")}?`,
            signal,
            param.hint ? { placeholder: param.hint } : {},
          );
        }
        args[param.name] = param.type === "number" && Number.isFinite(Number(value)) ? Number(value) : value;
      }
      const printable = Object.entries(args)
        .filter(([name]) => !/token|secret|password|card|cvv|cvc/i.test(name))
        .map(([name, value]) => `${name}=${String(value)}`)
        .join(", ");
      this.setStatus("running", `Calling ${site.site}.${operation.name}…`);
      this.emit("action", `Using ${site.site}.${operation.name}${printable ? ` (${printable})` : ""}.`);
      try {
        const result = await untilAborted(signal, this.catalog.call(site.site, operation.name, args));
        if (result.ok) {
          options = extractTravelOptions(result.data, task.kind);
          if (options.length) {
            this.emit("status", `api-anything returned ${options.length} option${options.length === 1 ? "" : "s"}.`);
          } else {
            this.emit(
              "status",
              "api-anything answered, but no matching options were in the answer. I will read the site page.",
            );
          }
        } else {
          this.emit(
            "status",
            `The site API call failed (${result.reason ?? "no reason given"}). I will continue on the site page.`,
          );
        }
      } catch (error) {
        if (error instanceof PilotStopped) throw error;
        this.emit(
          "status",
          `The site API call failed (${(error as Error).message.split("\n")[0]}). I will continue on the site page.`,
        );
      }
    } else if (operations.length) {
      this.emit("status", "No api-anything operation fits this task. I will use the site page directly.");
    }
    return { ...(operation ? { operation } : {}), args, options };
  }

  private async openSite(
    site: PilotSiteCandidate,
    task: PilotTask,
    operations: PilotOperationInfo[],
    operation: PilotOperationInfo | undefined,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ snap: PilotSnapshot; guide: SiteGuide | undefined }> {
    this.setStatus("running", "Opening the browser…");
    let targetUrl =
      (task.url ? asUrl(task.url) : undefined) ??
      this.catalog.pageUrl?.(site.site, operation, args) ??
      (operation?.triggerUrl ? fillTemplate(operation.triggerUrl, args) : undefined) ??
      site.baseUrl ??
      defaultSiteUrl(site.site);
    if (!targetUrl) throw new PilotError(`I could not find a page to open for ${titleOf(site)}.`);
    targetUrl = asUrl(targetUrl) ?? targetUrl;
    this.emit("action", `Opening ${targetUrl}`);
    await this.closed;
    let snap = await untilAborted(signal, this.browser.open(targetUrl, signal));
    this.state.url = snap.url;
    snap = await this.handleLogin(snap, signal, site);

    // A site without an installed spec is learned once: its fields and search action are saved for later visits.
    // A guide with no usable fields or search action is ignored so it cannot block learning on a later page.
    let guide = this.catalog.guide(snap.url);
    if (!this.usefulGuide(guide)) guide = undefined;
    if (!guide) {
      if (!operations.length) {
        const hints = guideHints(snap);
        if (hints.fields.length || hints.actions.length) {
          guide = this.catalog.recordGuide(snap.url, snap);
          const label = hostOf(snap.url);
          if (!this.state.learnedSites.includes(label)) this.state.learnedSites.push(label);
          this.emit("status", `Learned a site guide for ${label}. I will reuse it on later visits.`);
        } else {
          this.emit("status", `No search form was found yet on ${hostOf(snap.url)}. I will use field labels directly.`);
        }
      }
    } else {
      this.emit("status", `Using the saved site guide for ${hostOf(snap.url)}.`);
    }
    return { snap, guide };
  }

  private mergePageOptions(
    current: TravelOption[],
    snap: PilotSnapshot,
    kind: TaskKind,
    minResults: number,
  ): TravelOption[] {
    if (snap.results.length < minResults) return current;
    const pageOptions = extractDomOptions(snap, kind);
    if (!current.length) return pageOptions;
    return this.preferPageOptions(current, pageOptions) ? pageOptions : current;
  }

  private async submitSearch(
    initial: PilotSnapshot,
    site: PilotSiteCandidate,
    task: PilotTask,
    guide: SiteGuide | undefined,
    signal: AbortSignal,
  ): Promise<PilotSnapshot> {
    let snap = initial;
    const filled = await this.fillSearchForm(snap, task, guide, signal);
    if (filled <= 0) return snap;
    snap = await untilAborted(signal, this.browser.snapshot(signal));
    this.state.url = snap.url;
    snap = await this.handleLogin(snap, signal, site);
    const searchAction = this.findSearchAction(snap, guide);
    if (searchAction) {
      this.emit("action", `Choosing "${searchAction.text}".`);
      snap = await untilAborted(signal, this.browser.click(searchAction.selector, signal));
      this.state.url = snap.url;
      snap = await this.handleLogin(snap, signal, site);
    }
    return snap;
  }

  private async openChosen(
    initial: PilotSnapshot,
    site: PilotSiteCandidate,
    chosen: TravelOption,
    signal: AbortSignal,
  ): Promise<PilotSnapshot> {
    let snap = initial;
    const chosenUrl = asUrl(chosen.url, snap.url);
    if (chosenUrl && chosenUrl !== snap.url && !chosen.url?.startsWith("#")) {
      this.emit("action", `Opening ${chosenUrl}`);
      snap = await untilAborted(signal, this.browser.open(chosenUrl, signal));
      this.state.url = snap.url;
      snap = await this.handleLogin(snap, signal, site);
      return snap;
    }
    const row = this.findOptionAction(snap, chosen);
    if (row) {
      this.emit("action", `Choosing "${chosen.label}".`);
      snap = await untilAborted(signal, this.browser.click(row.selector, signal));
      this.state.url = snap.url;
      snap = await this.handleLogin(snap, signal, site);
    }
    return snap;
  }

  private async runCheckout(
    initial: PilotSnapshot,
    task: PilotTask,
    site: PilotSiteCandidate,
    chosen: TravelOption,
    signal: AbortSignal,
  ): Promise<{ snap: PilotSnapshot; completed: boolean; sawConfirmation: boolean }> {
    let snap = initial;
    let completed = false;
    let sawConfirmation = false;
    const paymentAcknowledged = new Set<string>();
    const clicked = new Set<string>();
    for (let step = 0; step < MAX_LOOP; step++) {
      throwIfStopped(signal);
      snap = await untilAborted(signal, this.browser.snapshot(signal));
      this.state.url = snap.url;
      if (snap.login) {
        snap = await this.handleLogin(snap, signal, site);
        continue;
      }
      if (this.isSuccess(snap)) {
        completed = true;
        sawConfirmation = true;
        break;
      }
      if (await this.handlePayment(snap, paymentAcknowledged, signal)) continue;
      const finalAction = this.findFinalAction(snap);
      if (finalAction) {
        const placed = await this.placeFinalOrder(task, site, chosen, finalAction, signal);
        snap = placed.snap;
        completed = true;
        sawConfirmation = placed.sawConfirmation;
        break;
      }
      const next = this.findAdvanceAction(snap);
      if (!next) break;
      const key = `${snap.url}|${next.selector}|${next.text}`;
      if (clicked.has(key)) break;
      clicked.add(key);
      this.emit("action", `Choosing "${next.text}".`);
      snap = await untilAborted(signal, this.browser.click(next.selector, signal));
      this.state.url = snap.url;
      if (this.isSuccess(snap)) {
        completed = true;
        sawConfirmation = true;
        break;
      }
    }
    return { snap, completed, sawConfirmation };
  }

  private async handlePayment(snap: PilotSnapshot, acknowledged: Set<string>, signal: AbortSignal): Promise<boolean> {
    if (!snap.payment || acknowledged.has(snap.url)) return false;
    const needsCard = snap.fields.some((f) => isPaymentField(f) && !f.filled);
    if (!needsCard) return false;
    acknowledged.add(snap.url);
    this.emit("status", "The site is asking for payment details. I will not type card numbers.");
    const answer = await this.ask(
      {
        kind: "payment",
        prompt:
          "Complete the payment details in the opened browser. I never type card numbers or security codes. When the payment details are ready, choose “I have finished payment”.",
        options: [
          { id: "payment-done", label: "I have finished payment", value: "payment-done" },
          { id: "stop", label: "Stop", value: "stop" },
        ],
        allowText: false,
      },
      signal,
    );
    if (answer === "stop") throw new PilotStopped("Stopped at payment. Nothing was ordered.");
    this.emit("status", "Payment details marked as finished.");
    return true;
  }

  private async placeFinalOrder(
    task: PilotTask,
    site: PilotSiteCandidate,
    chosen: TravelOption,
    finalAction: PilotAction,
    signal: AbortSignal,
  ): Promise<{ snap: PilotSnapshot; sawConfirmation: boolean }> {
    const count =
      task.kind === "flight" ? ` for ${task.passengers ?? 1} passenger${(task.passengers ?? 1) === 1 ? "" : "s"}` : "";
    const price = chosen.price !== undefined ? formatPrice(chosen.price, chosen.currency) : undefined;
    const details = `${chosen.label}${price && !chosen.label.includes(price) ? ` (${price})` : ""}${count}`;
    const answer = await this.ask(
      {
        kind: "purchase",
        prompt: `Ready to finish: ${details}. This is the final purchase step. Choose “Confirm and place order” to continue, or stop before buying.`,
        options: [
          { id: "confirm", label: "Confirm and place order", description: details, value: "confirm" },
          {
            id: "stop",
            label: "Stop before purchase",
            description: "Leave the page open without placing the order.",
            value: "stop",
          },
        ],
        allowText: false,
      },
      signal,
    );
    if (answer !== "confirm") throw new PilotStopped("Stopped before purchase. Nothing was ordered.");
    this.emit("action", `Placing the order: "${finalAction.text}".`);
    let snap = await untilAborted(signal, this.browser.click(finalAction.selector, signal));
    this.state.url = snap.url;
    snap = await this.handleLogin(snap, signal, site);
    this.state.url = snap.url;
    if (this.isSuccess(snap)) return { snap, sawConfirmation: true };
    // A final purchase click is sent once. Never click a second final button automatically.
    this.emit("status", "The final action was sent. Check the opened browser for the site's confirmation.");
    return { snap, sawConfirmation: false };
  }

  private async handleLogin(
    snap: PilotSnapshot,
    signal: AbortSignal,
    site: PilotSiteCandidate,
  ): Promise<PilotSnapshot> {
    if (!snap.login) return snap;
    this.emit(
      "login",
      "The site needs you to sign in. Sign in in the opened browser window, then choose “I have logged in”.",
    );
    for (let attempt = 0; attempt < 50; attempt++) {
      const label = titleOf(site);
      const answer = await this.ask(
        {
          kind: "login",
          prompt:
            attempt === 0
              ? `${label} needs you to sign in. Sign in in the opened browser window. When you are done, choose “I have logged in” and I will continue.`
              : `The page still shows a sign-in form. Finish signing in, then choose “I have logged in” again.`,
          options: [{ id: "logged-in", label: "I have logged in", value: "logged-in" }],
          allowText: false,
        },
        signal,
      );
      throwIfStopped(signal);
      if (answer !== "logged-in") continue;
      const fresh = await untilAborted(signal, this.browser.snapshot(signal));
      this.state.url = fresh.url;
      if (!fresh.login) {
        this.emit("status", "Sign-in confirmed. Continuing.");
        return fresh;
      }
    }
    throw new PilotError("The sign-in page did not clear.");
  }

  private async fillSearchForm(
    snap: PilotSnapshot,
    task: PilotTask,
    guide: SiteGuide | undefined,
    signal: AbortSignal,
  ): Promise<number> {
    const values: { role: FieldRole; value: string | number | undefined; date?: boolean }[] = [
      { role: "origin", value: task.from },
      { role: "destination", value: task.to },
      { role: "date", value: task.date, date: true },
      { role: "returnDate", value: task.returnDate, date: true },
      { role: "passengers", value: task.passengers },
    ];
    let filled = 0;
    for (const item of values) {
      throwIfStopped(signal);
      if (item.value === undefined || item.value === "") continue;
      const fromGuide = guide?.hints.fields.find(
        (h) => h.purpose === item.role && snap.fields.some((f) => f.selector === h.selector),
      );
      const field =
        (fromGuide ? snap.fields.find((f) => f.selector === fromGuide.selector) : undefined) ??
        snap.fields.find((f) => roleOfField(f) === item.role);
      if (!field || field.type === "password" || field.type === "hidden" || field.type === "file") continue;
      if (isPaymentField(field)) continue;
      const value = item.date
        ? field.type === "date"
          ? String(item.value)
          : humanDate(String(item.value))
        : String(item.value);
      this.emit("action", `Typing ${field.label || field.name || item.role}: ${value}`);
      if (field.type === "select") await untilAborted(signal, this.browser.select(field.selector, value, signal));
      else await untilAborted(signal, this.browser.fill(field.selector, value, signal));
      filled++;
    }
    return filled;
  }

  private findSearchAction(snap: PilotSnapshot, guide: SiteGuide | undefined): PilotAction | undefined {
    for (const hint of guide?.hints.actions ?? []) {
      if (hint.purpose !== "search") continue;
      const action = snap.actions.find((a) => a.selector === hint.selector);
      if (action && !this.isLoginAction(action)) return action;
    }
    return snap.actions.find((a) => roleOfAction(a.text) === "search" && !this.isLoginAction(a));
  }

  private usefulGuide(guide: SiteGuide | undefined): guide is SiteGuide {
    return Boolean(guide && (guide.hints.fields.length > 0 || guide.hints.actions.length > 0));
  }

  /** Prefer page rows over API rows when the page shows airline names the API did not. */
  private preferPageOptions(current: TravelOption[], page: TravelOption[]): boolean {
    if (page.length < 2 || !page.some((option) => option.airline)) return false;
    if (current.some((option) => !option.airline)) return true;
    return this.airlinesOf(page).length > this.airlinesOf(current).length;
  }

  private async chooseOption(options: TravelOption[], task: PilotTask, signal: AbortSignal): Promise<TravelOption> {
    const priced = (list: TravelOption[]) => [...list].sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity));
    let pool = [...options];
    const airline = task.airline?.trim();
    if (airline) {
      const matching = pool.filter((o) => (o.airline ?? o.label).toLowerCase().includes(airline.toLowerCase()));
      if (!matching.length) {
        const airlines = this.airlinesOf(pool);
        if (airlines.length > 1) {
          const answer = await this.askChoice(
            `I could not find ${airline}. Which airline do you want?`,
            this.airlineChoices(airlines, priced(pool)),
            signal,
          );
          pool = answer === "*" ? pool : pool.filter((o) => (o.airline ?? "").toLowerCase() === answer.toLowerCase());
          if (answer === "*") {
            task.airline = undefined;
            task.preference = "cheapest";
          } else task.airline = this.airlinesOf(pool)[0] ?? answer;
        } else {
          this.emit("status", `I could not find ${airline} in these results, so I will use the available options.`);
          task.airline = undefined;
        }
      } else {
        pool = matching;
      }
    }

    if (!task.preference && !task.airline) {
      const airlines = this.airlinesOf(pool);
      if (airlines.length > 1) {
        const answer = await this.askChoice(
          "Which airline do you want?",
          this.airlineChoices(airlines, priced(pool)),
          signal,
        );
        if (answer !== "*") {
          pool = pool.filter((o) => o.airline === answer);
          task.airline = answer;
        } else {
          task.preference = "cheapest";
        }
        this.state.intent = { ...task };
      } else if (airlines.length === 1) {
        task.airline = airlines[0];
        this.state.intent = { ...task };
      } else if (pool.length > 1) {
        // No airline labels: let the user pick an option instead of silently choosing for them.
        const sorted = priced(pool).slice(0, 8);
        const answer = await this.askChoice(
          "Which option do you want?",
          sorted.map((option) => ({
            label: option.label,
            ...(option.description ? { description: option.description } : {}),
            value: option.id,
          })),
          signal,
        );
        const picked = sorted.find((option) => option.id === answer);
        if (picked) return picked;
      }
    }

    if (task.preference === "fastest") {
      const timed = pool.filter((o) => o.durationMinutes !== undefined);
      if (timed.length) pool = timed;
    }
    if (task.preference === "fastest" && !pool.every((o) => o.durationMinutes === undefined)) {
      const best = [...pool].sort((a, b) => (a.durationMinutes ?? Infinity) - (b.durationMinutes ?? Infinity))[0]!;
      this.emit("status", `Fastest option: ${optionText(best)}.`);
      return best;
    }
    const best = priced(pool)[0]!;
    if (task.preference === "cheapest") this.emit("status", `Cheapest option: ${optionText(best)}.`);
    return best;
  }

  private airlinesOf(options: TravelOption[]): string[] {
    const seen = new Map<string, string>();
    for (const option of options) {
      const name = (option.airline ?? "").trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (!seen.has(key)) seen.set(key, name);
    }
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  }

  private airlineChoices(
    airlines: string[],
    sortedByPrice: TravelOption[],
  ): { label: string; description?: string; value: string }[] {
    const choices = airlines.map((airline) => {
      const cheapest = sortedByPrice.find((o) => o.airline === airline);
      const description =
        cheapest?.price !== undefined ? `from ${formatPrice(cheapest.price, cheapest.currency)}` : undefined;
      return { label: airline, ...(description ? { description } : {}), value: airline };
    });
    choices.push({ label: "Any airline", description: "Use the cheapest option across all airlines", value: "*" });
    return choices;
  }

  private findOptionAction(snap: PilotSnapshot, chosen: TravelOption): PilotResultItem | undefined {
    if (chosen.selector) {
      const hit = snap.results.find((r) => r.selector === chosen.selector);
      if (hit) return hit;
    }
    const airline = (chosen.airline ?? "").toLowerCase();
    const priceTokens =
      chosen.price !== undefined
        ? [...new Set([String(Math.round(chosen.price)), String(chosen.price).replace(/\.0+$/, "")])]
        : [];
    const matchesPrice = (text: string) => priceTokens.some((token) => text.replace(/[,\s]/g, "").includes(token));
    const rows = snap.results.filter((r) => {
      const text = r.text.toLowerCase();
      const airlineHit = !airline || text.includes(airline);
      const priceHit = !priceTokens.length || matchesPrice(text);
      return airlineHit && priceHit && (airline || priceTokens.length > 0);
    });
    if (rows[0]) return rows[0];
    const actions = snap.actions.filter((a) => {
      const text = a.text.toLowerCase();
      if (this.isLoginAction(a) || roleOfAction(a.text) === "final") return false;
      return Boolean((airline && text.includes(airline)) || (priceTokens.length > 0 && matchesPrice(text)));
    });
    const action = actions[0];
    return action
      ? { selector: action.selector, text: action.text, ...(action.href ? { href: action.href } : {}) }
      : undefined;
  }

  private findFinalAction(snap: PilotSnapshot): PilotAction | undefined {
    return snap.actions.find((a) => roleOfAction(a.text, { checkout: true }) === "final" && !this.isLoginAction(a));
  }

  private findAdvanceAction(snap: PilotSnapshot): PilotAction | undefined {
    const banned = /\b(?:cancel|stop|back|remove|delete|apply coupon|promo)\b/i;
    const candidates = snap.actions.filter((a) => {
      if (this.isLoginAction(a) || banned.test(a.text)) return false;
      const role = roleOfAction(a.text, { checkout: true });
      if (role === "final" || role === "search") return false;
      if (role !== "advance") return false;
      if (a.kind === "link" && (!a.href || a.href === "#" || a.href.startsWith("javascript:"))) return false;
      return true;
    });
    const score = (a: PilotAction) => {
      const t = a.text.toLowerCase();
      let n = 0;
      if (a.kind !== "link") n += 5;
      if (/continue|next|proceed|checkout|check out|review|select|choose|book|reserve/.test(t)) n += 4;
      if (/continue to|go to checkout|review/.test(t)) n += 2;
      return n;
    };
    return candidates.sort((a, b) => score(b) - score(a))[0];
  }

  private isLoginAction(action: PilotAction): boolean {
    return roleOfAction(action.text) === "login";
  }

  private isSuccess(snap: PilotSnapshot): boolean {
    if (
      /\/(confirmation|confirmed|thank[-_]?you|success|order[-_]?complete|booking[-_]?complete)(\/|$|\?)/i.test(
        snap.url,
      )
    )
      return true;
    return /\b(booking confirmed|order confirmed|payment successful|purchase complete|thank you for (your|booking|your order)|your (booking|order) is confirmed|confirmation number|itinerary number)\b/i.test(
      snap.text,
    );
  }
}

/** Parse a typed stop command; the HTTP server and UI use the same check as Pilot.submit. */
export { isStopCommand };
