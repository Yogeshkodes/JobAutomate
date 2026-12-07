import { isLinkedIn } from "../../intake/intake.js";
import type { HttpOutcome, SearchHttp } from "../http.js";
import type { Listing } from "../types.js";
import { outcomeToResult, type ConnectorResult } from "./types.js";

export type ConnectorOptions = { baseUrl?: string };

export function baseOf(opts: ConnectorOptions | undefined, fallback: string): string {
  return (opts?.baseUrl ?? fallback).replace(/\/+$/, "");
}

/** A trimmed, non-empty string, else null. */
export function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** A string, or a list of strings joined with ", ", else null. */
export function textOrList(value: unknown): string | null {
  if (Array.isArray(value)) return text(value.filter((part): part is string => typeof part === "string" && part.trim() !== "").join(", "));
  return text(value);
}

/** An id given as a string or a finite number, as a string. */
export function idOf(value: unknown): string | null {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  return text(value);
}

/** The text when it is an http(s) URL, else null. */
export function webUrl(value: unknown): string | null {
  const raw = text(value);
  if (raw === null) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? raw : null;
  } catch {
    return null;
  }
}

/** An apply link: an http(s) URL that is not LinkedIn (D4). */
export function applyLink(value: unknown): string | null {
  const raw = webUrl(value);
  return raw !== null && !isLinkedIn(new URL(raw)) ? raw : null;
}

const ZONELESS = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

/** A date as an ISO string: unix seconds or milliseconds, an ISO or RFC 2822 string. Zone-less strings are read as UTC. */
export function toIso(value: unknown): string | null {
  let ms: number;
  if (typeof value === "number") {
    ms = value < 1e11 ? value * 1000 : value;
  } else if (typeof value === "string") {
    const raw = value.trim();
    if (raw === "") return null;
    if (/^\d+$/.test(raw)) return toIso(Number(raw));
    ms = Date.parse(ZONELESS.test(raw) ? `${raw.replace(" ", "T")}Z` : raw);
  } else {
    return null;
  }
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
}

export function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Collects the listings of one connector run over one or more requests.
 * A blocked, rate-limited or failed request ends the run (it is never retried or worked around). Listings read
 * before it are kept and returned with the failure's status, detail and retryAfterMs, so the runner both admits
 * them and still backs off from the source.
 */
export class Gatherer {
  readonly listings: Listing[] = [];
  private readonly seen = new Set<string>();
  private oks = 0;
  private unchanged = 0;
  private failure: ConnectorResult | null = null;

  /**
   * Fetches a URL. `unchanged`: 304, skip this request only; `stop`: the whole run ends here. A conditional GET
   * (the default) sends the stored ETag / Last-Modified back; pass `conditional: false` for a request whose
   * answer must always be read.
   */
  async get(
    http: SearchHttp,
    url: string,
    accept: string,
    opts: { conditional?: boolean } = {},
  ): Promise<{ text: string } | "unchanged" | "stop"> {
    return this.take(await http.get(url, { accept, conditional: opts.conditional ?? true }));
  }

  /** POSTs a JSON body; the results mean the same as for `get`. */
  async post(http: SearchHttp, url: string, body: unknown): Promise<{ text: string } | "unchanged" | "stop"> {
    return this.take(await http.postJson(url, body));
  }

  private take(outcome: HttpOutcome): { text: string } | "unchanged" | "stop" {
    if (outcome.kind === "ok") {
      this.oks += 1;
      return { text: outcome.text };
    }
    const mapped = outcomeToResult(outcome);
    if (mapped === null) return "stop";
    if (mapped.status === "not_modified") {
      this.unchanged += 1;
      return "unchanged";
    }
    this.failure = mapped;
    return "stop";
  }

  /** The response body was not the documented shape. */
  badShape(): "stop" {
    this.failure = { status: "unexpected_shape", listings: [] };
    return "stop";
  }

  add(listing: Listing): void {
    if (this.seen.has(listing.externalId)) return;
    this.seen.add(listing.externalId);
    this.listings.push(listing);
  }

  result(): ConnectorResult {
    if (this.failure) return { ...this.failure, listings: this.listings };
    if (this.oks > 0 || this.listings.length > 0) return { status: "ok", listings: this.listings };
    if (this.unchanged > 0) return { status: "not_modified", listings: [] };
    return this.failure ?? { status: "ok", listings: [] };
  }
}
