import type { Settings } from "../config/settings.js";
import type { Profile } from "../profile/schema.js";

export type SearchTerms = {
  roles: string[];
  skills: string[];
  locations: string[];
  regions: string[];
  remoteOnly: boolean;
  maxAgeDays: number;
  excludeKeywords: string[];
  country: string;
};

const LATEST_EXPERIENCE_COUNT = 3;
const MAX_SKILLS = 10;
const GENERIC_REGIONS = ["worldwide", "anywhere", "global"];

function splitCommas(text: string): string[] {
  return text
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

function dedupeIgnoringCase(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const ONGOING = /\b(present|current|now|ongoing|till date|today)\b/i;

/** Year*12+month from free text like "2022-07", "Mar 2016" or "2019"; null when no year is found. */
function monthIndex(text: string): number | null {
  const year = /\b(19|20)\d{2}\b/.exec(text);
  if (!year) return null;
  const numeric = /\b(?:19|20)\d{2}[-/.](\d{1,2})\b/.exec(text) ?? /\b(\d{1,2})[-/.](?:19|20)\d{2}\b/.exec(text);
  const named = MONTHS.findIndex((m) => new RegExp(`\\b${m}`, "i").test(text));
  const month = numeric ? Math.min(Math.max(Number(numeric[1]), 1), 12) - 1 : named >= 0 ? named : 0;
  return Number(year[0]) * 12 + month;
}

/** Sort key: a job with no end (or "Present") is the latest; otherwise by end, then start. Unknown dates sort last. */
function recency(entry: Profile["experience"][number]): [number, number] {
  const ongoing = entry.end === undefined || entry.end.trim() === "" || ONGOING.test(entry.end);
  const end = ongoing ? Number.POSITIVE_INFINITY : (monthIndex(entry.end ?? "") ?? Number.NEGATIVE_INFINITY);
  return [end, monthIndex(entry.start) ?? Number.NEGATIVE_INFINITY];
}

function newestFirst(experience: Profile["experience"]): Profile["experience"] {
  // Array.prototype.sort is stable, so entries with equal dates keep the order the user entered.
  return [...experience].sort((a, b) => {
    const [aEnd, aStart] = recency(a);
    const [bEnd, bStart] = recency(b);
    if (aEnd !== bEnd) return bEnd > aEnd ? 1 : -1;
    if (aStart !== bStart) return bStart > aStart ? 1 : -1;
    return 0;
  });
}

/** What to look for, taken from the user's settings first and from the profile when a setting is empty (D6). */
export function deriveSearchTerms(profile: Profile, search: Settings["search"]): SearchTerms {
  // The profile does not promise any order, so the latest roles are picked by their dates.
  const roles =
    search.roles.length > 0
      ? search.roles
      : dedupeIgnoringCase(
          newestFirst(profile.experience)
            .slice(0, LATEST_EXPERIENCE_COUNT)
            .map((entry) => entry.title.trim())
            .filter((title) => title !== ""),
        );

  const locations = search.locations.length > 0 ? search.locations : splitCommas(profile.location);

  let regions = search.regions;
  if (regions.length === 0) {
    const parts = locations.flatMap(splitCommas).map((part) => part.toLowerCase());
    regions = dedupeIgnoringCase([
      ...parts,
      ...GENERIC_REGIONS,
      ...(parts.includes("india") || search.country === "IN" ? ["asia", "apac"] : []),
    ]);
  }

  return {
    roles,
    skills: profile.skills.slice(0, MAX_SKILLS),
    locations,
    regions,
    remoteOnly: search.remoteOnly,
    maxAgeDays: search.maxAgeDays,
    excludeKeywords: search.excludeKeywords,
    country: search.country,
  };
}
