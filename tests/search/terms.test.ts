import { describe, expect, test } from "vitest";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { deriveSearchTerms } from "../../src/search/terms.js";

function search(over: Partial<Settings["search"]> = {}): Settings["search"] {
  return { ...structuredClone(DEFAULT_SETTINGS.search), ...over };
}

function profile(over: Partial<Profile> = {}): Profile {
  return { ...emptyProfile(), ...over };
}

function exp(title: string, company = "Acme") {
  return { company, title, start: "2020-01", highlights: [] };
}

describe("deriveSearchTerms", () => {
  test("roles come from settings when given", () => {
    const terms = deriveSearchTerms(
      profile({ experience: [exp("Backend Engineer")] }),
      search({ roles: ["React Developer", "Frontend Engineer"] }),
    );
    expect(terms.roles).toEqual(["React Developer", "Frontend Engineer"]);
  });

  test("else from the 3 latest experience titles, deduplicated", () => {
    const terms = deriveSearchTerms(
      profile({
        experience: [exp("Software Engineer"), exp("software engineer"), exp("Tech Lead"), exp("Intern"), exp("Analyst")],
      }),
      search(),
    );
    // The first three entries are the latest; the second is a case-insensitive duplicate of the first.
    expect(terms.roles).toEqual(["Software Engineer", "Tech Lead"]);
  });

  test("the latest roles are picked by date, whatever order the profile stores them in", () => {
    const job = (title: string, start: string, end?: string) => ({ company: "Acme", title, start, ...(end ? { end } : {}), highlights: [] });
    const terms = deriveSearchTerms(
      profile({
        experience: [
          job("Trainee", "2015-01", "2016-01"),
          job("Junior Developer", "Mar 2016", "Dec 2018"),
          job("Analyst", "2016-06", "2017-01"),
          job("Software Engineer", "2019-01", "2022-06"),
          job("Senior Engineer", "2022-07", "Present"),
        ],
      }),
      search(),
    );
    expect(terms.roles).toEqual(["Senior Engineer", "Software Engineer", "Junior Developer"]);
  });

  test("country IN adds asia and apac even when the location does not say India", () => {
    const terms = deriveSearchTerms(profile({ location: "Pune" }), search({ country: "IN" }));
    expect(terms.regions).toEqual(expect.arrayContaining(["asia", "apac"]));
  });

  test("India location adds asia and apac regions", () => {
    const terms = deriveSearchTerms(profile({ location: "Pune, India" }), search());
    expect(terms.locations).toEqual(["Pune", "India"]);
    expect(terms.regions).toEqual(["pune", "india", "worldwide", "anywhere", "global", "asia", "apac"]);
  });

  test("no roles and no experience → roles []", () => {
    const terms = deriveSearchTerms(profile(), search());
    expect(terms.roles).toEqual([]);
  });

  test("settings locations and regions win over the profile location", () => {
    const terms = deriveSearchTerms(
      profile({ location: "Pune, India" }),
      search({ locations: ["Berlin"], regions: ["Europe", "EMEA"] }),
    );
    expect(terms.locations).toEqual(["Berlin"]);
    expect(terms.regions).toEqual(["Europe", "EMEA"]);
  });

  test("a non-India location adds only the generic regions", () => {
    const terms = deriveSearchTerms(profile({ location: "Berlin, Germany" }), search());
    expect(terms.regions).toEqual(["berlin", "germany", "worldwide", "anywhere", "global"]);
  });

  test("skills are the first 10, and the other settings pass through", () => {
    const skills = Array.from({ length: 12 }, (_, i) => `skill${i}`);
    const terms = deriveSearchTerms(
      profile({ skills }),
      search({ remoteOnly: true, maxAgeDays: 7, excludeKeywords: ["intern"], country: "IN" }),
    );
    expect(terms.skills).toEqual(skills.slice(0, 10));
    expect(terms.remoteOnly).toBe(true);
    expect(terms.maxAgeDays).toBe(7);
    expect(terms.excludeKeywords).toEqual(["intern"]);
    expect(terms.country).toBe("IN");
  });
});
