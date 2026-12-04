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

/** What to look for, taken from the user's settings first and from the profile when a setting is empty (D6). */
export function deriveSearchTerms(profile: Profile, search: Settings["search"]): SearchTerms {
  // Experience is kept in the order the user entered it, newest first, so the first entries are the latest.
  const roles =
    search.roles.length > 0
      ? search.roles
      : dedupeIgnoringCase(
          profile.experience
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
      ...(parts.includes("india") ? ["asia", "apac"] : []),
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
