import { isLinkedIn } from "../intake/intake.js";
import type { SearchTerms } from "./terms.js";
import type { Listing } from "./types.js";

export type PrefilterResult =
  | { pass: true }
  | { pass: false; reason: "linkedin" | "too_old" | "excluded_keyword" | "title_mismatch" | "location" };

const DAY_MS = 24 * 60 * 60 * 1000;
const STOPWORDS = new Set(["the", "a", "an", "of", "and", "for", "in", "at", "sr", "jr", "senior", "junior", "lead", "i", "ii", "iii"]);
const DEVELOPER_CLASS = new Set(["developer", "engineer", "programmer"]);
const DEVELOPER_TOKEN = "developer";

/** Lowercase tokens of a job title or role, with spelling variants folded together and filler words dropped. */
function significantTokens(text: string): string[] {
  const normalised = text
    .toLowerCase()
    .replace(/\bfront[\s-]?end\b/g, "frontend")
    .replace(/\bback[\s-]?end\b/g, "backend")
    .replace(/\bfull[\s-]?stack\b/g, "fullstack");
  const tokens: string[] = [];
  for (const raw of normalised.match(/[a-z0-9+#.]+/g) ?? []) {
    const token = raw.replace(/^\.+|\.+$/g, "");
    if (token === "" || STOPWORDS.has(token)) continue;
    tokens.push(DEVELOPER_CLASS.has(token) ? DEVELOPER_TOKEN : token);
  }
  return tokens;
}

function titleMatchesRole(titleTokens: Set<string>, role: string): boolean {
  const roleTokens = significantTokens(role);
  // A role made only of filler words (for example "Senior") would match everything, so it matches nothing.
  return roleTokens.length > 0 && roleTokens.every((token) => titleTokens.has(token));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when `location` contains any entry (or any comma part of an entry) as a whole word or phrase. */
function namesAny(location: string, entries: string[]): boolean {
  const haystack = location.toLowerCase();
  for (const entry of entries) {
    for (const part of entry.split(",")) {
      const needle = part.trim().toLowerCase();
      if (needle === "") continue;
      if (new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(needle)}(?:$|[^a-z0-9])`).test(haystack)) return true;
    }
  }
  return false;
}

function isLinkedInUrl(url: string): boolean {
  try {
    return isLinkedIn(new URL(url));
  } catch {
    // An unparseable URL cannot be fetched; the runner rejects it when it admits the listing.
    return false;
  }
}

function tooOld(postedAt: string | null, maxAgeDays: number, now: Date): boolean {
  if (postedAt === null) return false;
  const posted = Date.parse(postedAt);
  if (Number.isNaN(posted)) return false;
  return now.getTime() - posted > maxAgeDays * DAY_MS;
}

/** "Remote", "Fully Remote" or "100% remote" name no place, so they are treated like an empty location. */
function saysOnlyRemote(location: string): boolean {
  return location.toLowerCase().replace(/\b(fully|full|100%?|remote|anywhere|work from home|wfh)\b|%/g, "").replace(/[^a-z0-9]/g, "") === "";
}

function locationFits(listing: Listing, terms: SearchTerms): boolean {
  const raw = (listing.location ?? "").trim();
  const location = saysOnlyRemote(raw) ? "" : raw;
  const remoteFits = location === "" || namesAny(location, terms.regions);
  const onsiteFits = !terms.remoteOnly && location !== "" && namesAny(location, terms.locations);
  if (listing.remote === true) return remoteFits;
  if (listing.remote === false) return onsiteFits;
  // Remote flag unknown: keep the listing if either rule could apply; triage judges the real fit.
  return remoteFits || onsiteFits;
}

/** Cheap, permissive checks that run before any AI call (D7). Checks run in this order and the first failure wins. */
export function prefilter(listing: Listing, terms: SearchTerms, now: Date): PrefilterResult {
  if (isLinkedInUrl(listing.url)) return { pass: false, reason: "linkedin" };
  if (tooOld(listing.postedAt, terms.maxAgeDays, now)) return { pass: false, reason: "too_old" };

  // Whole words only, so "intern" does not drop "Internal Tools".
  const excluded = terms.excludeKeywords.some((keyword) => keyword.trim() !== "" && namesAny(listing.title, [keyword.replace(/,/g, " ")]));
  if (excluded) return { pass: false, reason: "excluded_keyword" };

  const titleTokens = new Set(significantTokens(listing.title));
  if (!terms.roles.some((role) => titleMatchesRole(titleTokens, role))) return { pass: false, reason: "title_mismatch" };

  if (!locationFits(listing, terms)) return { pass: false, reason: "location" };
  return { pass: true };
}
