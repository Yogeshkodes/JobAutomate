import type { HttpOutcome, SearchHttp } from "../http.js";
import type { SearchTerms } from "../terms.js";
import type { Listing, SourceId, SourceStatus } from "../types.js";

export type ConnectorResult = {
  status: SourceStatus;
  listings: Listing[];
  /** An error class or code only, never a URL, a response body or listing text. */
  detail?: string;
  retryAfterMs?: number;
};

export type ConnectorContext = {
  http: SearchHttp;
  terms: SearchTerms;
  now: Date;
  /** Lets a connector skip detail requests for listings the pre-filter would drop. */
  keep?: (listing: Listing) => boolean;
};

export type Connector = {
  id: SourceId;
  label: string;
  minIntervalMinutes: number;
  fetch(ctx: ConnectorContext): Promise<ConnectorResult>;
};

type BlockedWhy = Extract<HttpOutcome, { kind: "blocked" }>["why"];

/** The robots.txt reasons, as the source's detail code. Any other block is a plain `blocked`. */
const ROBOTS_DETAIL: Partial<Record<BlockedWhy, string>> = {
  robots: "disallowed",
  robots_unreadable: "unreadable",
  crawl_delay: "crawl_delay",
  content_signal: "content_signal",
};

/** Maps a non-ok HTTP outcome to a connector result; an ok outcome is the caller's to read, so it gives null. */
export function outcomeToResult(outcome: HttpOutcome): ConnectorResult | null {
  switch (outcome.kind) {
    case "ok":
      return null;
    case "not_modified":
      return { status: "not_modified", listings: [] };
    case "blocked": {
      // One status for scheduling; the detail tells the user why robots.txt keeps us out.
      const robotsDetail = ROBOTS_DETAIL[outcome.why];
      return robotsDetail === undefined
        ? { status: "blocked", listings: [] }
        : { status: "blocked_robots", listings: [], detail: robotsDetail };
    }
    case "rate_limited":
      return { status: "rate_limited", listings: [], retryAfterMs: outcome.retryAfterMs };
    case "error":
      return { status: "error", listings: [], detail: outcome.code };
  }
}
