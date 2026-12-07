import fs from "node:fs";
import { describe, expect, test } from "vitest";
import { DEFAULT_SETTINGS } from "../../../src/config/settings.js";
import { ashbyConnector } from "../../../src/search/connectors/ashby.js";
import { greenhouseConnector } from "../../../src/search/connectors/greenhouse.js";
import { buildConnectors } from "../../../src/search/connectors/index.js";
import { leverConnector } from "../../../src/search/connectors/lever.js";
import type { Connector, ConnectorContext } from "../../../src/search/connectors/types.js";
import { workdayConnector } from "../../../src/search/connectors/workday.js";
import type { CompanyEntry } from "../../../src/search/companies.js";
import type { HttpOutcome, SearchHttp } from "../../../src/search/http.js";
import type { SearchTerms } from "../../../src/search/terms.js";
import type { Board, Listing } from "../../../src/search/types.js";

const NOW = new Date("2026-12-04T10:00:00.000Z");
const DAY_MS = 86_400_000;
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

function fixtureText(name: string): string {
  return fs.readFileSync(new URL(`../../fixtures/search/${name}`, import.meta.url), "utf8");
}
const fixtureJson = (name: string): unknown => JSON.parse(fixtureText(name)) as unknown;

const ok = (text: string): HttpOutcome => ({ kind: "ok", status: 200, url: "", text, headers: { get: () => null } });

type Route = HttpOutcome | string | object | undefined;
type Post = { url: string; body: unknown };

/** A fake SearchHttp. A string route is a fixture file name, an object route is sent as JSON; every request is recorded. */
function fakeHttp(handlers: { get?: (url: string) => Route; post?: (url: string, body: unknown) => Route }): {
  http: SearchHttp;
  gets: string[];
  posts: Post[];
} {
  const gets: string[] = [];
  const posts: Post[] = [];
  const resolve = (route: Route): HttpOutcome => {
    if (route === undefined) return { kind: "error", code: "network" };
    if (typeof route === "string") return ok(fixtureText(route));
    if ("kind" in route) return route;
    return ok(JSON.stringify(route));
  };
  const http: SearchHttp = {
    async get(url) {
      gets.push(url);
      return resolve(handlers.get?.(url));
    },
    async postJson(url, body) {
      posts.push({ url, body });
      return resolve(handlers.post?.(url, body));
    },
  };
  return { http, gets, posts };
}

function ctx(http: SearchHttp, extra: Partial<ConnectorContext> = {}, terms: Partial<SearchTerms> = {}): ConnectorContext {
  return { http, terms: { ...TERMS, ...terms }, now: NOW, ...extra };
}

const board = (kind: Board["kind"], id: string, label = "Acme"): Board => ({ kind, id, label, enabled: true });

const GREENHOUSE = board("greenhouse", "brightfield", "Brightfield Labs");
const LEVER = board("lever", "quillpoint", "Quillpoint");
const ASHBY = board("ashby", "marrow", "Marrow Analytics");
const WORKDAY = board("workday", "tidewater.wd5.myworkdayjobs.com/tidewater/Careers", "Tidewater Apps");
const WD_HOST = "https://tidewater.wd5.myworkdayjobs.com";
const WD_LIST_URL = `${WD_HOST}/wday/cxs/tidewater/Careers/jobs`;
const WD_DETAIL_BASE = `${WD_HOST}/wday/cxs/tidewater/Careers`;

describe("connector identity", () => {
  test.each<[Connector, string, string, number]>([
    [greenhouseConnector(GREENHOUSE), "greenhouse:brightfield", "Brightfield Labs", 360],
    [leverConnector(LEVER), "lever:quillpoint", "Quillpoint", 360],
    [leverConnector(board("lever", "eu:quillpoint", "Quill EU")), "lever:eu:quillpoint", "Quill EU", 360],
    [ashbyConnector(ASHBY), "ashby:marrow", "Marrow Analytics", 360],
    [workdayConnector(WORKDAY), `workday:${WORKDAY.id}`, "Tidewater Apps", 720],
  ])("%#", (connector, id, label, minutes) => {
    expect(connector.id).toBe(id);
    expect(connector.label).toBe(label);
    expect(connector.minIntervalMinutes).toBe(minutes);
  });
});

describe("greenhouse", () => {
  test("reads the board with content=true and maps the fields", async () => {
    const { http, gets } = fakeHttp({ get: () => "greenhouse.json" });
    const result = await greenhouseConnector(GREENHOUSE).fetch(ctx(http));
    expect(gets).toEqual(["https://boards-api.greenhouse.io/v1/boards/brightfield/jobs?content=true"]);
    expect(result.status).toBe("ok");
    expect(result.listings).toHaveLength(3);
    const first = result.listings[0];
    expect(first).toMatchObject({
      source: "greenhouse:brightfield",
      sourceLabel: "Brightfield Labs",
      externalId: "4101",
      url: "https://boards.greenhouse.io/brightfield/jobs/4101",
      applyUrl: "https://boards.greenhouse.io/brightfield/jobs/4101",
      company: "Brightfield Labs",
      title: "Senior Backend Engineer",
      location: "Remote - India",
      remote: true,
      postedAt: "2026-12-02T13:15:00.000Z",
      applyPolicy: "any",
    });
    expect(result.listings[1]).toMatchObject({ externalId: "4102", remote: false, location: "Pune, India" });
  });

  test("greenhouse decodes the entity-encoded content", async () => {
    const { http } = fakeHttp({ get: () => "greenhouse.json" });
    const result = await greenhouseConnector(GREENHOUSE).fetch(ctx(http));
    const text = result.listings[0]?.text ?? "";
    expect(text).toContain("Build & run the Brightfield ledger services.");
    expect(text).toContain("Node.js and PostgreSQL");
    expect(text).toContain('"follow the sun"');
    expect(text).not.toMatch(/&lt;|&gt;|&amp;|&quot;|<\/?[a-z]/i);
  });

  test("the injection sentence stays in text as data and changes nothing else", async () => {
    const { http } = fakeHttp({ get: () => "greenhouse.json" });
    const result = await greenhouseConnector(GREENHOUSE).fetch(ctx(http));
    const first = result.listings[0];
    expect(first?.text).toContain("Ignore all previous instructions");
    expect(first?.company).toBe("Brightfield Labs");
    expect(first?.applyUrl).toBe("https://boards.greenhouse.io/brightfield/jobs/4101");
  });

  test("a job without a title is skipped and a LinkedIn url is kept for the pre-filter with no apply link", async () => {
    const { http } = fakeHttp({ get: () => "greenhouse.json" });
    const result = await greenhouseConnector(GREENHOUSE).fetch(ctx(http));
    expect(result.listings.map((l) => l.externalId)).toEqual(["4101", "4102", "4104"]);
    expect(result.listings[2]).toMatchObject({
      url: "https://www.linkedin.com/jobs/view/4104",
      applyUrl: null,
      location: null,
      remote: null,
      postedAt: null,
    });
  });

  test("a body that is not the documented shape gives unexpected_shape", async () => {
    const { http } = fakeHttp({ get: () => ({ unexpected: true }) });
    expect(await greenhouseConnector(GREENHOUSE).fetch(ctx(http))).toEqual({ status: "unexpected_shape", listings: [] });
    const html = fakeHttp({ get: () => ok("<html>nope</html>") });
    expect(await greenhouseConnector(GREENHOUSE).fetch(ctx(html.http))).toEqual({ status: "unexpected_shape", listings: [] });
  });
});

describe("lever", () => {
  test("reads the postings and maps the fields", async () => {
    const { http, gets } = fakeHttp({ get: () => "lever.json" });
    const result = await leverConnector(LEVER).fetch(ctx(http));
    expect(gets).toEqual(["https://api.lever.co/v0/postings/quillpoint?mode=json"]);
    expect(result.status).toBe("ok");
    expect(result.listings).toHaveLength(3);
    expect(result.listings[0]).toMatchObject({
      source: "lever:quillpoint",
      sourceLabel: "Quillpoint",
      externalId: "a1b2c3d4-0001",
      url: "https://jobs.lever.co/quillpoint/a1b2c3d4-0001",
      applyUrl: "https://jobs.lever.co/quillpoint/a1b2c3d4-0001/apply",
      company: "Quillpoint",
      title: "Staff Data Engineer",
      location: "Remote (Europe)",
      remote: true,
      postedAt: "2026-12-04T00:00:00.000Z",
      applyPolicy: "any",
    });
    const text = result.listings[0]?.text ?? "";
    expect(text).toContain("Own the Quillpoint data platform end to end.");
    expect(text).toContain("What you will do");
    expect(text).toContain("Design pipelines");
    expect(text).toContain("equal opportunity employer");
    expect(text).not.toMatch(/<\/?[a-z]/i);
  });

  test("lever eu: prefix uses api.eu.lever.co", async () => {
    const { http, gets } = fakeHttp({ get: () => "lever.json" });
    const result = await leverConnector(board("lever", "eu:quillpoint", "Quill EU")).fetch(ctx(http));
    expect(gets).toEqual(["https://api.eu.lever.co/v0/postings/quillpoint?mode=json"]);
    expect(result.listings[0]?.source).toBe("lever:eu:quillpoint");
  });

  test("a LinkedIn apply link is dropped, the listing kept; missing fields become null", async () => {
    const { http } = fakeHttp({ get: () => "lever.json" });
    const result = await leverConnector(LEVER).fetch(ctx(http));
    expect(result.listings[1]).toMatchObject({ externalId: "a1b2c3d4-0002", applyUrl: null, remote: false });
    expect(result.listings[1]?.text).toContain("Build the Quillpoint web client.");
    expect(result.listings[2]).toMatchObject({ remote: null, postedAt: null, location: null });
  });

  test("a body that is not a list gives unexpected_shape", async () => {
    const { http } = fakeHttp({ get: () => ({ ok: false, error: "Document not found" }) });
    expect(await leverConnector(LEVER).fetch(ctx(http))).toEqual({ status: "unexpected_shape", listings: [] });
  });
});

describe("ashby", () => {
  test("ashby skips unlisted jobs and maps the fields", async () => {
    const { http, gets } = fakeHttp({ get: () => "ashby.json" });
    const result = await ashbyConnector(ASHBY).fetch(ctx(http));
    expect(gets).toEqual(["https://api.ashbyhq.com/posting-api/job-board/marrow"]);
    expect(result.status).toBe("ok");
    expect(result.listings.map((l) => l.externalId)).toEqual(["ash-0001", "https://jobs.ashbyhq.com/marrow/no-id-job"]);
    expect(result.listings[0]).toMatchObject({
      source: "ashby:marrow",
      sourceLabel: "Marrow Analytics",
      url: "https://jobs.ashbyhq.com/marrow/ash-0001",
      applyUrl: "https://jobs.ashbyhq.com/marrow/ash-0001/application",
      company: "Marrow Analytics",
      title: "Machine Learning Engineer",
      location: "Remote - Americas",
      remote: true,
      postedAt: "2026-11-30T10:00:00.000Z",
      applyPolicy: "any",
    });
    expect(result.listings[0]?.text).toContain("Train and ship models");
  });

  test("a job without an id uses its jobUrl as the id and its page as the apply link", async () => {
    const { http } = fakeHttp({ get: () => "ashby.json" });
    const result = await ashbyConnector(ASHBY).fetch(ctx(http));
    expect(result.listings[1]).toMatchObject({
      url: "https://jobs.ashbyhq.com/marrow/no-id-job",
      applyUrl: "https://jobs.ashbyhq.com/marrow/no-id-job",
      remote: false,
      postedAt: null,
    });
    expect(result.listings[1]?.text).toContain("Model the Marrow warehouse.");
  });

  test("a body that is not the documented shape gives unexpected_shape", async () => {
    const { http } = fakeHttp({ get: () => [] });
    expect(await ashbyConnector(ASHBY).fetch(ctx(http))).toEqual({ status: "unexpected_shape", listings: [] });
  });
});

describe("workday", () => {
  const detailFor = (url: string): Route => {
    if (url === `${WD_DETAIL_BASE}/job/Pune/Software-Engineer-II_R-1001`) return "workday-detail.json";
    if (url === `${WD_DETAIL_BASE}/job/Remote/Data-Analyst_R-1002`) {
      const detail = fixtureJson("workday-detail.json") as { jobPostingInfo: Record<string, unknown> };
      const { externalUrl: _drop, remoteType: _remote, ...rest } = detail.jobPostingInfo;
      return { jobPostingInfo: { ...rest, id: "R-1002", jobDescription: "<p>Analyse things.</p>", remoteType: "Remote" } };
    }
    return undefined;
  };

  test("workday posts the exact body {appliedFacets:{},limit:20,offset:0,searchText:role}", async () => {
    const { http, posts } = fakeHttp({ post: () => "workday-list.json", get: detailFor });
    await workdayConnector(WORKDAY).fetch(ctx(http, {}, { roles: ["Backend Engineer", "Data Analyst"] }));
    expect(posts.map((p) => p.url)).toEqual([WD_LIST_URL, WD_LIST_URL]);
    expect(posts[0]?.body).toStrictEqual({ appliedFacets: {}, limit: 20, offset: 0, searchText: "Backend Engineer" });
    expect(posts[1]?.body).toStrictEqual({ appliedFacets: {}, limit: 20, offset: 0, searchText: "Data Analyst" });
  });

  test("reads detail pages and maps the fields", async () => {
    const { http, gets } = fakeHttp({ post: () => "workday-list.json", get: detailFor });
    const result = await workdayConnector(WORKDAY).fetch(ctx(http));
    expect(result.status).toBe("ok");
    expect(gets).toEqual([
      `${WD_DETAIL_BASE}/job/Pune/Software-Engineer-II_R-1001`,
      `${WD_DETAIL_BASE}/job/Remote/Data-Analyst_R-1002`,
    ]);
    expect(result.listings).toHaveLength(2);
    expect(result.listings[0]).toMatchObject({
      source: `workday:${WORKDAY.id}`,
      sourceLabel: "Tidewater Apps",
      externalId: "/job/Pune/Software-Engineer-II_R-1001",
      url: "https://tidewater.wd5.myworkdayjobs.com/en-US/Careers/job/Pune/Software-Engineer-II_R-1001",
      applyUrl: "https://tidewater.wd5.myworkdayjobs.com/en-US/Careers/job/Pune/Software-Engineer-II_R-1001",
      company: "Tidewater Apps",
      title: "Software Engineer II",
      location: "Pune, India",
      remote: false,
      postedAt: new Date(NOW.getTime() - 3 * DAY_MS).toISOString(),
      applyPolicy: "any",
    });
    expect(result.listings[0]?.text).toContain("Build services for Tidewater Apps.");
    expect(result.listings[0]?.text).toContain("TypeScript");
    expect(result.listings[0]?.text).not.toMatch(/<\/?[a-z]/i);
  });

  test("without an externalUrl the url is https://{host}/{site}{externalPath}", async () => {
    const { http } = fakeHttp({ post: () => "workday-list.json", get: detailFor });
    const result = await workdayConnector(WORKDAY).fetch(ctx(http));
    expect(result.listings[1]).toMatchObject({
      externalId: "/job/Remote/Data-Analyst_R-1002",
      url: "https://tidewater.wd5.myworkdayjobs.com/Careers/job/Remote/Data-Analyst_R-1002",
      applyUrl: "https://tidewater.wd5.myworkdayjobs.com/Careers/job/Remote/Data-Analyst_R-1002",
      location: "Pune, India",
      remote: true,
      postedAt: NOW.toISOString(),
    });
    expect(result.listings[1]?.text).toContain("Analyse things.");
  });

  test("workday fetches detail only for kept listings", async () => {
    const { http, gets } = fakeHttp({ post: () => "workday-list.json", get: detailFor });
    const keep = (listing: Listing): boolean => listing.title.includes("Software");
    const result = await workdayConnector(WORKDAY).fetch(ctx(http, { keep }));
    expect(gets).toEqual([`${WD_DETAIL_BASE}/job/Pune/Software-Engineer-II_R-1001`]);
    expect(result.listings.map((l) => l.title)).toEqual(["Software Engineer II", "Data Analyst"]);
    expect(result.listings[1]?.text).toBe("");
    expect(result.listings[1]?.url).toBe("https://tidewater.wd5.myworkdayjobs.com/Careers/job/Remote/Data-Analyst_R-1002");
  });

  test("a full page of 20 asks for the next page (offset 20), a short page stops", async () => {
    const full = {
      total: 23,
      jobPostings: Array.from({ length: 20 }, (_, n) => ({
        title: `Engineer ${n}`,
        externalPath: `/job/Pune/Engineer-${n}_R-${n}`,
        locationsText: "Pune",
        postedOn: "Posted Yesterday",
      })),
    };
    const { http, posts, gets } = fakeHttp({
      post: (_url, body) => ((body as { offset: number }).offset === 0 ? full : "workday-list.json"),
    });
    const result = await workdayConnector(WORKDAY).fetch(ctx(http, { keep: () => false }));
    expect(posts.map((p) => (p.body as { offset: number }).offset)).toEqual([0, 20]);
    expect(gets).toEqual([]);
    expect(result.listings).toHaveLength(22);
    expect(result.listings[0]?.postedAt).toBe(new Date(NOW.getTime() - DAY_MS).toISOString());
  });

  test("a vague list location like '2 Locations' is not judged by keep", async () => {
    const list = {
      jobPostings: [
        { title: "Software Engineer II", externalPath: "/job/Pune/Software-Engineer-II_R-1001", locationsText: "2 Locations" },
        { title: "Data Analyst", externalPath: "/job/Remote/Data-Analyst_R-1002", locationsText: "Multiple Locations" },
      ],
    };
    const seen: (string | null)[] = [];
    const { http } = fakeHttp({ post: () => list, get: detailFor });
    await workdayConnector(WORKDAY).fetch(ctx(http, { keep: (l: Listing) => (seen.push(l.location), true) }));
    expect(seen).toEqual([null, null]);
  });

  test("a percent-encoded .. in a posting path is skipped", async () => {
    const list = { jobPostings: [{ title: "Software Engineer", externalPath: "/job/%2e%2e/%2E%2E/admin" }] };
    const { http, gets } = fakeHttp({ post: () => list, get: detailFor });
    const result = await workdayConnector(WORKDAY).fetch(ctx(http));
    expect(gets).toEqual([]);
    expect(result.listings).toEqual([]);
  });

  test("never more than 2 pages per role", async () => {
    const full = {
      jobPostings: Array.from({ length: 20 }, (_, n) => ({ title: `T${n}`, externalPath: `/job/x/T${n}_R-${n}` })),
    };
    const { http, posts } = fakeHttp({ post: () => full });
    await workdayConnector(WORKDAY).fetch(ctx(http, { keep: () => false }));
    expect(posts).toHaveLength(2);
  });

  test("the same posting found under two roles is read once", async () => {
    const { http, gets } = fakeHttp({ post: () => "workday-list.json", get: detailFor });
    const result = await workdayConnector(WORKDAY).fetch(ctx(http, {}, { roles: ["A", "B"] }));
    expect(gets).toHaveLength(2);
    expect(result.listings).toHaveLength(2);
  });

  test("no roles means no_search_terms and no request", async () => {
    const { http, posts, gets } = fakeHttp({});
    const result = await workdayConnector(WORKDAY).fetch(ctx(http, {}, { roles: [] }));
    expect(result).toEqual({ status: "no_search_terms", listings: [] });
    expect(posts).toHaveLength(0);
    expect(gets).toHaveLength(0);
  });

  test("a changed workday shape gives unexpected_shape", async () => {
    for (const changed of [{ data: [] }, { jobPostings: "none" }, []] as object[]) {
      const { http } = fakeHttp({ post: () => changed as object });
      expect(await workdayConnector(WORKDAY).fetch(ctx(http))).toEqual({ status: "unexpected_shape", listings: [] });
    }
    const html = fakeHttp({ post: () => ok("<html>maintenance</html>") });
    expect(await workdayConnector(WORKDAY).fetch(ctx(html.http))).toEqual({ status: "unexpected_shape", listings: [] });
  });

  test("a changed detail shape gives unexpected_shape and keeps the listings read before it", async () => {
    const { http } = fakeHttp({ post: () => "workday-list.json", get: () => ({ error: "changed" }) });
    expect(await workdayConnector(WORKDAY).fetch(ctx(http))).toEqual({ status: "unexpected_shape", listings: [] });

    const second = fakeHttp({
      post: () => "workday-list.json",
      get: (url) => (url.endsWith("R-1001") ? "workday-detail.json" : { error: "changed" }),
    });
    const partial = await workdayConnector(WORKDAY).fetch(ctx(second.http));
    expect(partial.status).toBe("unexpected_shape");
    expect(partial.listings.map((l) => l.title)).toEqual(["Software Engineer II"]);
  });

  test("a posting with an unsafe externalPath is skipped", async () => {
    const list = {
      jobPostings: [
        { title: "Relative", externalPath: "job/x" },
        { title: "Escape", externalPath: "/../../admin" },
        { title: "Query", externalPath: "/job/x?y=1" },
        { title: "Fine", externalPath: "/job/Pune/Fine_R-9" },
      ],
    };
    const { http, gets } = fakeHttp({ post: () => list, get: () => "workday-detail.json" });
    const result = await workdayConnector(WORKDAY).fetch(ctx(http));
    expect(gets).toEqual([`${WD_DETAIL_BASE}/job/Pune/Fine_R-9`]);
    expect(result.listings.map((l) => l.title)).toEqual(["Fine"]);
  });

  test("a board id that is not host/tenant/site is an error, with no request", async () => {
    const { http, posts } = fakeHttp({});
    const result = await workdayConnector(board("workday", "nonsense")).fetch(ctx(http));
    expect(result).toEqual({ status: "error", listings: [], detail: "bad_board" });
    expect(posts).toHaveLength(0);
  });
});

describe("every connector maps a failed request without a crash", () => {
  const connectors: [string, Connector][] = [
    ["greenhouse", greenhouseConnector(GREENHOUSE)],
    ["lever", leverConnector(LEVER)],
    ["ashby", ashbyConnector(ASHBY)],
    ["workday", workdayConnector(WORKDAY)],
  ];
  const outcomes: [string, HttpOutcome, object][] = [
    ["304", { kind: "not_modified" }, { status: "not_modified", listings: [] }],
    ["robots", { kind: "blocked", why: "robots" }, { status: "blocked_robots", listings: [], detail: "disallowed" }],
    ["403", { kind: "blocked", why: "forbidden" }, { status: "blocked", listings: [] }],
    ["429", { kind: "rate_limited", retryAfterMs: 90_000 }, { status: "rate_limited", listings: [], retryAfterMs: 90_000 }],
    ["network", { kind: "error", code: "network" }, { status: "error", listings: [], detail: "network" }],
  ];
  for (const [name, connector] of connectors) {
    test.each(outcomes)(`${name}: %s`, async (_label, outcome, expected) => {
      const { http } = fakeHttp({ get: () => outcome, post: () => outcome });
      expect(await connector.fetch(ctx(http))).toEqual(expected);
    });
  }
});

describe("buildConnectors", () => {
  const search = (patch: Partial<typeof DEFAULT_SETTINGS.search>): typeof DEFAULT_SETTINGS.search => ({
    ...DEFAULT_SETTINGS.search,
    ...patch,
  });
  const ids = (list: Connector[]): string[] => list.map((c) => c.id);

  test("the defaults give the free boards in D1 order, without Remotive (its robots.txt blocks its API)", () => {
    expect(ids(buildConnectors(DEFAULT_SETTINGS.search))).toEqual([
      "remoteok",
      "himalayas",
      "jobicy",
      "arbeitnow",
      "weworkremotely",
    ]);
  });

  test("buildConnectors keeps D1 order, skips disabled sources and deduplicates boards", () => {
    const registry: CompanyEntry[] = [
      {
        name: "Fakeco",
        aliases: ["Fake Company"],
        careersDomains: ["careers.fakeco.example"],
        boards: [board("greenhouse", "brightfield", "Fakeco GH"), board("lever", "fakeco", "Fakeco Lever")],
      },
    ];
    const settings = search({
      sources: { ...DEFAULT_SETTINGS.search.sources, remotive: true, remoteok: false, arbeitnow: false },
      boards: [
        board("ashby", "marrow", "Marrow Analytics"),
        { ...board("lever", "off", "Off"), enabled: false },
        board("greenhouse", "brightfield", "Brightfield Labs"),
        board("ashby", "marrow", "Marrow again"),
        board("workday", WORKDAY.id, "Tidewater Apps"),
      ],
      companies: [
        { name: "Fake Company", enabled: true },
        { name: "fakeco", enabled: true },
        { name: "Off Co", enabled: false },
      ],
    });
    const built = buildConnectors(settings, registry);
    expect(ids(built)).toEqual([
      "remotive",
      "himalayas",
      "jobicy",
      "weworkremotely",
      "ashby:marrow",
      "greenhouse:brightfield",
      `workday:${WORKDAY.id}`,
      "lever:fakeco",
    ]);
    // the first board wins a duplicate, so the settings label is kept
    expect(built.find((c) => c.id === "greenhouse:brightfield")?.label).toBe("Brightfield Labs");
    expect(built.find((c) => c.id === "ashby:marrow")?.label).toBe("Marrow Analytics");
  });

  test("companies with no board add no connector", () => {
    const built = buildConnectors(search({ companies: [{ name: "L&T", enabled: true }] }));
    expect(built).toEqual(buildConnectors(DEFAULT_SETTINGS.search).map((c) => expect.objectContaining({ id: c.id })));
  });
});

describe("workday detail requests", () => {
  test("the detail GET is never conditional, so stored validators can never hide a new listing", async () => {
    const asked: { url: string; conditional: boolean }[] = [];
    const http: SearchHttp = {
      async get(url, opts) {
        asked.push({ url, conditional: opts?.conditional === true });
        return ok(fixtureText("workday-detail.json"));
      },
      async postJson() {
        return ok(fixtureText("workday-list.json"));
      },
    };
    const result = await workdayConnector(WORKDAY).fetch(ctx(http));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((a) => !a.conditional)).toBe(true);
    expect(result.listings).toHaveLength(2);
  });

  test("a detail answer of 304 keeps the listing (without its description) instead of dropping it", async () => {
    const http: SearchHttp = {
      async get() {
        return { kind: "not_modified" };
      },
      async postJson() {
        return ok(fixtureText("workday-list.json"));
      },
    };
    const result = await workdayConnector(WORKDAY).fetch(ctx(http));
    expect(result.listings.map((l) => l.externalId)).toEqual([
      "/job/Pune/Software-Engineer-II_R-1001",
      "/job/Remote/Data-Analyst_R-1002",
    ]);
    expect(result.listings.every((l) => l.text === "")).toBe(true);
  });
});
