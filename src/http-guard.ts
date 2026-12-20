/**
 * Request guards shared by `serve` and the pilot control panel: constant-time bearer tokens,
 * loopback Host/Origin sets, and header accessors.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

/** HTTP failure with a status the server's error boundary turns into JSON. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Equal tokens, in time that depends on neither: both are hashed to one length first. */
export function sameToken(given: string, token: string): boolean {
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(given), h(token));
}

export type BearerAuth = "ok" | "missing" | "wrong";

/** Check an `Authorization: Bearer <token>` header without leaking which part failed. */
export function bearerAuth(req: IncomingMessage, token: string): BearerAuth {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "");
  if (!match) return "missing";
  return sameToken(match[1]!.trim(), token) ? "ok" : "wrong";
}

/** Lower-cased Host header, or "" when absent (DNS-rebinding checks compare it). */
export function requestHost(req: IncomingMessage): string {
  return (req.headers.host ?? "").toLowerCase();
}

/** Origin header as the page sent it, or undefined when absent. */
export function requestOrigin(req: IncomingMessage): string | undefined {
  return req.headers.origin;
}

/** Host and http Origin values a loopback server on `host:port` answers to. */
export function loopbackGuard(host: string, port: number): { hosts: string[]; origins: string[] } {
  const hostPart = host.includes(":") ? `[${host}]` : host;
  const names = [...new Set([hostPart, "127.0.0.1", "localhost", "[::1]"])];
  return {
    hosts: names.map((name) => `${name}:${port}`),
    origins: names.map((name) => `http://${name}:${port}`),
  };
}
