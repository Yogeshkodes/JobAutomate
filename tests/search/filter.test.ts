import { describe, expect, test } from "vitest";
import { prefilter } from "../../src/search/filter.js";
import type { SearchTerms } from "../../src/search/terms.js";
import type { Listing } from "../../src/search/types.js";

const NOW = new Date("2026-12-04T12:00:00.000Z");

function terms(over: Partial<SearchTerms> = {}): SearchTerms {
  return {
    roles: ["Frontend Developer"],
    skills: [],
    locations: ["Pune", "India"],
    regions: ["pune", "india", "worldwide", "anywhere", "global", "asia", "apac"],
    remoteOnly: false,
    maxAgeDays: 14,
    excludeKeywords: [],
    country: "IN",
    ...over,
  };
}

function listing(over: Partial<Listing> = {}): Listing {
  return {
    source: "remoteok",
    sourceLabel: "Remote OK",
    externalId: "1",
    url: "https://remoteok.com/remote-jobs/1",
    applyUrl: null,
    company: "Acme",
    title: "Frontend Developer",
    location: "Worldwide",
    remote: true,
    postedAt: "2026-12-01T00:00:00.000Z",
    text: "A job.",
    applyPolicy: "any",
    ...over,
  };
}

const pass = { pass: true };

describe("prefilter title", () => {
  test('Front-End Engineer matches role "Frontend Developer"', () => {
    expect(prefilter(listing({ title: "Front-End Engineer" }), terms(), NOW)).toEqual(pass);
    expect(prefilter(listing({ title: "Front End Developer (React)" }), terms(), NOW)).toEqual(pass);
  });

  test('Sales Engineer does not match "Software Engineer"', () => {
    expect(prefilter(listing({ title: "Sales Engineer" }), terms({ roles: ["Software Engineer"] }), NOW)).toEqual({
      pass: false,
      reason: "title_mismatch",
    });
  });

  test('"Senior React Developer" matches "React Developer"', () => {
    expect(prefilter(listing({ title: "Senior React Developer" }), terms({ roles: ["React Developer"] }), NOW)).toEqual(
      pass,
    );
  });

  test("a role matches when any one of several roles matches", () => {
    const t = terms({ roles: ["Data Analyst", "Back-end Engineer"] });
    expect(prefilter(listing({ title: "Backend Programmer" }), t, NOW)).toEqual(pass);
    expect(prefilter(listing({ title: "Graphic Designer" }), t, NOW)).toEqual({ pass: false, reason: "title_mismatch" });
  });

  test("seniority words in the role are ignored", () => {
    const t = terms({ roles: ["Senior Full-Stack Engineer"] });
    expect(prefilter(listing({ title: "Full Stack Developer" }), t, NOW)).toEqual(pass);
  });

  test("tokens like c# and node.js are kept whole", () => {
    expect(prefilter(listing({ title: "Node.js Developer" }), terms({ roles: ["Node.js Developer"] }), NOW)).toEqual(pass);
    expect(prefilter(listing({ title: "Java Developer" }), terms({ roles: ["C# Developer"] }), NOW)).toEqual({
      pass: false,
      reason: "title_mismatch",
    });
  });
});

describe("prefilter location", () => {
  test("US Only remote listing fails location for an India user", () => {
    expect(prefilter(listing({ location: "US Only", remote: true }), terms(), NOW)).toEqual({
      pass: false,
      reason: "location",
    });
  });

  test("Worldwide and empty location pass", () => {
    expect(prefilter(listing({ location: "Worldwide" }), terms(), NOW)).toEqual(pass);
    expect(prefilter(listing({ location: "" }), terms(), NOW)).toEqual(pass);
    expect(prefilter(listing({ location: null }), terms(), NOW)).toEqual(pass);
  });

  test("a location that only says remote states no restriction", () => {
    for (const location of ["Remote", "Fully Remote", "100% remote", "Remote / Anywhere"]) {
      expect(prefilter(listing({ location, remote: true }), terms(), NOW)).toEqual(pass);
    }
    expect(prefilter(listing({ location: "Remote (US only)", remote: true }), terms(), NOW)).toEqual({ pass: false, reason: "location" });
  });

  test("an excluded keyword only matches whole words", () => {
    const t = terms({ excludeKeywords: ["intern"] });
    expect(prefilter(listing({ title: "Frontend Developer, Internal Tools" }), t, NOW)).toEqual(pass);
    expect(prefilter(listing({ title: "Frontend Developer Intern" }), t, NOW)).toEqual({ pass: false, reason: "excluded_keyword" });
  });

  test("a remote listing naming a region passes", () => {
    expect(prefilter(listing({ location: "Remote - India" }), terms(), NOW)).toEqual(pass);
  });

  test("a region only counts as a whole word", () => {
    expect(prefilter(listing({ location: "Indiana, USA" }), terms(), NOW)).toEqual({ pass: false, reason: "location" });
  });

  test('on-site Pune listing passes for location "Pune, India" and fails when remoteOnly', () => {
    const onsite = listing({ location: "Pune, Maharashtra", remote: false });
    const t = terms({ locations: ["Pune, India"] });
    expect(prefilter(onsite, t, NOW)).toEqual(pass);
    expect(prefilter(onsite, { ...t, remoteOnly: true }, NOW)).toEqual({ pass: false, reason: "location" });
  });

  test("an on-site listing elsewhere fails", () => {
    expect(prefilter(listing({ location: "Berlin", remote: false }), terms(), NOW)).toEqual({
      pass: false,
      reason: "location",
    });
  });

  test("unknown remote flag passes when either the remote or the on-site rule is met", () => {
    expect(prefilter(listing({ location: "Pune", remote: null }), terms(), NOW)).toEqual(pass);
    expect(prefilter(listing({ location: "Worldwide", remote: null }), terms({ remoteOnly: true }), NOW)).toEqual(pass);
    expect(prefilter(listing({ location: "Berlin", remote: null }), terms(), NOW)).toEqual({
      pass: false,
      reason: "location",
    });
  });
});

describe("prefilter age, keywords and LinkedIn", () => {
  test("older than maxAgeDays → too_old; unknown date passes", () => {
    expect(prefilter(listing({ postedAt: "2026-11-01T00:00:00.000Z" }), terms(), NOW)).toEqual({
      pass: false,
      reason: "too_old",
    });
    expect(prefilter(listing({ postedAt: "2026-11-25T00:00:00.000Z" }), terms(), NOW)).toEqual(pass);
    expect(prefilter(listing({ postedAt: null }), terms(), NOW)).toEqual(pass);
    expect(prefilter(listing({ postedAt: "not a date" }), terms(), NOW)).toEqual(pass);
  });

  test("excludeKeywords is case-insensitive", () => {
    const t = terms({ excludeKeywords: ["INTERN"] });
    expect(prefilter(listing({ title: "Frontend Developer Intern" }), t, NOW)).toEqual({
      pass: false,
      reason: "excluded_keyword",
    });
    expect(prefilter(listing({ title: "Frontend Developer" }), terms({ excludeKeywords: ["intern", " "] }), NOW)).toEqual(
      pass,
    );
  });

  test("LinkedIn listing URL → linkedin", () => {
    expect(prefilter(listing({ url: "https://www.linkedin.com/jobs/view/123" }), terms(), NOW)).toEqual({
      pass: false,
      reason: "linkedin",
    });
    expect(prefilter(listing({ url: "https://lnkd.in/abc" }), terms(), NOW)).toEqual({ pass: false, reason: "linkedin" });
  });

  test("checks run in the stated order", () => {
    const bad = listing({
      url: "https://www.linkedin.com/jobs/view/1",
      postedAt: "2026-01-01T00:00:00.000Z",
      title: "Sales Intern",
      location: "US Only",
    });
    const t = terms({ excludeKeywords: ["intern"] });
    expect(prefilter(bad, t, NOW)).toEqual({ pass: false, reason: "linkedin" });
    const old = { ...bad, url: "https://example.com/1" };
    expect(prefilter(old, t, NOW)).toEqual({ pass: false, reason: "too_old" });
    const fresh = { ...old, postedAt: null };
    expect(prefilter(fresh, t, NOW)).toEqual({ pass: false, reason: "excluded_keyword" });
    const noKeyword = { ...fresh, title: "Sales Manager" };
    expect(prefilter(noKeyword, t, NOW)).toEqual({ pass: false, reason: "title_mismatch" });
    const rightTitle = { ...noKeyword, title: "Frontend Developer" };
    expect(prefilter(rightTitle, t, NOW)).toEqual({ pass: false, reason: "location" });
  });
});
