import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { Vault } from "../../src/accounts/vault.js";
import type { Ai } from "../../src/ai/types.js";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import { loadSecrets, saveSecrets } from "../../src/config/secrets.js";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, type Settings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo } from "../../src/db/jobs.js";
import type { PipelineDeps } from "../../src/pipeline/processJob.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { loadProfile, saveProfile } from "../../src/profile/store.js";
import { SearchRepo } from "../../src/search/repo.js";
import type { SearchRunSummary } from "../../src/search/runner.js";
import { createSearchScheduler, type SearchScheduler } from "../../src/search/scheduler.js";
import type { Listing } from "../../src/search/types.js";
import { createApp } from "../../src/web/app.js";
import { parseSearchForm } from "../../src/web/searchForm.js";

const HOST = "127.0.0.1:4477";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const noAi: Ai = {
  triage: async () => {
    throw new Error("no AI in search page tests");
  },
  writeEmail: async () => {
    throw new Error("no AI in search page tests");
  },
  answerFormFields: async () => {
    throw new Error("no AI in search page tests");
  },
};

function listing(over: Partial<Listing> = {}): Listing {
  return {
    source: "himalayas",
    sourceLabel: "Himalayas",
    externalId: "hm-1",
    url: "https://himalayas.app/companies/acme/jobs/react-developer",
    applyUrl: "https://acme.example/apply",
    company: "Acme",
    title: "React Developer",
    location: "Worldwide",
    remote: true,
    postedAt: "2026-12-01T00:00:00.000Z",
    text: "Build React apps.",
    applyPolicy: "listing_only",
    ...over,
  };
}

type Run = { resolve(summary: SearchRunSummary): void };

function setup(opts: { settings?: Partial<Settings>; profile?: Partial<Profile>; withSearch?: boolean } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-search-web-"));
  tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  saveSecrets(paths, { anthropicApiKey: "sk-ant-test-1234567890", gmailAddress: "me@gmail.com", gmailAppPassword: "abcd efgh ijkl mnop" });
  saveProfile(paths, { ...emptyProfile(), fullName: "Test User", ...opts.profile });
  saveSettings(paths, { ...DEFAULT_SETTINGS, ...opts.settings });

  const db = openDb(":memory:");
  const repo = new JobRepo(db);
  const searchRepo = new SearchRepo(db);

  const runs: Run[] = [];
  const scheduler: SearchScheduler = createSearchScheduler({
    run: () =>
      new Promise<SearchRunSummary>((resolve) => {
        runs.push({ resolve });
      }),
    now: () => new Date(),
  });

  const deps: PipelineDeps & {
    fetchFn: (url: string | URL) => Promise<never>;
    onSecretsChanged(): void;
    allowedHosts: string[];
    search?: { repo: SearchRepo; scheduler: SearchScheduler };
  } = {
    repo,
    ai: noAi,
    sender: {
      send: async () => {
        throw new Error("no mail in search page tests");
      },
    },
    paths,
    getProfile: (): Profile => loadProfile(paths) ?? emptyProfile(),
    getSettings: () => loadSettings(paths),
    now: () => new Date(),
    openPage: async () => {
      throw new Error("no browser in search page tests");
    },
    vault: new Vault(paths),
    mail: { fetchSince: async () => [] },
    getSecrets: () => loadSecrets(paths),
    fetchFn: async () => {
      throw new Error("no network in tests");
    },
    onSecretsChanged: () => {},
    allowedHosts: [HOST, "localhost:4477"],
    searchHits: searchRepo,
    ...(opts.withSearch === false ? {} : { search: { repo: searchRepo, scheduler } }),
  };
  const app = createApp(deps);
  return { app, paths, repo, searchRepo, scheduler, runs };
}

function req(app: ReturnType<typeof createApp>, url: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has("host")) headers.set("host", HOST);
  return app.request(`http://${HOST}${url}`, { ...init, headers });
}

function post(app: ReturnType<typeof createApp>, url: string, fields: Record<string, string> = {}, extra: Record<string, string> = {}) {
  const body = new URLSearchParams(fields).toString();
  return req(app, url, {
    method: "POST",
    body,
    headers: { "content-type": "application/x-www-form-urlencoded", ...extra },
  });
}

/** The fields the page posts for the stored settings, as the browser would send them unchanged. */
const BASE_FORM: Record<string, string> = {
  enabled: "on",
  everyHours: "12",
  maxAgeDays: "14",
  maxNewJobsPerRun: "25",
  maxNewJobsPerDay: "60",
  country: "",
  roles: "",
  locations: "",
  regions: "",
  excludeKeywords: "",
  source_remotive: "on",
  source_remoteok: "on",
  source_himalayas: "on",
  source_jobicy: "on",
  source_arbeitnow: "on",
  source_weworkremotely: "on",
  boards: "",
  companies: "",
  webMaxSearchesPerDay: "10",
  webGeneralSearchesPerRun: "3",
  digestEnabled: "on",
  digestHour: "19",
};

describe("search page", () => {
  test("GET /search shows the settings, the status table and recent finds, all escaped", async () => {
    const { app, repo, searchRepo } = setup({
      settings: {
        search: {
          ...DEFAULT_SETTINGS.search,
          enabled: true,
          roles: ["React Developer"],
          boards: [{ kind: "greenhouse", id: "acme", label: "Acme <Corp>", enabled: true }],
          companies: [{ name: "Deloitte", enabled: true }],
        },
      },
      profile: { location: "Pune, India" },
    });
    searchRepo.saveSourceState({
      sourceId: "greenhouse:acme",
      lastRunAt: "2026-12-07T08:00:00.000Z",
      nextRunAt: "2026-12-07T14:00:00.000Z",
      lastStatus: "ok",
      lastDetail: null,
      foundLastRun: 7,
      consecutiveFailures: 0,
    });
    searchRepo.saveSourceState({
      sourceId: "remotive",
      lastRunAt: "2026-12-07T08:00:00.000Z",
      nextRunAt: "2026-12-07T20:00:00.000Z",
      lastStatus: "blocked_robots",
      lastDetail: "robots_disallow",
      foundLastRun: 0,
      consecutiveFailures: 0,
    });
    const job = repo.insertJob({ sourceKind: "url", sourceText: "x", sourceUrl: listing().url, origin: "search" });
    const admitted = searchRepo.recordHit(listing(), "admitted", null, "acme|react developer");
    searchRepo.updateHit(admitted.id, { jobId: job.id });
    searchRepo.recordHit(listing({ externalId: "hm-2", title: "<script>alert(1)</script>" }), "filtered", "title_mismatch", "acme|x");

    const res = await req(app, "/search");
    expect(res.status).toBe(200);
    const html = await res.text();

    expect(html).toMatch(/<a href="\/search"[^>]*>(?:(?!<\/a>)[\s\S])*Search<\/span><\/a>/);
    expect(html).toMatch(/<input type="checkbox" name="enabled" value="on" checked(?:="")? [^>]*>/);
    expect(html).toContain("React Developer");
    expect(html).toContain("greenhouse acme Acme &lt;Corp&gt;");
    expect(html).toContain("about USD 0.01 per search plus tokens");
    // Placeholder from the profile for the empty locations list.
    expect(html).toMatch(/name="locations"[^>]*placeholder="Pune\nIndia"/);

    // Status table: the board's label, the plain status and the counts.
    expect(html).toContain("Acme &lt;Corp&gt;");
    expect(html).toContain("blocked by robots.txt");
    expect(html).toContain("robots_disallow");
    expect(html).toContain("2026-12-07T14:00:00.000Z");
    expect(html).toMatch(/<td[^>]*>7<\/td>/);

    // Recent finds: the admitted one links to its job, the hostile title is escaped.
    expect(html).toContain(`href="/jobs/${job.id}"`);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("title_mismatch");
    expect(html).toContain('<span class="sr-only">Job</span>');
    expect(html).not.toMatch(/<th[^>]*><\/th>/);

    // Deloitte has no board, and web search is off.
    expect(html).toContain("need web search");
    expect(html).toMatch(/need web search[\s\S]*Deloitte/);

    expect(html).toContain('action="/search/run"');
  });

  test("POST /search saves roles, boards and companies and keeps other settings", async () => {
    const { app, paths } = setup({ settings: { practiceMode: false, fitThreshold: 72 } });
    const res = await post(app, "/search", {
      ...BASE_FORM,
      everyHours: "6",
      roles: "React Developer\r\n  \r\nFrontend Engineer\r\n",
      excludeKeywords: "PHP",
      source_remotive: "",
      boards: "greenhouse acme Acme Corp\nworkday acme.wd5.myworkdayjobs.com/acme/External Acme Workday",
      companies: "Deloitte\nGlobex | careers.globex.com",
      webEnabled: "on",
      country: "in",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/search?saved=1");

    const s = loadSettings(paths);
    expect(s.practiceMode).toBe(false);
    expect(s.fitThreshold).toBe(72);
    expect(s.search.enabled).toBe(true);
    expect(s.search.everyHours).toBe(6);
    expect(s.search.roles).toEqual(["React Developer", "Frontend Engineer"]);
    expect(s.search.excludeKeywords).toEqual(["PHP"]);
    expect(s.search.country).toBe("IN");
    expect(s.search.sources.remotive).toBe(false);
    expect(s.search.sources.himalayas).toBe(true);
    expect(s.search.boards).toEqual([
      { kind: "greenhouse", id: "acme", label: "Acme Corp", enabled: true },
      { kind: "workday", id: "acme.wd5.myworkdayjobs.com/acme/External", label: "Acme Workday", enabled: true },
    ]);
    expect(s.search.companies).toEqual([
      { name: "Deloitte", enabled: true },
      { name: "Globex", enabled: true, careersDomain: "careers.globex.com" },
    ]);
    expect(s.search.webSearch.enabled).toBe(true);

    const page = await (await req(app, "/search?saved=1")).text();
    expect(page).toContain("Saved.");
  });

  test("a bad workday board line gives a 400 with the line number", async () => {
    const { app, paths } = setup();
    const res = await post(app, "/search", {
      ...BASE_FORM,
      boards: "greenhouse acme Acme\nworkday acme/External Acme",
    });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("Board line 2: workday id must look like host/tenant/site");
    // The typed lines come back so nothing is lost.
    expect(html).toContain("workday acme/External Acme");
    expect(loadSettings(paths).search.boards).toEqual([]);
  });

  test("a LinkedIn careers domain is refused", async () => {
    const { app, paths } = setup();
    const res = await post(app, "/search", { ...BASE_FORM, companies: "Some Co | www.linkedin.com" });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Company line 1: LinkedIn is not allowed");
    expect(loadSettings(paths).search.companies).toEqual([]);

    const board = await post(app, "/search", { ...BASE_FORM, boards: "lever linkedin LinkedIn" });
    expect(board.status).toBe(400);
    expect(await board.text()).toContain("Board line 1: LinkedIn is not allowed");
  });

  test("POST /search/run starts one run; a second click while running shows busy", async () => {
    const { app, runs, scheduler } = setup({ settings: { search: { ...DEFAULT_SETTINGS.search, enabled: true } } });
    const first = await post(app, "/search/run");
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toBe("/search?started=1");
    expect(runs).toHaveLength(1);
    expect(scheduler.isRunning()).toBe(true);

    const second = await post(app, "/search/run");
    expect(second.headers.get("location")).toBe("/search?busy=1");
    expect(runs).toHaveLength(1);

    const busyPage = await (await req(app, "/search?busy=1")).text();
    expect(busyPage).toContain("already running");

    runs[0]?.resolve({ sources: [], admittedJobIds: [] });
    await scheduler.stop();
  });

  test("POST /search/run while auto search is off starts nothing and says so", async () => {
    const { app, runs } = setup();
    const res = await post(app, "/search/run");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/search?off=1");
    expect(runs).toHaveLength(0);
    const page = await (await req(app, "/search?off=1")).text();
    expect(page).toContain("Auto search is off. Turn it on and save first.");
    expect(page).not.toContain("Search started");
  });

  test("POST /search/run after the scheduler stopped does not say it started", async () => {
    const { app, runs, scheduler } = setup({ settings: { search: { ...DEFAULT_SETTINGS.search, enabled: true } } });
    await scheduler.stop();
    const res = await post(app, "/search/run");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/search?stopped=1");
    expect(runs).toHaveLength(0);
    const page = await (await req(app, "/search?stopped=1")).text();
    expect(page).toContain("The app is shutting down, so the search did not start.");
    expect(page).not.toContain("Search started");
  });

  test("POST /search from another origin is refused", async () => {
    const { app, paths } = setup();
    const res = await post(app, "/search", { ...BASE_FORM, roles: "Hacker" }, { origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(loadSettings(paths).search.roles).toEqual([]);
    const run = await post(app, "/search/run", {}, { origin: "https://evil.example" });
    expect(run.status).toBe(403);
  });

  test("the page still renders and saves without the search runtime; Search now is refused", async () => {
    const { app, paths } = setup({ withSearch: false });
    const html = await (await req(app, "/search")).text();
    expect(html).toMatch(/<h1[^>]*>Search<\/h1>/);
    expect((await post(app, "/search", { ...BASE_FORM, roles: "QA Engineer" })).status).toBe(302);
    expect(loadSettings(paths).search.roles).toEqual(["QA Engineer"]);
    expect((await post(app, "/search/run")).status).toBe(503);
  });
});

describe("parseSearchForm", () => {
  test("saving keeps each stored board's and company's enabled value; new lines are on", () => {
    const existing: Settings = {
      ...DEFAULT_SETTINGS,
      search: {
        ...DEFAULT_SETTINGS.search,
        boards: [
          { kind: "greenhouse", id: "acme", label: "Acme", enabled: false },
          { kind: "lever", id: "globex", label: "Globex", enabled: true },
        ],
        companies: [
          { name: "Deloitte", enabled: false },
          { name: "Globex", enabled: false, careersDomain: "careers.globex.com" },
          { name: "Tata  Consultancy Services", enabled: false },
        ],
      },
    };
    const parsed = parseSearchForm(
      {
        ...BASE_FORM,
        boards: "greenhouse acme Acme Renamed\nlever globex Globex\nashby initech Initech",
        companies: "deloitte\nGlobex | careers.globex.com\nInfosys\nTata Consultancy Services",
      },
      existing,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.settings.search.boards).toEqual([
      { kind: "greenhouse", id: "acme", label: "Acme Renamed", enabled: false },
      { kind: "lever", id: "globex", label: "Globex", enabled: true },
      { kind: "ashby", id: "initech", label: "Initech", enabled: true },
    ]);
    expect(parsed.settings.search.companies).toEqual([
      { name: "deloitte", enabled: false },
      { name: "Globex", enabled: false, careersDomain: "careers.globex.com" },
      { name: "Infosys", enabled: true },
      { name: "Tata Consultancy Services", enabled: false },
    ]);
  });

  test("blank numbers keep the stored values and bad ones name the field", () => {
    const parsed = parseSearchForm({ ...BASE_FORM, everyHours: "", digestHour: "" }, DEFAULT_SETTINGS);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.settings.search.everyHours).toBe(12);
      expect(parsed.settings.search.digest.hour).toBe(19);
    }

    const bad = parseSearchForm({ ...BASE_FORM, everyHours: "1" }, DEFAULT_SETTINGS);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors["everyHours"]).toMatch(/3 to 24/);
  });

  test("board and company lines are checked one by one", () => {
    const parsed = parseSearchForm(
      {
        ...BASE_FORM,
        boards: "greenhouse\nbamboohr acme Acme\nlever eu:acme Acme EU",
        companies: "Acme | not a domain",
      },
      DEFAULT_SETTINGS,
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    const messages = Object.values(parsed.errors);
    expect(messages).toContain("Board line 1: write it as kind id label, for example greenhouse acme Acme Corp");
    expect(messages).toContain("Board line 2: kind must be one of greenhouse, lever, ashby, workday");
    expect(messages.some((m) => m.startsWith("Board line 3"))).toBe(false);
    expect(messages).toContain("Company line 1: the careers site must be a bare domain such as careers.example.com");
    expect(parsed.form.boards).toContain("bamboohr acme Acme");
  });

  test("a careers URL is accepted as its host", () => {
    const parsed = parseSearchForm({ ...BASE_FORM, companies: "Globex | https://Careers.Globex.com/jobs" }, DEFAULT_SETTINGS);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.settings.search.companies).toEqual([{ name: "Globex", enabled: true, careersDomain: "careers.globex.com" }]);
  });
});
