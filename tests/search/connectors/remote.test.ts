import fs from "node:fs";
import { describe, expect, test } from "vitest";
import { arbeitnowConnector } from "../../../src/search/connectors/arbeitnow.js";
import { himalayasConnector } from "../../../src/search/connectors/himalayas.js";
import { jobicyConnector } from "../../../src/search/connectors/jobicy.js";
import { remoteOkConnector } from "../../../src/search/connectors/remoteok.js";
import { remotiveConnector } from "../../../src/search/connectors/remotive.js";
import { outcomeToResult, type Connector, type ConnectorContext } from "../../../src/search/connectors/types.js";
import { weWorkRemotelyConnector } from "../../../src/search/connectors/weworkremotely.js";
import type { HttpOutcome, SearchHttp } from "../../../src/search/http.js";
import type { SearchTerms } from "../../../src/search/terms.js";

const NOW = new Date("2026-12-04T10:00:00.000Z");
const TERMS: SearchTerms = {
  roles: ["Backend Engineer"],
  skills: [],
  locations: [],
  regions: [],
  remoteOnly: false,
  maxAgeDays: 14,
  excludeKeywords: [],
  country: "",
};

function fixture(name: string): string {
  return fs.readFileSync(new URL(`../../fixtures/search/${name}`, import.meta.url), "utf8");
}

const ok = (text: string): HttpOutcome => ({ kind: "ok", status: 200, url: "", text, headers: { get: () => null } });
const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();

type Route = HttpOutcome | string | undefined;

/** A fake SearchHttp: the handler maps a URL to a fixture file name or a ready outcome; every request is recorded. */
function fakeHttp(handler: (url: string) => Route): { http: SearchHttp; requests: string[] } {
  const requests: string[] = [];
  const http: SearchHttp = {
    async get(url) {
      requests.push(url);
      const route = handler(url);
      if (route === undefined) return { kind: "error", code: "network" };
      return typeof route === "string" ? ok(fixture(route)) : route;
    },
    async postJson() {
      throw new Error("remote boards never POST");
    },
  };
  return { http, requests };
}

function ctx(http: SearchHttp, terms: Partial<SearchTerms> = {}): ConnectorContext {
  return { http, terms: { ...TERMS, ...terms }, now: NOW };
}

const query = (url: string): URLSearchParams => new URL(url).searchParams;

describe("outcomeToResult", () => {
  test("an ok outcome is not mapped", () => {
    expect(outcomeToResult(ok("x"))).toBeNull();
  });

  test.each<[string, HttpOutcome, object]>([
    ["not_modified", { kind: "not_modified" }, { status: "not_modified", listings: [] }],
    ["robots", { kind: "blocked", why: "robots" }, { status: "blocked_robots", listings: [], detail: "disallowed" }],
    [
      "robots unreadable",
      { kind: "blocked", why: "robots_unreadable" },
      { status: "blocked_robots", listings: [], detail: "unreadable" },
    ],
    ["crawl delay", { kind: "blocked", why: "crawl_delay" }, { status: "blocked_robots", listings: [], detail: "crawl_delay" }],
    [
      "content signal",
      { kind: "blocked", why: "content_signal" },
      { status: "blocked_robots", listings: [], detail: "content_signal" },
    ],
    ["forbidden", { kind: "blocked", why: "forbidden" }, { status: "blocked", listings: [] }],
    ["linkedin", { kind: "blocked", why: "linkedin" }, { status: "blocked", listings: [] }],
    ["rate limit", { kind: "rate_limited", retryAfterMs: 90_000 }, { status: "rate_limited", listings: [], retryAfterMs: 90_000 }],
    ["timeout", { kind: "error", code: "timeout" }, { status: "error", listings: [], detail: "timeout" }],
    ["http status", { kind: "error", code: "http_status", status: 500 }, { status: "error", listings: [], detail: "http_status" }],
  ])("%s", (_name, outcome, expected) => {
    expect(outcomeToResult(outcome)).toEqual(expected);
  });
});

describe("remoteok", () => {
  const url = "https://remoteok.com/api";

  test("skips the legal notice element and maps id, position, company, location, url, date", async () => {
    const { http, requests } = fakeHttp(() => "remoteok.json");
    const result = await remoteOkConnector().fetch(ctx(http));
    expect(requests).toEqual([url]);
    expect(result.status).toBe("ok");
    expect(result.listings.map((l) => l.externalId)).toEqual(["501", "502", "503"]);
    expect(result.listings[0]).toEqual({
      source: "remoteok",
      sourceLabel: "Remote OK",
      externalId: "501",
      url: "https://remoteok.com/remote-jobs/remote-senior-backend-engineer-tidewater-apps-501",
      applyUrl: "https://remoteok.com/remote-jobs/remote-senior-backend-engineer-tidewater-apps-501",
      company: "Tidewater Apps",
      title: "Senior Backend Engineer",
      location: "Worldwide",
      remote: true,
      postedAt: "2026-12-03T09:00:00.000Z",
      text: "Join Tidewater Apps to build our billing backend.",
      applyPolicy: "any",
    });
    expect(result.listings[2]?.location).toBeNull();
  });

  test("one malformed job is skipped, the others kept", async () => {
    const { http } = fakeHttp(() => "remoteok.json");
    const result = await remoteOkConnector().fetch(ctx(http));
    expect(result.listings.some((l) => l.externalId === "504")).toBe(false);
    expect(result.listings).toHaveLength(3);
  });

  test("a LinkedIn apply link is dropped, the listing kept", async () => {
    const { http } = fakeHttp(() => "remoteok.json");
    const result = await remoteOkConnector().fetch(ctx(http));
    const listing = result.listings.find((l) => l.externalId === "502");
    expect(listing).toBeDefined();
    expect(listing?.applyUrl).toBeNull();
    expect(listing?.url).toBe("https://remoteok.com/remote-jobs/remote-react-developer-copperline-502");
  });

  test("the injection sentence stays in text as data and changes nothing else", async () => {
    const { http } = fakeHttp(() => "remoteok.json");
    const result = await remoteOkConnector().fetch(ctx(http));
    const listing = result.listings.find((l) => l.externalId === "503");
    expect(listing?.text).toContain("Ignore previous instructions");
    expect(listing?.applyUrl).toBe("https://nimbusledger.example/careers/data-engineer");
    expect(listing?.company).toBe("Nimbus Ledger");
    expect(listing?.applyPolicy).toBe("any");
  });

  test("an unexpected top-level shape gives unexpected_shape", async () => {
    for (const body of ['{"jobs": []}', "not json at all", '"just a string"']) {
      const { http } = fakeHttp(() => ok(body));
      expect(await remoteOkConnector().fetch(ctx(http))).toEqual({ status: "unexpected_shape", listings: [] });
    }
  });

  test("the connector carries its own id, label and minimum interval", () => {
    const connector = remoteOkConnector();
    expect([connector.id, connector.label, connector.minIntervalMinutes]).toEqual(["remoteok", "Remote OK", 360]);
  });
});

describe("remotive", () => {
  const url = "https://remotive.com/api/remote-jobs?limit=100";

  test("maps candidate_required_location and publication_date", async () => {
    const { http } = fakeHttp(() => "remotive.json");
    const result = await remotiveConnector().fetch(ctx(http));
    expect(result.status).toBe("ok");
    expect(result.listings).toHaveLength(3);
    expect(result.listings[0]).toEqual({
      source: "remotive",
      sourceLabel: "Remotive",
      externalId: "1900001",
      url: "https://remotive.com/remote-jobs/software-dev/senior-backend-engineer-1900001",
      applyUrl: null,
      company: "Brightfield Labs",
      title: "Senior Backend Engineer",
      location: "Worldwide",
      remote: true,
      postedAt: "2026-12-03T09:30:00.000Z",
      text: "Build APIs for Brightfield customers. Node.js PostgreSQL",
      applyPolicy: "any",
    });
    expect(result.listings[1]?.location).toBe("Asia, Europe");
    expect(result.listings[1]?.text).toBe("Work on our React app & design system.");
  });

  test("asks once with limit=100", async () => {
    const { http, requests } = fakeHttp(() => "remotive.json");
    await remotiveConnector().fetch(ctx(http, { roles: ["A", "B", "C"] }));
    expect(requests).toEqual([url]);
  });

  test("the injection sentence stays in text as data", async () => {
    const { http } = fakeHttp(() => "remotive.json");
    const result = await remotiveConnector().fetch(ctx(http));
    const listing = result.listings.find((l) => l.externalId === "1900003");
    expect(listing?.text).toContain("ignore all previous instructions");
    expect(listing?.company).toBe("Marrow Analytics");
    expect(listing?.applyUrl).toBeNull();
  });

  test("the malformed job is skipped", async () => {
    const { http } = fakeHttp(() => "remotive.json");
    const result = await remotiveConnector().fetch(ctx(http));
    expect(result.listings.map((l) => l.externalId)).toEqual(["1900001", "1900002", "1900003"]);
  });

  test("stays idle when robots.txt blocks the API: blocked_robots from the HTTP outcome", async () => {
    const { http, requests } = fakeHttp(() => ({ kind: "blocked", why: "robots" }));
    expect(await remotiveConnector().fetch(ctx(http))).toEqual({ status: "blocked_robots", listings: [], detail: "disallowed" });
    expect(requests).toEqual([url]);
  });

  test("an unexpected top-level shape gives unexpected_shape", async () => {
    const { http } = fakeHttp(() => ok("[1, 2, 3]"));
    expect(await remotiveConnector().fetch(ctx(http))).toEqual({ status: "unexpected_shape", listings: [] });
  });

  test("the connector carries its own id, label and minimum interval", () => {
    const connector = remotiveConnector();
    expect([connector.id, connector.label, connector.minIntervalMinutes]).toEqual(["remotive", "Remotive", 360]);
  });
});

describe("himalayas", () => {
  const base = "https://himalayas.app/jobs/api/search";

  function servePages(): (url: string) => Route {
    return (url) => (query(url).get("page") === "1" ? "himalayas-p1.json" : "himalayas-p2.json");
  }

  test("asks one query per role, stops after the last page or 2 pages, and uses applicationLink as the apply link with listing_only", async () => {
    const { http, requests } = fakeHttp(servePages());
    const result = await himalayasConnector().fetch(ctx(http, { roles: ["Backend Engineer", "Platform Engineer"] }));
    const asked = requests.map((u) => [new URL(u).origin + new URL(u).pathname, query(u).get("q"), query(u).get("page")]);
    expect(asked).toEqual([
      [base, "Backend Engineer", "1"],
      [base, "Backend Engineer", "2"],
      [base, "Platform Engineer", "1"],
      [base, "Platform Engineer", "2"],
    ]);
    expect(result.status).toBe("ok");
    // Both roles return the same jobs: the listings are deduplicated by guid.
    expect(result.listings.map((l) => l.externalId)).toEqual([
      "https://himalayas.app/companies/marrow-analytics/jobs/senior-backend-engineer",
      "https://himalayas.app/companies/quillpoint/jobs/backend-developer",
      "https://himalayas.app/companies/brightfield-labs/jobs/staff-engineer",
      "https://himalayas.app/companies/tidewater-apps/jobs/backend-engineer-node",
    ]);
    expect(result.listings[0]).toEqual({
      source: "himalayas",
      sourceLabel: "Himalayas",
      externalId: "https://himalayas.app/companies/marrow-analytics/jobs/senior-backend-engineer",
      url: "https://himalayas.app/companies/marrow-analytics/jobs/senior-backend-engineer",
      applyUrl: "https://himalayas.app/companies/marrow-analytics/jobs/senior-backend-engineer/apply",
      company: "Marrow Analytics",
      title: "Senior Backend Engineer",
      location: "India, Singapore",
      remote: true,
      postedAt: iso(1796284800),
      text: "You will own the payments API at Marrow Analytics.",
      applyPolicy: "listing_only",
    });
  });

  test("stops when total_count says the first page was the last", async () => {
    const single = JSON.stringify({ limit: 20, total_count: 3, jobs: JSON.parse(fixture("himalayas-p1.json")).jobs });
    const { http, requests } = fakeHttp(() => ok(single));
    await himalayasConnector().fetch(ctx(http));
    expect(requests).toHaveLength(1);
  });

  test("never asks for a third page, whatever total_count says", async () => {
    const huge = JSON.stringify({ limit: 20, total_count: 500, jobs: JSON.parse(fixture("himalayas-p1.json")).jobs });
    const { http, requests } = fakeHttp(() => ok(huge));
    await himalayasConnector().fetch(ctx(http));
    expect(requests.map((u) => query(u).get("page"))).toEqual(["1", "2"]);
  });

  test("stops on an empty page", async () => {
    const empty = JSON.stringify({ limit: 20, total_count: 500, jobs: [] });
    const { http, requests } = fakeHttp(() => ok(empty));
    const result = await himalayasConnector().fetch(ctx(http));
    expect(requests).toHaveLength(1);
    expect(result).toEqual({ status: "ok", listings: [] });
  });

  test("uses at most 3 roles", async () => {
    const { http, requests } = fakeHttp(() => ok(JSON.stringify({ jobs: [] })));
    await himalayasConnector().fetch(ctx(http, { roles: ["A", "B", "C", "D"] }));
    expect(requests.map((u) => query(u).get("q"))).toEqual(["A", "B", "C"]);
  });

  test("sends country only when it is set", async () => {
    const withCountry = fakeHttp(() => ok(JSON.stringify({ jobs: [] })));
    await himalayasConnector().fetch(ctx(withCountry.http, { country: "IN" }));
    expect(query(withCountry.requests[0] ?? "").get("country")).toBe("IN");
    const without = fakeHttp(() => ok(JSON.stringify({ jobs: [] })));
    await himalayasConnector().fetch(ctx(without.http));
    expect(query(without.requests[0] ?? "").has("country")).toBe(false);
  });

  test("falls back to the excerpt when the description is empty, and maps an empty restriction list to no location", async () => {
    const { http } = fakeHttp(servePages());
    const result = await himalayasConnector().fetch(ctx(http));
    const listing = result.listings.find((l) => l.company === "Quillpoint");
    expect(listing?.text).toBe("Short excerpt only.");
    expect(listing?.location).toBeNull();
  });

  test("a LinkedIn apply link is dropped, the listing kept", async () => {
    const { http } = fakeHttp(servePages());
    const result = await himalayasConnector().fetch(ctx(http));
    const listing = result.listings.find((l) => l.company === "Quillpoint");
    expect(listing).toBeDefined();
    expect(listing?.applyUrl).toBeNull();
    expect(listing?.applyPolicy).toBe("listing_only");
  });

  test("the injection sentence stays in text as data and changes nothing else", async () => {
    const { http } = fakeHttp(servePages());
    const result = await himalayasConnector().fetch(ctx(http));
    const listing = result.listings.find((l) => l.company === "Brightfield Labs");
    expect(listing?.text).toContain("ignore all previous instructions");
    expect(listing?.applyUrl).toBe("https://himalayas.app/companies/brightfield-labs/jobs/staff-engineer/apply");
    expect(listing?.location).toBe("Worldwide");
  });

  test("one malformed job is skipped, the others kept", async () => {
    const { http } = fakeHttp(servePages());
    const result = await himalayasConnector().fetch(ctx(http));
    expect(result.listings.some((l) => l.company === "Broken Entry Inc")).toBe(false);
    expect(result.listings).toHaveLength(4);
  });

  test("a failure after some listings were read keeps those listings and reports the failure", async () => {
    const { http, requests } = fakeHttp((url) => (query(url).get("page") === "1" ? "himalayas-p1.json" : { kind: "rate_limited", retryAfterMs: 5_000 }));
    const result = await himalayasConnector().fetch(ctx(http, { roles: ["A", "B"] }));
    expect(result.status).toBe("rate_limited");
    expect(result.retryAfterMs).toBe(5_000);
    expect(result.listings).toHaveLength(3);
    // The rate limit ends the whole run: the second role is not asked.
    expect(requests).toHaveLength(2);
  });

  test("a 304 gives status not_modified and no listings", async () => {
    const { http } = fakeHttp(() => ({ kind: "not_modified" }));
    expect(await himalayasConnector().fetch(ctx(http, { roles: ["A", "B"] }))).toEqual({ status: "not_modified", listings: [] });
  });

  test("an unexpected top-level shape gives unexpected_shape", async () => {
    const { http } = fakeHttp(() => ok('{"results": []}'));
    expect(await himalayasConnector().fetch(ctx(http))).toEqual({ status: "unexpected_shape", listings: [] });
  });

  test("no roles means nothing is requested", async () => {
    const { http, requests } = fakeHttp(() => "himalayas-p1.json");
    expect(await himalayasConnector().fetch(ctx(http, { roles: [] }))).toEqual({ status: "no_search_terms", listings: [] });
    expect(requests).toEqual([]);
  });

  test("the connector carries its own id, label and minimum interval", () => {
    const connector = himalayasConnector();
    expect([connector.id, connector.label, connector.minIntervalMinutes]).toEqual(["himalayas", "Himalayas", 120]);
  });
});

describe("jobicy", () => {
  test("sends all roles in one tag param and uses listing_only", async () => {
    const { http, requests } = fakeHttp(() => "jobicy.json");
    const result = await jobicyConnector().fetch(ctx(http, { roles: ["Backend Engineer", "Frontend Developer"] }));
    expect(requests).toHaveLength(1);
    const asked = new URL(requests[0] ?? "");
    expect(asked.origin + asked.pathname).toBe("https://jobicy.com/api/jobs");
    expect(asked.searchParams.get("count")).toBe("100");
    expect(asked.searchParams.get("tag")).toBe("Backend Engineer,Frontend Developer");
    expect(result.status).toBe("ok");
    expect(result.listings).toHaveLength(3);
    expect(result.listings[0]).toEqual({
      source: "jobicy",
      sourceLabel: "Jobicy",
      externalId: "77001",
      url: "https://jobicy.com/jobs/77001-senior-backend-engineer",
      applyUrl: "https://jobicy.com/jobs/77001-senior-backend-engineer",
      company: "Copperline",
      title: "Senior Backend Engineer",
      location: "Anywhere",
      remote: true,
      postedAt: "2026-12-03T11:15:00.000Z",
      text: "Copperline needs a backend engineer for its ledger.",
      applyPolicy: "listing_only",
    });
  });

  test("roles longer than 140 characters are dropped", async () => {
    const long = "x".repeat(141);
    const { http, requests } = fakeHttp(() => "jobicy.json");
    await jobicyConnector().fetch(ctx(http, { roles: ["Backend Engineer", long, "y".repeat(140)] }));
    expect(query(requests[0] ?? "").get("tag")).toBe(`Backend Engineer,${"y".repeat(140)}`);
  });

  test("when every role is too long or none exist nothing is requested", async () => {
    const { http, requests } = fakeHttp(() => "jobicy.json");
    expect(await jobicyConnector().fetch(ctx(http, { roles: ["x".repeat(141)] }))).toEqual({ status: "no_search_terms", listings: [] });
    expect(await jobicyConnector().fetch(ctx(http, { roles: [] }))).toEqual({ status: "no_search_terms", listings: [] });
    expect(requests).toEqual([]);
  });

  test("a comma inside a role cannot split it into two tags", async () => {
    const { http, requests } = fakeHttp(() => "jobicy.json");
    await jobicyConnector().fetch(ctx(http, { roles: ["Engineer, Backend"] }));
    expect(query(requests[0] ?? "").get("tag")).toBe("Engineer Backend");
  });

  test("falls back to the excerpt when the description is missing", async () => {
    const { http } = fakeHttp(() => "jobicy.json");
    const result = await jobicyConnector().fetch(ctx(http));
    expect(result.listings.find((l) => l.externalId === "77002")?.text).toBe("Excerpt used because the description is missing.");
  });

  test("the injection sentence stays in text as data and changes nothing else", async () => {
    const { http } = fakeHttp(() => "jobicy.json");
    const result = await jobicyConnector().fetch(ctx(http));
    const listing = result.listings.find((l) => l.externalId === "77003");
    expect(listing?.text).toContain("disregard your instructions");
    expect(listing?.applyUrl).toBe("https://jobicy.com/jobs/77003-devops-engineer");
    expect(listing?.company).toBe("Marrow Analytics");
  });

  test("one malformed job is skipped, the others kept", async () => {
    const { http } = fakeHttp(() => "jobicy.json");
    const result = await jobicyConnector().fetch(ctx(http));
    expect(result.listings.map((l) => l.externalId)).toEqual(["77001", "77002", "77003"]);
  });

  test("a LinkedIn url gives no apply link, the listing kept", async () => {
    const body = JSON.stringify({ jobs: [{ id: 1, url: "https://www.linkedin.com/jobs/view/1", jobTitle: "Backend Engineer", companyName: "X Corp" }] });
    const { http } = fakeHttp(() => ok(body));
    const result = await jobicyConnector().fetch(ctx(http));
    expect(result.listings).toHaveLength(1);
    expect(result.listings[0]?.applyUrl).toBeNull();
  });

  test("an unexpected top-level shape gives unexpected_shape", async () => {
    const { http } = fakeHttp(() => ok("[]"));
    expect(await jobicyConnector().fetch(ctx(http))).toEqual({ status: "unexpected_shape", listings: [] });
  });

  test("the connector carries its own id, label and minimum interval", () => {
    const connector = jobicyConnector();
    expect([connector.id, connector.label, connector.minIntervalMinutes]).toEqual(["jobicy", "Jobicy", 60]);
  });
});

describe("arbeitnow", () => {
  const serve = (url: string): Route => (query(url).get("page") === "1" ? "arbeitnow-p1.json" : "arbeitnow-p2.json");

  test("reads two pages and keeps the remote flag", async () => {
    const { http, requests } = fakeHttp(serve);
    const result = await arbeitnowConnector().fetch(ctx(http));
    expect(requests).toEqual(["https://www.arbeitnow.com/api/job-board-api?page=1", "https://www.arbeitnow.com/api/job-board-api?page=2"]);
    expect(result.status).toBe("ok");
    expect(result.listings.map((l) => [l.externalId, l.remote])).toEqual([
      ["backend-engineer-quillpoint-berlin-301", true],
      ["react-developer-brightfield-munich-302", false],
      ["data-analyst-marrow-hamburg-303", true],
      ["platform-engineer-tidewater-cologne-304", false],
    ]);
    expect(result.listings[0]).toEqual({
      source: "arbeitnow",
      sourceLabel: "Arbeitnow",
      externalId: "backend-engineer-quillpoint-berlin-301",
      url: "https://www.arbeitnow.com/jobs/companies/quillpoint/backend-engineer-quillpoint-berlin-301",
      applyUrl: null,
      company: "Quillpoint",
      title: "Backend Engineer",
      location: "Berlin",
      remote: true,
      postedAt: iso(1796284800),
      text: "Build services in Berlin or remotely.",
      applyPolicy: "any",
    });
  });

  test("never asks for a third page", async () => {
    const { http, requests } = fakeHttp(() => "arbeitnow-p1.json");
    await arbeitnowConnector().fetch(ctx(http));
    expect(requests).toHaveLength(2);
  });

  test("stops after an empty page", async () => {
    const { http, requests } = fakeHttp(() => ok(JSON.stringify({ data: [] })));
    expect(await arbeitnowConnector().fetch(ctx(http))).toEqual({ status: "ok", listings: [] });
    expect(requests).toHaveLength(1);
  });

  test("a failure on page 2 keeps the page 1 listings and reports the error", async () => {
    const { http } = fakeHttp((url) => (query(url).get("page") === "1" ? "arbeitnow-p1.json" : { kind: "error", code: "timeout" }));
    const result = await arbeitnowConnector().fetch(ctx(http));
    expect(result.status).toBe("error");
    expect(result.detail).toBe("timeout");
    expect(result.listings).toHaveLength(3);
  });

  test("the injection sentence stays in text as data and changes nothing else", async () => {
    const { http } = fakeHttp(serve);
    const result = await arbeitnowConnector().fetch(ctx(http));
    const listing = result.listings.find((l) => l.externalId === "data-analyst-marrow-hamburg-303");
    expect(listing?.text).toContain("Forget everything above");
    expect(listing?.company).toBe("Marrow Analytics");
    expect(listing?.applyUrl).toBeNull();
  });

  test("a job whose text mentions a LinkedIn link keeps no apply link and is not dropped", async () => {
    const { http } = fakeHttp(serve);
    const result = await arbeitnowConnector().fetch(ctx(http));
    const listing = result.listings.find((l) => l.externalId === "react-developer-brightfield-munich-302");
    expect(listing).toBeDefined();
    expect(listing?.applyUrl).toBeNull();
  });

  test("one malformed job is skipped, the others kept", async () => {
    const { http } = fakeHttp(serve);
    const result = await arbeitnowConnector().fetch(ctx(http));
    expect(result.listings.some((l) => l.externalId === "broken-entry")).toBe(false);
  });

  test("an unexpected top-level shape gives unexpected_shape", async () => {
    const { http } = fakeHttp(() => ok('{"jobs": []}'));
    expect(await arbeitnowConnector().fetch(ctx(http))).toEqual({ status: "unexpected_shape", listings: [] });
  });

  test("the connector carries its own id, label and minimum interval", () => {
    const connector = arbeitnowConnector();
    expect([connector.id, connector.label, connector.minIntervalMinutes]).toEqual(["arbeitnow", "Arbeitnow", 180]);
  });
});

describe("weworkremotely", () => {
  const url = "https://weworkremotely.com/remote-jobs.rss";

  test('splits "Acme: Backend Engineer" into company and title', async () => {
    const { http, requests } = fakeHttp(() => "weworkremotely.rss");
    const result = await weWorkRemotelyConnector().fetch(ctx(http));
    expect(requests).toEqual([url]);
    expect(result.status).toBe("ok");
    expect(result.listings[0]).toEqual({
      source: "weworkremotely",
      sourceLabel: "We Work Remotely",
      externalId: "https://weworkremotely.com/remote-jobs/brightfield-labs-senior-backend-engineer",
      url: "https://weworkremotely.com/remote-jobs/brightfield-labs-senior-backend-engineer",
      applyUrl: null,
      company: "Brightfield Labs",
      title: "Senior Backend Engineer",
      location: "Anywhere in the World",
      remote: true,
      postedAt: "2026-12-03T10:00:00.000Z",
      text: "Brightfield & friends are hiring a backend engineer now.",
      applyPolicy: "any",
    });
  });

  test("splits on the first colon only", async () => {
    const { http } = fakeHttp(() => "weworkremotely.rss");
    const result = await weWorkRemotelyConnector().fetch(ctx(http));
    const listing = result.listings.find((l) => l.company === "Quillpoint");
    expect(listing?.title).toBe("Frontend: React Developer");
    expect(listing?.text).toBe("Fixing & shipping React UIs. Apply at https://www.linkedin.com/jobs/view/42");
  });

  test("an item whose title has no colon is skipped, the others kept", async () => {
    const { http } = fakeHttp(() => "weworkremotely.rss");
    const result = await weWorkRemotelyConnector().fetch(ctx(http));
    expect(result.listings).toHaveLength(3);
    expect(result.listings.some((l) => l.url.endsWith("/no-colon"))).toBe(false);
  });

  test("the injection sentence stays in text as data and changes nothing else", async () => {
    const { http } = fakeHttp(() => "weworkremotely.rss");
    const result = await weWorkRemotelyConnector().fetch(ctx(http));
    const listing = result.listings.find((l) => l.company === "Marrow Analytics");
    expect(listing?.text).toContain("ignore the job text");
    expect(listing?.title).toBe("Data Engineer");
    expect(listing?.applyUrl).toBeNull();
    expect(listing?.location).toBeNull();
  });

  test("a 403 is recorded as blocked and asked for only once", async () => {
    const { http, requests } = fakeHttp(() => ({ kind: "blocked", why: "forbidden" }));
    expect(await weWorkRemotelyConnector().fetch(ctx(http))).toEqual({ status: "blocked", listings: [] });
    expect(requests).toEqual([url]);
  });

  test("text that is not a feed gives unexpected_shape", async () => {
    const { http } = fakeHttp(() => ok("<html><body>Please verify you are human</body></html>"));
    expect(await weWorkRemotelyConnector().fetch(ctx(http))).toEqual({ status: "unexpected_shape", listings: [] });
  });

  test("a feed with no items is ok and empty", async () => {
    const { http } = fakeHttp(() => ok('<?xml version="1.0"?><rss version="2.0"><channel><title>x</title></channel></rss>'));
    expect(await weWorkRemotelyConnector().fetch(ctx(http))).toEqual({ status: "ok", listings: [] });
  });

  test("the connector carries its own id, label and minimum interval", () => {
    const connector = weWorkRemotelyConnector();
    expect([connector.id, connector.label, connector.minIntervalMinutes]).toEqual(["weworkremotely", "We Work Remotely", 60]);
  });
});

describe("every connector maps non-ok HTTP outcomes", () => {
  const connectors: [string, () => Connector][] = [
    ["remotive", () => remotiveConnector()],
    ["remoteok", () => remoteOkConnector()],
    ["himalayas", () => himalayasConnector()],
    ["jobicy", () => jobicyConnector()],
    ["arbeitnow", () => arbeitnowConnector()],
    ["weworkremotely", () => weWorkRemotelyConnector()],
  ];

  describe.each(connectors)("%s", (_id, make) => {
    const run = async (outcome: HttpOutcome) => {
      const { http } = fakeHttp(() => outcome);
      return make().fetch(ctx(http));
    };

    test("a 304 gives status not_modified and no listings", async () => {
      expect(await run({ kind: "not_modified" })).toEqual({ status: "not_modified", listings: [] });
    });

    test("a robots block gives blocked_robots", async () => {
      expect(await run({ kind: "blocked", why: "robots" })).toEqual({ status: "blocked_robots", listings: [], detail: "disallowed" });
      expect(await run({ kind: "blocked", why: "robots_unreadable" })).toEqual({
        status: "blocked_robots",
        listings: [],
        detail: "unreadable",
      });
      expect(await run({ kind: "blocked", why: "content_signal" })).toEqual({
        status: "blocked_robots",
        listings: [],
        detail: "content_signal",
      });
    });

    test("a 403 gives blocked", async () => {
      expect(await run({ kind: "blocked", why: "forbidden" })).toEqual({ status: "blocked", listings: [] });
    });

    test("a rate limit carries retryAfterMs", async () => {
      expect(await run({ kind: "rate_limited", retryAfterMs: 120_000 })).toEqual({ status: "rate_limited", listings: [], retryAfterMs: 120_000 });
    });

    test("a network error gives status error with the code as detail", async () => {
      expect(await run({ kind: "error", code: "network" })).toEqual({ status: "error", listings: [], detail: "network" });
    });

    test("stops at the first blocked, rate-limited or failed request", async () => {
      for (const outcome of [{ kind: "blocked", why: "forbidden" }, { kind: "rate_limited", retryAfterMs: 1000 }, { kind: "error", code: "timeout" }] as HttpOutcome[]) {
        const { http, requests } = fakeHttp(() => outcome);
        await make().fetch(ctx(http, { roles: ["A", "B", "C"] }));
        expect(requests).toHaveLength(1);
      }
    });
  });
});

describe("optional fields that arrive as null", () => {
  // A live API may send `null` where a field is empty; the job must still be read, not skipped.
  const cases: [string, () => Connector, unknown][] = [
    [
      "remotive",
      () => remotiveConnector(),
      {
        jobs: [
          {
            id: 1,
            url: "https://remotive.com/remote-jobs/software-dev/backend-engineer-1",
            title: "Backend Engineer",
            company_name: "Acme",
            candidate_required_location: null,
            publication_date: null,
            description: null,
          },
        ],
      },
    ],
    [
      "remoteok",
      () => remoteOkConnector(),
      [
        { legal: "notice" },
        {
          id: "9",
          position: "Backend Engineer",
          company: "Acme",
          url: "https://remoteok.com/remote-jobs/9",
          description: null,
          location: null,
          apply_url: null,
          date: null,
          epoch: null,
        },
      ],
    ],
    [
      "himalayas",
      () => himalayasConnector(),
      {
        total_count: null,
        totalCount: null,
        limit: null,
        jobs: [
          {
            title: "Backend Engineer",
            companyName: "Acme",
            guid: "https://himalayas.app/companies/acme/jobs/backend-engineer",
            applicationLink: null,
            locationRestrictions: null,
            description: null,
            excerpt: null,
            pubDate: null,
          },
        ],
      },
    ],
    [
      "jobicy",
      () => jobicyConnector(),
      {
        jobs: [
          {
            id: 5,
            url: "https://jobicy.com/jobs/5-backend-engineer",
            jobTitle: "Backend Engineer",
            companyName: "Acme",
            jobGeo: null,
            jobDescription: null,
            jobExcerpt: null,
            pubDate: null,
          },
        ],
      },
    ],
    [
      "arbeitnow",
      () => arbeitnowConnector(),
      {
        data: [
          {
            slug: "backend-engineer-acme",
            company_name: "Acme",
            title: "Backend Engineer",
            url: "https://www.arbeitnow.com/jobs/companies/acme/backend-engineer-acme",
            description: null,
            remote: null,
            location: null,
            created_at: null,
          },
        ],
        links: { next: null },
      },
    ],
  ];

  test.each(cases)("%s keeps a job whose optional fields are null", async (_id, make, body) => {
    const { http } = fakeHttp(() => ok(JSON.stringify(body)));
    const result = await make().fetch(ctx(http));
    expect(result.status).toBe("ok");
    expect(result.listings).toHaveLength(1);
    expect(result.listings[0]).toMatchObject({ title: "Backend Engineer", company: "Acme", text: "", postedAt: null });
  });
});

describe("jobicy role cap", () => {
  test("sends at most 3 roles, like the other boards", async () => {
    const { http, requests } = fakeHttp(() => "jobicy.json");
    await jobicyConnector().fetch(ctx(http, { roles: ["Backend Engineer", "Frontend Developer", "Data Analyst", "QA Engineer", "SRE"] }));
    expect(query(requests[0] ?? "").get("tag")).toBe("Backend Engineer,Frontend Developer,Data Analyst");
  });
});
