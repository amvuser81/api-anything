/**
 * Local HTTP control panel for the browser pilot (`api-anything browser`). It always binds to
 * 127.0.0.1, refuses foreign Host and Origin headers, serves the static page without state, and
 * requires the run's bearer token on every /api request. The page reads the token from the URL
 * fragment, so it never appears in an HTTP request line or a server access log.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { bearerAuth, HttpError, loopbackGuard, requestHost, requestOrigin } from "./http-guard.js";
import { Pilot, PilotBusyError, PilotError, type StartOptions } from "./pilot.js";
import { createPlaywrightPilot } from "./pilot-browser.js";
import { createPilotCatalog } from "./pilot-catalog.js";
import { pilotUiHtml } from "./pilot-ui.js";

export const PILOT_PORT = 8790;
const BODY_MAX = 64 * 1024;
const HOST = "127.0.0.1";

export interface PilotServeOptions {
  /** 0 picks a free port; default 8790 */
  port?: number;
  /** default: a fresh random token for this run */
  token?: string;
  /** tests and embedding: use this pilot instead of creating the default browser and catalog */
  pilot?: Pilot;
  /** what "here" means for a flight request; without it the pilot asks */
  origin?: string;
  headless?: boolean;
  log?: (line: string) => void;
}

export interface PilotServed {
  server: Server;
  host: string;
  port: number;
  /** base URL for the page and API, without the token */
  url: string;
  /** the URL to open: carries the token in the fragment */
  panelUrl: string;
  token: string;
  close(): Promise<void>;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

async function readBodyText(req: IncomingMessage): Promise<string> {
  if (Number(req.headers["content-length"] ?? 0) > BODY_MAX) throw new HttpError(413, "the body is too large");
  const chunks: Buffer[] = [];
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= BODY_MAX) chunks.push(chunk);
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

async function readJson(req: IncomingMessage): Promise<unknown> {
  const text = await readBodyText(req);
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "the body is not valid JSON");
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return void res.end();
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(json),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(json);
}

const fail = (res: ServerResponse, status: number, error: string) => sendJson(res, status, { ok: false, error });

function errorStatus(error: unknown, fallback = 400): number {
  if (error instanceof PilotBusyError) return 409;
  if (error instanceof PilotError) return /no longer active|no active/i.test(error.message) ? 409 : fallback;
  return 500;
}

/** Start the control panel server. The caller decides whether to open panelUrl in a browser. */
export async function servePilot(o: PilotServeOptions = {}): Promise<PilotServed> {
  const portWanted = o.port ?? PILOT_PORT;
  if (!Number.isInteger(portWanted) || portWanted < 0 || portWanted > 65535)
    throw new Error(`port must be an integer from 0 to 65535, got ${String(o.port)}`);
  const token = o.token?.trim() || randomBytes(24).toString("hex");
  const log = o.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const pilot =
    o.pilot ??
    new Pilot({
      browser: createPlaywrightPilot({ headless: o.headless ?? false }),
      catalog: createPilotCatalog(),
      ...(o.origin?.trim() ? { origin: o.origin.trim() } : {}),
    });

  const html = Buffer.from(pilotUiHtml(), "utf8");
  let allowedHosts = new Set<string>();
  let allowedOrigins = new Set<string>();

  const headers = (req: IncomingMessage): void => {
    const host = requestHost(req);
    if (!allowedHosts.has(host)) throw new HttpError(403, `Host ${host || "(none)"} is not this control panel.`);
    const origin = requestOrigin(req);
    if (origin !== undefined && !allowedOrigins.has(origin.toLowerCase()))
      throw new HttpError(403, `Origin ${origin} is not allowed to control this panel.`);
  };

  async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    const path = url.pathname;

    if (path === "/" && method === "GET") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": html.byteLength,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      res.end(html);
      return;
    }
    if (path === "/favicon.ico" && method === "GET") {
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    }
    if (!path.startsWith("/api/")) throw new HttpError(404, "not found");

    const auth = bearerAuth(req, token);
    if (auth !== "ok") {
      res.setHeader("www-authenticate", "Bearer");
      throw new HttpError(401, auth === "wrong" ? "wrong control token" : "missing control token");
    }

    if (path === "/api/state") {
      if (method !== "GET") throw new HttpError(405, "/api/state takes GET");
      sendJson(res, 200, { ok: true, state: pilot.snapshot() });
      return;
    }
    if (path === "/api/task") {
      if (method !== "POST") throw new HttpError(405, "/api/task takes POST");
      const body = await readJson(req);
      if (!isObject(body) || typeof body.text !== "string")
        throw new HttpError(400, "send a JSON object with a text string");
      const opts: StartOptions = {};
      if (typeof body.origin === "string" && body.origin.trim()) opts.origin = body.origin.trim().slice(0, 200);
      if (body.voice === true) opts.voice = true;
      try {
        const state = pilot.submit(body.text, opts);
        sendJson(res, 200, { ok: true, state });
      } catch (error) {
        if (error instanceof PilotError) return fail(res, errorStatus(error), error.message);
        throw error;
      }
      return;
    }
    if (path === "/api/answer") {
      if (method !== "POST") throw new HttpError(405, "/api/answer takes POST");
      const body = await readJson(req);
      if (!isObject(body) || typeof body.questionId !== "string" || !body.questionId)
        throw new HttpError(400, "send a JSON object with questionId and optionId or text");
      if (body.optionId !== undefined && typeof body.optionId !== "string")
        throw new HttpError(400, "optionId must be a string");
      if (body.text !== undefined && typeof body.text !== "string") throw new HttpError(400, "text must be a string");
      try {
        const state = pilot.answer(body.questionId, {
          ...(body.optionId !== undefined ? { optionId: body.optionId } : {}),
          ...(body.text !== undefined ? { text: body.text } : {}),
        });
        sendJson(res, 200, { ok: true, state });
      } catch (error) {
        if (error instanceof PilotError) return fail(res, errorStatus(error), error.message);
        throw error;
      }
      return;
    }
    if (path === "/api/login") {
      if (method !== "POST") throw new HttpError(405, "/api/login takes POST");
      const body = await readJson(req);
      if (!isObject(body) || typeof body.questionId !== "string" || !body.questionId)
        throw new HttpError(400, "send a JSON object with questionId");
      try {
        const state = pilot.confirmLogin(body.questionId);
        sendJson(res, 200, { ok: true, state });
      } catch (error) {
        if (error instanceof PilotError) return fail(res, errorStatus(error), error.message);
        throw error;
      }
      return;
    }
    if (path === "/api/stop") {
      if (method !== "POST") throw new HttpError(405, "/api/stop takes POST");
      // An emergency stop must work even if the caller's JSON is cut off or malformed.
      let source: "button" | "voice" | "api" = "api";
      let reason: string | undefined;
      try {
        const text = await readBodyText(req);
        if (text.trim()) {
          const body: unknown = JSON.parse(text);
          if (isObject(body)) {
            if (body.source === "button" || body.source === "voice" || body.source === "api") source = body.source;
            if (typeof body.reason === "string" && body.reason.trim()) reason = body.reason.trim().slice(0, 200);
          }
        }
      } catch {
        // The stop still runs.
      }
      const state = pilot.stop(source, reason);
      sendJson(res, 200, { ok: true, state });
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
        if (error instanceof HttpError) return fail(res, error.status, error.message);
        log(`pilot: ${req.method} ${(req.url ?? "/").split("?")[0]}: ${(error as Error)?.stack ?? error}`);
        fail(res, 500, `internal error: ${String((error as Error)?.message ?? error).split("\n")[0]}`);
      } catch {
        res.destroy();
      }
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      log(`pilot: ${req.method} ${req.url}: ${(error as Error)?.stack ?? error}`);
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
  allowedOrigins = new Set(guard.origins);
  const base = `http://${HOST}:${port}`;

  let closed: Promise<void> | undefined;
  const close = () =>
    (closed ??= (async () => {
      const done = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await Promise.all([done, pilot.close().catch(() => {})]);
    })());

  return {
    server,
    host: HOST,
    port,
    url: base,
    panelUrl: `${base}/#token=${encodeURIComponent(token)}`,
    token,
    close,
  };
}
