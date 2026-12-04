import { timingSafeEqual } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import type { Secrets } from "../config/secrets.js";

/** Requests per minute per token, counted across every extension route (intake and portal together). */
export const EXTENSION_RATE_LIMIT = 30;
const RATE_WINDOW_MS = 60_000;

// Chrome extension ids are 32 letters from a to p. Only these origins get CORS headers.
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;

export type ExtensionGuardDeps = {
  getSecrets(): Secrets | null;
  now(): Date;
};

function tokensMatch(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  // timingSafeEqual needs equal lengths; the token length is not a secret (always 64 hex characters).
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearerOf(header: string | undefined): string | null {
  const match = header === undefined ? null : /^Bearer (\S+)$/i.exec(header);
  return match?.[1] ?? null;
}

/**
 * The checks every browser-extension route shares: extension-only CORS, the origin guard, the bearer
 * token, and one rate limit. Create it once and pass the same object to every route that should
 * share the rate limit. The caller's Host guard runs first and the CSRF guard skips these paths:
 * here the Origin must be an extension and the bearer token must match, which is a stronger check
 * than the same-site rule.
 */
export type ExtensionGuards = {
  /** Adds `Access-Control-Allow-Origin` for an extension origin (and only for one). */
  cors(c: Context): void;
  /** An empty error response that still carries the CORS header, so the extension can read the status. */
  refuse(c: Context, status: 401 | 403 | 413 | 415): Response;
  originGuard: MiddlewareHandler;
  authenticate: MiddlewareHandler;
  rateLimit: MiddlewareHandler;
  /** The OPTIONS handler for a route: `methods` goes into `Access-Control-Allow-Methods`. */
  preflight(methods: string): (c: Context) => Response;
};

export function createExtensionGuards(deps: ExtensionGuardDeps): ExtensionGuards {
  const windows = new Map<string, { start: number; count: number }>();

  const cors = (c: Context): void => {
    const origin = c.req.header("origin");
    if (origin !== undefined && EXTENSION_ORIGIN.test(origin)) {
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin");
    }
  };

  const refuse = (c: Context, status: 401 | 403 | 413 | 415): Response => {
    cors(c);
    c.header("Cache-Control", "no-store");
    return c.body(null, status);
  };

  const originGuard: MiddlewareHandler = async (c, next) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && !EXTENSION_ORIGIN.test(origin)) return refuse(c, 403);
    await next();
  };

  const authenticate: MiddlewareHandler = async (c, next) => {
    const expected = deps.getSecrets()?.extensionToken;
    const presented = bearerOf(c.req.header("authorization"));
    if (expected === undefined || presented === null || !tokensMatch(presented, expected)) {
      return refuse(c, 401);
    }
    await next();
  };

  // Only requests with a valid token count, so a stranger guessing tokens cannot lock the owner out.
  const rateLimit: MiddlewareHandler = async (c, next) => {
    const key = bearerOf(c.req.header("authorization")) ?? "";
    const now = deps.now().getTime();
    const current = windows.get(key);
    const window = current && now - current.start < RATE_WINDOW_MS ? current : { start: now, count: 0 };
    window.count += 1;
    windows.set(key, window);
    if (window.count > EXTENSION_RATE_LIMIT) {
      cors(c);
      c.header("Retry-After", String(Math.max(1, Math.ceil((window.start + RATE_WINDOW_MS - now) / 1000))));
      return c.body(null, 429);
    }
    await next();
  };

  const preflight = (methods: string) => (c: Context): Response => {
    const origin = c.req.header("origin");
    if (origin === undefined || !EXTENSION_ORIGIN.test(origin)) return c.body(null, 403);
    cors(c);
    c.header("Access-Control-Allow-Methods", methods);
    c.header("Access-Control-Allow-Headers", "Authorization, Content-Type");
    c.header("Access-Control-Max-Age", "600");
    return c.body(null, 204);
  };

  return { cors, refuse, originGuard, authenticate, rateLimit, preflight };
}
