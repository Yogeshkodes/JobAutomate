import fs from "node:fs";
import { isLinkedIn } from "../intake/intake.js";
import { isPrivateHost } from "./hostGuard.js";
import type { SearchRepo } from "./repo.js";
import { contentSignals, crawlDelaySeconds, parseRobots, robotsAllows, type RobotsRules } from "./robots.js";

function readPackageVersion(): string {
  const raw = fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8");
  const version = (JSON.parse(raw) as { version?: unknown }).version;
  if (typeof version !== "string" || version === "") throw new Error("package.json has no version");
  return version;
}

/** D3: the product, its version and what it is. No name, email or other personal data. */
export const USER_AGENT = `JobAutomate/${readPackageVersion()} (self-hosted personal job search; respects robots.txt)`;

/** The product token robots.txt groups are matched against. */
const ROBOTS_AGENT = "JobAutomate";

export type HttpHeaders = { get(name: string): string | null };

export type HttpOutcome =
  | { kind: "ok"; status: number; url: string; text: string; headers: HttpHeaders }
  | { kind: "not_modified" }
  | {
      kind: "blocked";
      /**
       * `robots`: robots.txt disallows the path. `robots_unreadable`: robots.txt could not be read (5xx, network,
       * redirect trouble), so we stay out for now. `crawl_delay`: it asks for a longer Crawl-delay than we wait.
       */
      why: "linkedin" | "private_host" | "robots" | "robots_unreadable" | "crawl_delay" | "content_signal" | "forbidden";
    }
  | { kind: "rate_limited"; retryAfterMs: number }
  | {
      kind: "error";
      code: "timeout" | "network" | "http_status" | "too_large" | "too_many_redirects" | "bad_url";
      status?: number;
    };

export type SearchHttp = {
  get(url: string, opts?: { accept?: string; conditional?: boolean }): Promise<HttpOutcome>;
  postJson(url: string, body: unknown): Promise<HttpOutcome>;
};

export type FetchLike = (
  url: string,
  init: {
    method: "GET" | "POST";
    headers: Record<string, string>;
    body?: string;
    redirect: "manual";
    signal: AbortSignal;
  },
) => Promise<{
  status: number;
  headers: HttpHeaders;
  /** The body as a stream, as real `fetch` returns it. When present it is read chunk by chunk under the size cap. */
  body?: ReadableStream<Uint8Array> | null;
  /** Fallback for stubs without a stream; reads the whole body. */
  text(): Promise<string>;
}>;

export type SearchHttpDeps = {
  fetchImpl: FetchLike;
  repo: SearchRepo;
  now(): Date;
  sleep(ms: number): Promise<void>;
  /** Minimum gap between two requests to a host (hostname, no port), in ms. */
  hostGapMs?: Record<string, number>;
  timeoutMs?: number;
  maxBytes?: number;
  /**
   * Tests only: lets requests reach loopback and private addresses (the fixture server listens on
   * 127.0.0.1). App code never sets this; without it every hop to such an address is refused.
   */
  testOnlyAllowPrivateHosts?: boolean;
};

const DEFAULT_GAP_MS = 2_000;
/** Remotive allows at most 4 calls a day and blocks more than 2 a minute (D1); 31 s keeps well under that. */
const BUILTIN_HOST_GAPS: Record<string, number> = { "remotive.com": 31_000 };
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const ROBOTS_MAX_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;
const DEFAULT_RETRY_AFTER_MS = 3_600_000;
const MAX_RETRY_AFTER_MS = 7 * 24 * 3_600_000;
/** A Crawl-delay above this is more than we will wait inside one run: the host is treated as closed to us. */
const MAX_CRAWL_DELAY_SECONDS = 60;
const ROBOTS_TTL_MS = 24 * 3_600_000;
/** After a robots.txt that could not be read (5xx, 429, network error) the host stays closed for this long. */
const ROBOTS_FAILURE_TTL_MS = 3_600_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

type Fetched = { status: number; headers: HttpHeaders; text: string; url: string };
type Transported = ({ kind: "response" } & Fetched) | Extract<HttpOutcome, { kind: "blocked" | "error" }>;

function parseRetryAfter(raw: string | null, nowMs: number): number {
  const value = raw?.trim();
  if (!value) return DEFAULT_RETRY_AFTER_MS;
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, MAX_RETRY_AFTER_MS);
  const date = Date.parse(value);
  return Number.isNaN(date) ? DEFAULT_RETRY_AFTER_MS : Math.min(Math.max(0, date - nowMs), MAX_RETRY_AFTER_MS);
}

/** 5xx, 429, a network error (status 0) and a 3xx without a usable target mean robots.txt could not be read. */
function robotsUnreadable(status: number): boolean {
  return status === 0 || status >= 500 || status === 429 || (status >= 300 && status < 400);
}

type FetchResponse = Awaited<ReturnType<FetchLike>>;

/** Starts closing a body we will not read, so the connection is freed. A failure to cancel changes nothing for the caller. */
function discardBody(res: FetchResponse): void {
  res.body?.cancel().catch(() => undefined);
}

/** The body text, or null when it passes `limit` bytes. A stream is cut off and cancelled at the cap. */
async function readCapped(res: FetchResponse, limit: number): Promise<string | null> {
  if (!res.body) {
    const text = await res.text();
    return Buffer.byteLength(text, "utf8") > limit ? null : text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

export function createSearchHttp(deps: SearchHttpDeps): SearchHttp {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = deps.maxBytes ?? DEFAULT_MAX_BYTES;
  const hostGaps = { ...BUILTIN_HOST_GAPS, ...deps.hostGapMs };
  const allowPrivateHosts = deps.testOnlyAllowPrivateHosts === true;

  const lastSlot = new Map<string, number>();
  // Parsed robots.txt per origin; `null` rules means "could not be read, stay out for now".
  const parsedRobots = new Map<string, { fetchedAt: string; rules: RobotsRules | null }>();

  function gapMs(url: URL): number {
    const base = hostGaps[url.hostname] ?? DEFAULT_GAP_MS;
    const known = parsedRobots.get(url.origin)?.rules;
    const delay = known ? crawlDelaySeconds(known, ROBOTS_AGENT) : null;
    // Capped here too: robots.txt is refetched through this same gap while an old, larger delay is still remembered.
    return delay === null ? base : Math.max(base, Math.min(delay, MAX_CRAWL_DELAY_SECONDS) * 1000);
  }

  /** Waits until the host's gap since its previous request has passed. Slots are reserved before sleeping, so parallel callers queue up. */
  async function waitForSlot(url: URL): Promise<void> {
    const now = deps.now().getTime();
    const last = lastSlot.get(url.host);
    const slot = last === undefined ? now : Math.max(now, last + gapMs(url));
    lastSlot.set(url.host, slot);
    if (slot > now) await deps.sleep(slot - now);
  }

  /** One network round trip with the timeout and body cap; the body is read only for 2xx answers. */
  async function fetchOnce(
    url: URL,
    method: "GET" | "POST",
    headers: Record<string, string>,
    body: string | undefined,
    limit: number,
  ): Promise<Fetched | Extract<HttpOutcome, { kind: "error" }>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await deps.fetchImpl(url.toString(), {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: "manual",
        signal: controller.signal,
      });
      let text = "";
      if (res.status >= 200 && res.status < 300) {
        const declared = Number(res.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > limit) {
          discardBody(res);
          return { kind: "error", code: "too_large" };
        }
        // Content-Length can be missing, or small for a compressed body that inflates, so the real bytes are counted.
        const capped = await readCapped(res, limit);
        if (capped === null) return { kind: "error", code: "too_large" };
        text = capped;
      } else {
        discardBody(res);
      }
      return { status: res.status, headers: res.headers, text, url: url.toString() };
    } catch {
      return { kind: "error", code: controller.signal.aborted ? "timeout" : "network" };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Sends the request and follows up to 3 redirects by hand. Every hop (robots.txt requests included)
   * is checked for LinkedIn, then for an address on this machine's own network, then by `check` (the
   * robots check), before any network call for that hop.
   */
  async function transport(
    method: "GET" | "POST",
    start: URL,
    baseHeaders: Record<string, string>,
    body: string | undefined,
    limit: number,
    check: ((url: URL) => Promise<Extract<HttpOutcome, { kind: "blocked" }> | null>) | null,
  ): Promise<Transported> {
    let url = start;
    let verb = method;
    let payload = body;
    let headers = baseHeaders;
    for (let followed = 0; ; followed += 1) {
      if (isLinkedIn(url)) return { kind: "blocked", why: "linkedin" };
      if (!allowPrivateHosts && isPrivateHost(url)) return { kind: "blocked", why: "private_host" };
      if (check) {
        const blocked = await check(url);
        if (blocked) return blocked;
      }
      await waitForSlot(url);
      const res = await fetchOnce(url, verb, headers, payload, limit);
      if ("kind" in res) return res;
      const location = res.headers.get("location");
      if (!REDIRECT_STATUSES.has(res.status) || !location) return { kind: "response", ...res };
      if (followed >= MAX_REDIRECTS) return { kind: "error", code: "too_many_redirects" };
      try {
        url = new URL(location, url);
      } catch {
        return { kind: "error", code: "bad_url" };
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") return { kind: "error", code: "bad_url" };
      if (verb === "POST" && res.status !== 307 && res.status !== 308) {
        verb = "GET";
        payload = undefined;
        headers = Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== "content-type"));
      }
    }
  }

  /** The rules for an origin, or null when robots.txt could not be read (stay out for now). */
  async function robotsFor(origin: URL): Promise<RobotsRules | null> {
    const key = origin.origin;
    const nowMs = deps.now().getTime();
    const stored = deps.repo.robots(key);
    if (stored) {
      const unreadable = robotsUnreadable(stored.status);
      const age = nowMs - Date.parse(stored.fetchedAt);
      if (age >= 0 && age < (unreadable ? ROBOTS_FAILURE_TTL_MS : ROBOTS_TTL_MS)) {
        const memo = parsedRobots.get(key);
        if (memo && memo.fetchedAt === stored.fetchedAt) return memo.rules;
        const rules = unreadable ? null : stored.status >= 400 ? parseRobots("") : parseRobots(stored.body ?? "");
        parsedRobots.set(key, { fetchedAt: stored.fetchedAt, rules });
        return rules;
      }
    }

    const robotsUrl = new URL("/robots.txt", key);
    const res = await transport(
      "GET",
      robotsUrl,
      { "User-Agent": USER_AGENT, Accept: "text/plain, */*;q=0.5" },
      undefined,
      ROBOTS_MAX_BYTES,
      null,
    );
    let status = 0;
    let body: string | null = null;
    if (res.kind === "response") {
      status = res.status;
      if (status >= 200 && status < 300) body = res.text;
    }
    const fetchedAt = deps.now().toISOString();
    deps.repo.saveRobots(key, { status, body, fetchedAt });
    const unreadable = robotsUnreadable(status);
    const rules = unreadable ? null : status >= 400 ? parseRobots("") : parseRobots(body ?? "");
    parsedRobots.set(key, { fetchedAt, rules });
    return rules;
  }

  async function checkRobots(url: URL): Promise<Extract<HttpOutcome, { kind: "blocked" }> | null> {
    const rules = await robotsFor(url);
    if (rules === null) return { kind: "blocked", why: "robots_unreadable" };
    // ai-input=no: a host that refuses use as AI input is not read, because its text would go to Claude.
    if (contentSignals(rules, ROBOTS_AGENT)["ai-input"] === "no") return { kind: "blocked", why: "content_signal" };
    if (!robotsAllows(rules, ROBOTS_AGENT, `${url.pathname}${url.search}`)) return { kind: "blocked", why: "robots" };
    // The host asks for more patience than we will give, so we stay out instead of waiting (or waiting forever).
    const delay = crawlDelaySeconds(rules, ROBOTS_AGENT);
    if (delay !== null && delay > MAX_CRAWL_DELAY_SECONDS) return { kind: "blocked", why: "crawl_delay" };
    return null;
  }

  async function request(
    method: "GET" | "POST",
    rawUrl: string,
    body: string | undefined,
    opts: { accept?: string; conditional?: boolean },
  ): Promise<HttpOutcome> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return { kind: "error", code: "bad_url" };
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return { kind: "error", code: "bad_url" };

    const headers: Record<string, string> = { "User-Agent": USER_AGENT, Accept: opts.accept ?? "*/*" };
    if (method === "POST") headers["Content-Type"] = "application/json";
    const conditional = method === "GET" && opts.conditional === true;
    let sentValidator = false;
    if (conditional) {
      const known = deps.repo.validators(rawUrl);
      if (known?.etag) {
        headers["If-None-Match"] = known.etag;
        sentValidator = true;
      }
      if (known?.lastModified) {
        headers["If-Modified-Since"] = known.lastModified;
        sentValidator = true;
      }
    }

    const res = await transport(method, url, headers, body, maxBytes, checkRobots);
    if (res.kind !== "response") return res;

    const { status } = res;
    // "Not modified" only means something when we asked with a validator; a bare 304 gives us nothing to reuse.
    if (status === 304 && sentValidator) return { kind: "not_modified" };
    if (status === 429 || status === 503) {
      return { kind: "rate_limited", retryAfterMs: parseRetryAfter(res.headers.get("retry-after"), deps.now().getTime()) };
    }
    if (status === 403) return { kind: "blocked", why: "forbidden" };
    if (status < 200 || status >= 300) return { kind: "error", code: "http_status", status };

    if (conditional) {
      const etag = res.headers.get("etag");
      const lastModified = res.headers.get("last-modified");
      if (etag || lastModified) deps.repo.saveValidators(rawUrl, { etag, lastModified });
    }
    return { kind: "ok", status, url: res.url, text: res.text, headers: res.headers };
  }

  return {
    get: (url, opts = {}) => request("GET", url, undefined, opts),
    postJson: (url, body) => request("POST", url, JSON.stringify(body), { accept: "application/json" }),
  };
}
