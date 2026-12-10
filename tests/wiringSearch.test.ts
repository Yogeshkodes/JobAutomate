import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Vault } from "../src/accounts/vault.js";
import { SetupRequiredError, type Ai, type EmailDraft, type FormAnswers, type Triage } from "../src/ai/types.js";
import type { EmailSender, OutgoingEmail } from "../src/apply/emailSender.js";
import { resolvePaths, type Paths } from "../src/config/paths.js";
import type { Secrets } from "../src/config/secrets.js";
import { DEFAULT_SETTINGS, type Settings } from "../src/config/settings.js";
import { openDb } from "../src/db/db.js";
import { JobRepo } from "../src/db/jobs.js";
import type { JobInput } from "../src/intake/intake.js";
import { exclusive, type PipelineDeps } from "../src/pipeline/processJob.js";
import { emptyProfile } from "../src/profile/schema.js";
import { addResume, loadProfile } from "../src/profile/store.js";
import type { FetchLike } from "../src/search/http.js";
import type { JobSearchAi } from "../src/search/webSearch.js";
import { createSearchRuntime, createServices, type ServiceFactories } from "../src/wiring.js";

const MIN = 60_000;
const HOUR = 60 * MIN;

const secrets: Secrets = {
  anthropicApiKey: "sk-ant-test",
  gmailAddress: "me@gmail.com",
  gmailAppPassword: "abcd efgh ijkl mnop",
};

const tmpDirs: string[] = [];

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  // A found job runs in the shared pipeline queue; let it end before its folder goes away.
  await exclusive(async () => undefined);
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("createServices: search AI", () => {
  function factories(over: Partial<ServiceFactories> = {}): ServiceFactories {
    return {
      makeAi: vi.fn<ServiceFactories["makeAi"]>(() => ({ triage: vi.fn(), writeEmail: vi.fn(), answerFormFields: vi.fn() })),
      makeSender: vi.fn<ServiceFactories["makeSender"]>(() => ({ send: vi.fn() })),
      makeMail: vi.fn<ServiceFactories["makeMail"]>(() => ({ fetchSince: vi.fn() })),
      ...over,
    };
  }
  const plan = { general: { maxUses: 1 }, companies: [] };
  const terms = { roles: ["x"], skills: [], locations: [], regions: [], country: "", remoteOnly: false, maxAgeDays: 14, excludeKeywords: [] };

  test("createServices gives a search AI stub that throws SetupRequiredError until secrets are saved", async () => {
    const makeSearchAi = vi.fn<NonNullable<ServiceFactories["makeSearchAi"]>>(() => ({
      findJobs: async () => ({ finds: [{ url: "https://x.example/1", title: "T", company: "C" }], searchesUsed: 1 }),
    }));
    const getSettings = () => DEFAULT_SETTINGS;
    const services = createServices(null, () => emptyProfile(), getSettings, factories({ makeSearchAi }));

    await expect(services.searchAi.findJobs(plan, terms)).rejects.toBeInstanceOf(SetupRequiredError);
    expect(makeSearchAi).not.toHaveBeenCalled();

    services.onSecretsChanged(secrets);
    expect(makeSearchAi).toHaveBeenCalledTimes(1);
    expect(makeSearchAi).toHaveBeenCalledWith(secrets, getSettings);
    // The reference handed out earlier now reaches the real client.
    const result = await services.searchAi.findJobs(plan, terms);
    expect(result.searchesUsed).toBe(1);
  });

  test("with secrets at the start the search AI is built at once", async () => {
    const makeSearchAi = vi.fn<NonNullable<ServiceFactories["makeSearchAi"]>>(() => ({
      findJobs: async () => ({ finds: [], searchesUsed: 0 }),
    }));
    const services = createServices(secrets, () => emptyProfile(), () => DEFAULT_SETTINGS, factories({ makeSearchAi }));
    expect(makeSearchAi).toHaveBeenCalledTimes(1);
    await expect(services.searchAi.findJobs(plan, terms)).resolves.toEqual({ finds: [], searchesUsed: 0 });
  });

  test("factories without makeSearchAi still work (the live Claude search is the default)", () => {
    const services = createServices(secrets, () => emptyProfile(), () => DEFAULT_SETTINGS, factories());
    expect(typeof services.searchAi.findJobs).toBe("function");
  });
});

// A tiny web: every host answers robots.txt with 404 (allow all), and the API urls with the handler.
type Reply = { status: number; body: string };
type Web = {
  fetchImpl: FetchLike;
  calls: string[];
  hostsCalled(): string[];
  gate: { block: Promise<void> | null };
};

function makeWeb(handler: (url: URL) => Reply): Web {
  const calls: string[] = [];
  const gate: Web["gate"] = { block: null };
  const fetchImpl: FetchLike = async (rawUrl) => {
    calls.push(rawUrl);
    if (gate.block) await gate.block;
    const url = new URL(rawUrl);
    const reply = url.pathname === "/robots.txt" ? { status: 404, body: "" } : handler(url);
    return { status: reply.status, headers: new Headers({ "content-type": "application/json" }), text: async () => reply.body };
  };
  return { fetchImpl, calls, hostsCalled: () => calls.map((c) => new URL(c).host), gate };
}

const apiCalls = (web: Web): string[] => web.calls.filter((c) => new URL(c).pathname !== "/robots.txt");

const FILLER = " We build fast, accessible web apps for small clinics and their patients.".repeat(8);
const TEXT = `Acme is hiring a React Developer. Send your CV to hr@acme.com.${FILLER}`;

class FakeAi implements Ai {
  triageResult: Triage = {
    company: "Acme",
    role: "React Developer",
    location: "Remote",
    isRemote: true,
    contactEmails: ["hr@acme.com"],
    applyUrls: ["https://acme.example/careers/42"],
    requirements: ["React"],
    fitScore: 90,
    fitReason: "Strong match",
    resumeId: null,
    postText: TEXT,
  };
  async triage(_input?: JobInput): Promise<Triage> {
    return this.triageResult;
  }
  async writeEmail(): Promise<EmailDraft> {
    return { subject: "Application", body: "Hello, I would like to apply for the React Developer role.", factsUsed: [], unknownQuestion: null };
  }
  async answerFormFields(): Promise<FormAnswers> {
    throw new Error("not used");
  }
}

class FakeSender implements EmailSender {
  sent: OutgoingEmail[] = [];
  async send(mail: OutgoingEmail): Promise<{ messageId: string }> {
    this.sent.push(mail);
    return { messageId: "<m@test>" };
  }
}

type SourceFlags = Settings["search"]["sources"];
const NO_SOURCES: SourceFlags = { remotive: false, remoteok: false, himalayas: false, jobicy: false, arbeitnow: false, weworkremotely: false };

function setup(opts: { search?: Partial<Settings["search"]>; handler?: (url: URL) => Reply; searchAi?: JobSearchAi } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-wiring-search-"));
  tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  addResume(paths, "General", "cv.pdf", new Uint8Array([1, 2, 3]));
  const db = openDb(":memory:");
  const repo = new JobRepo(db);
  const ai = new FakeAi();
  const sender = new FakeSender();
  const state = {
    clock: new Date("2026-12-04T10:00:00Z"),
    settings: { ...DEFAULT_SETTINGS, practiceMode: true, search: { ...DEFAULT_SETTINGS.search, ...opts.search } } as Settings,
  };
  const openPage = vi.fn<PipelineDeps["openPage"]>(async () => {
    throw new Error("no browser in these tests");
  });
  const pipeline: PipelineDeps = {
    repo,
    ai,
    sender,
    paths,
    getProfile: () => loadProfile(paths) ?? emptyProfile(),
    getSettings: () => state.settings,
    now: () => new Date(),
    openPage,
    vault: new Vault(paths),
    mail: { fetchSince: async () => [] },
    getSecrets: () => null,
    // The caller of createSearchRuntime does not set searchHits: the runtime must.
  };
  const web = makeWeb(opts.handler ?? (() => ({ status: 200, body: "{}" })));
  const findJobs = vi.fn<JobSearchAi["findJobs"]>(async () => ({ finds: [], searchesUsed: 0 }));
  const searchAi: JobSearchAi = opts.searchAi ?? { findJobs };
  const runtime = createSearchRuntime({
    pipeline,
    db,
    searchAi,
    fetchImpl: web.fetchImpl,
    now: () => state.clock,
    // The real HTTP client waits between two requests to one host; here the wait just moves the clock.
    sleep: async (ms) => {
      state.clock = new Date(state.clock.getTime() + ms);
    },
    random: () => 0,
  });
  return { runtime, web, state, repo, db, ai, sender, openPage, findJobs, pipeline };
}

const nothingMatches = { roles: ["Zzzz Specialist"] };

function enabled(sources: Partial<SourceFlags>, more: Partial<Settings["search"]> = {}): Partial<Settings["search"]> {
  return { enabled: true, ...nothingMatches, sources: { ...NO_SOURCES, ...sources }, ...more };
}

async function idle(runtime: ReturnType<typeof setup>["runtime"]): Promise<void> {
  for (let i = 0; i < 200 && runtime.scheduler.isRunning(); i += 1) await vi.advanceTimersByTimeAsync(0);
  expect(runtime.scheduler.isRunning()).toBe(false);
}

describe("createSearchRuntime", () => {
  test("search is off by default: a manual run and the timer make no network, AI or browser call", async () => {
    vi.useFakeTimers();
    const t = setup();
    expect(t.state.settings.search.enabled).toBe(false);

    await expect(t.runtime.scheduler.runNow()).resolves.toEqual({ sources: [], admittedJobIds: [] });
    t.runtime.scheduler.start();
    await vi.advanceTimersByTimeAsync(2 * MIN + 3 * 5 * MIN);
    await idle(t.runtime);
    await t.runtime.scheduler.stop();

    expect(t.web.calls).toEqual([]);
    expect(t.findJobs).not.toHaveBeenCalled();
    expect(t.openPage).not.toHaveBeenCalled();
    expect(t.runtime.repo.sourceState("remoteok")).toBeNull();
  });

  test("it builds connectors from current settings on each run", async () => {
    const t = setup({ search: enabled({ remoteok: true }), handler: () => ({ status: 200, body: "[]" }) });

    await t.runtime.scheduler.runNow();
    expect(new Set(apiCalls(t.web).map((c) => new URL(c).host))).toEqual(new Set(["remoteok.com"]));

    // The user turns RemoteOK off and Arbeitnow on, without a restart.
    t.state.settings = {
      ...t.state.settings,
      search: { ...t.state.settings.search, sources: { ...NO_SOURCES, arbeitnow: true } },
    };
    t.web.calls.length = 0;
    const second = await t.runtime.scheduler.runNow();

    expect(second?.sources.map((s) => s.id)).toEqual(["arbeitnow"]);
    expect(new Set(apiCalls(t.web).map((c) => new URL(c).host))).toEqual(new Set(["www.arbeitnow.com"]));
  });

  test("the search http client sends the documented user agent and nothing personal", async () => {
    const seen: Record<string, string>[] = [];
    const t = setup({ search: enabled({ remoteok: true }), handler: () => ({ status: 200, body: "[]" }) });
    const original = t.web.fetchImpl;
    const spy: FetchLike = (url, init) => {
      seen.push(init.headers);
      return original(url, init);
    };
    const runtime = createSearchRuntime({
      pipeline: t.pipeline,
      db: t.db,
      searchAi: { findJobs: async () => ({ finds: [], searchesUsed: 0 }) },
      fetchImpl: spy,
      now: () => t.state.clock,
      sleep: async () => undefined,
    });
    await runtime.scheduler.runNow();
    expect(seen.length).toBeGreaterThan(0);
    for (const headers of seen) {
      const agent = Object.entries(headers).find(([k]) => k.toLowerCase() === "user-agent")?.[1] ?? "";
      expect(agent).toMatch(/^JobAutomate\/\S+ \(self-hosted personal job search; respects robots\.txt\)$/);
    }
  });

  test("a listing_only found job keeps only the board's link: the runtime wires searchHits into the pipeline", async () => {
    const applyLink = "https://himalayas.app/companies/acme/jobs/react-developer/apply";
    const handler = (url: URL): Reply => {
      if (url.pathname.startsWith("/jobs/api/search")) {
        return {
          status: 200,
          body: JSON.stringify({
            total_count: 1,
            jobs: [
              {
                title: "React Developer",
                companyName: "Acme",
                guid: "https://himalayas.app/companies/acme/jobs/react-developer",
                applicationLink: applyLink,
                locationRestrictions: ["Worldwide"],
                description: TEXT,
                pubDate: Math.floor(new Date("2026-12-03T00:00:00Z").getTime() / 1000),
              },
            ],
          }),
        };
      }
      return { status: 404, body: "" };
    };
    const t = setup({ search: { enabled: true, roles: ["React Developer"], sources: { ...NO_SOURCES, himalayas: true } }, handler });

    const summary = await t.runtime.scheduler.runNow();
    await exclusive(async () => undefined);

    expect(summary?.admittedJobIds).toHaveLength(1);
    const jobId = summary?.admittedJobIds[0] ?? 0;
    const stored = JSON.parse(t.repo.get(jobId)?.triageJson ?? "{}") as Triage;
    // The AI proposed a careers URL and an email address; the listing_only rule removed both.
    expect(stored.applyUrls).toEqual([applyLink]);
    expect(stored.contactEmails).toEqual([]);
    expect(t.sender.sent).toHaveLength(0);
    expect(t.runtime.repo.hitForJob(jobId)?.listing?.applyPolicy).toBe("listing_only");
    expect(t.repo.get(jobId)?.origin).toBe("search");
  });

  test("web search without secrets is recorded as setup_required, not a crash", async () => {
    const t = setup({
      search: enabled({}, { webSearch: { ...DEFAULT_SETTINGS.search.webSearch, enabled: true } }),
      searchAi: {
        findJobs: async () => {
          throw new SetupRequiredError("Finish setup first");
        },
      },
    });
    const summary = await t.runtime.scheduler.runNow();
    expect(summary?.sources.map((s) => [s.id, s.status])).toEqual([["websearch", "error"]]);
    expect(t.runtime.repo.sourceState("websearch")?.lastDetail).toBe("setup_required");
  });

  test("only one run at a time: a tick and Search now while one runs start nothing", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const t = setup({ search: enabled({ remoteok: true }), handler: () => ({ status: 200, body: "[]" }) });
    t.web.gate.block = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = t.runtime.scheduler.runNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.runtime.scheduler.isRunning()).toBe(true);
    const callsDuringRun = t.web.calls.length;

    await expect(t.runtime.scheduler.runNow()).resolves.toBeNull();
    t.runtime.scheduler.start();
    await vi.advanceTimersByTimeAsync(2 * MIN + 5 * MIN);
    expect(t.web.calls.length).toBe(callsDuringRun);

    release();
    await first;
    await t.runtime.scheduler.stop();
  });

  test("the run happens outside the pipeline queue: an admitted job is not stuck behind the run", async () => {
    // If the run were started inside `exclusive`, its own admission would wait for itself forever.
    const handler = (url: URL): Reply =>
      url.pathname === "/api"
        ? {
            status: 200,
            body: JSON.stringify([
              { legal: "notice" },
              {
                slug: "ro-1",
                id: "ro-1",
                epoch: Math.floor(new Date("2026-12-03T00:00:00Z").getTime() / 1000),
                date: "2026-12-03T00:00:00Z",
                company: "Acme",
                position: "React Developer",
                tags: ["react"],
                description: TEXT,
                location: "Worldwide",
                apply_url: "https://remoteok.com/remote-jobs/ro-1",
                url: "https://remoteok.com/remote-jobs/ro-1",
              },
            ]),
          }
        : { status: 404, body: "" };
    const t = setup({ search: { enabled: true, roles: ["React Developer"], sources: { ...NO_SOURCES, remoteok: true } }, handler });
    const summary = await Promise.race([
      t.runtime.scheduler.runNow(),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 8000)),
    ]);
    expect(summary).not.toBe("timeout");
    expect(summary && summary !== "timeout" ? summary.admittedJobIds.length : 0).toBe(1);
  });
});

describe("schedule through the runtime", () => {
  test("everyHours 12 with remotive minimum 6 h: next run in 12 h (no jitter)", async () => {
    const t = setup({ search: enabled({ remotive: true }, { everyHours: 12 }), handler: () => ({ status: 200, body: '{"jobs":[]}' }) });
    await t.runtime.scheduler.runNow();
    const s = t.runtime.repo.sourceState("remotive");
    expect(Date.parse(s?.nextRunAt ?? "") - Date.parse(s?.lastRunAt ?? "")).toBe(12 * HOUR);
  });

  test("everyHours 3 with remotive minimum 6 h: next run in 6 h", async () => {
    const t = setup({ search: enabled({ remotive: true }, { everyHours: 3 }), handler: () => ({ status: 200, body: '{"jobs":[]}' }) });
    await t.runtime.scheduler.runNow();
    const s = t.runtime.repo.sourceState("remotive");
    expect(Date.parse(s?.nextRunAt ?? "") - Date.parse(s?.lastRunAt ?? "")).toBe(6 * HOUR);
  });

  test("after a long sleep each overdue source runs once, not once per missed slot", async () => {
    vi.useFakeTimers();
    const t = setup({
      search: enabled({ remoteok: true, jobicy: true }, { everyHours: 3 }),
      handler: (url) => (url.host === "remoteok.com" ? { status: 200, body: "[]" } : { status: 200, body: '{"jobs":[]}' }),
    });
    await t.runtime.scheduler.runNow();
    expect(new Set(apiCalls(t.web).map((c) => new URL(c).host))).toEqual(new Set(["remoteok.com", "jobicy.com"]));
    const first = apiCalls(t.web).length;

    // The laptop was off for three days; the timer starts afterwards.
    t.state.clock = new Date(t.state.clock.getTime() + 72 * HOUR);
    t.web.calls.length = 0;
    t.runtime.scheduler.start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    await idle(t.runtime);
    const afterSleep = apiCalls(t.web);
    expect(afterSleep.length).toBe(first);

    // The next ticks, with the clock only a few minutes on, start nothing.
    t.web.calls.length = 0;
    await vi.advanceTimersByTimeAsync(5 * MIN);
    await idle(t.runtime);
    expect(t.web.calls).toEqual([]);
    await t.runtime.scheduler.stop();
  });

  test("Search now cannot beat a source minimum or a backoff", async () => {
    let status = 200;
    const t = setup({
      search: enabled({ arbeitnow: true }, { everyHours: 3 }),
      handler: () => ({ status, body: '{"data":[],"links":{},"meta":{}}' }),
    });
    await t.runtime.scheduler.runNow();
    const afterFirst = apiCalls(t.web).length;
    expect(afterFirst).toBeGreaterThan(0);

    // One hour later: everyHours is ignored by "Search now", the 3 h minimum of Arbeitnow is not.
    t.state.clock = new Date(t.state.clock.getTime() + HOUR);
    const early = await t.runtime.scheduler.runNow();
    expect(early?.sources).toEqual([]);
    expect(apiCalls(t.web).length).toBe(afterFirst);

    // Past the minimum it runs even though the normal 3 h slot would also be due.
    t.state.clock = new Date(t.state.clock.getTime() + 3 * HOUR);
    const late = await t.runtime.scheduler.runNow();
    expect(late?.sources.map((s) => s.id)).toEqual(["arbeitnow"]);

    // After a failure the source is held back; Search now waits for the backoff too.
    status = 500;
    t.state.clock = new Date(t.state.clock.getTime() + 13 * HOUR);
    const failed = await t.runtime.scheduler.runNow();
    expect(failed?.sources.map((s) => s.status)).toEqual(["error"]);
    const callsAfterFailure = apiCalls(t.web).length;
    t.state.clock = new Date(t.state.clock.getTime() + 10 * MIN);
    status = 200;
    const retry = await t.runtime.scheduler.runNow();
    expect(retry?.sources).toEqual([]);
    expect(apiCalls(t.web).length).toBe(callsAfterFailure);
  });
});

describe("app code stays on the safe side", () => {
  const read = (file: string): string => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");

  test("no app file sets the test-only private host options", () => {
    for (const file of ["wiring.ts", "main.ts", "search/scheduler.ts"]) {
      expect(read(file), file).not.toMatch(/testOnly/);
    }
  });

  test("main.ts hands searchHits to the pipeline, starts search after Telegram, and stops it before draining", () => {
    const main = read("main.ts");
    expect(main).toMatch(/searchHits:\s*searchRuntime\.repo/);
    const telegramStart = main.indexOf("telegram.start()");
    const searchStart = main.indexOf("searchRuntime.scheduler.start()");
    expect(telegramStart).toBeGreaterThan(-1);
    expect(searchStart).toBeGreaterThan(telegramStart);
    const searchStop = main.indexOf("searchRuntime.scheduler.stop()");
    // runShutdown waits for the search to stop before it drains (tests/shutdown.test.ts).
    const drain = main.indexOf("drain: drainPipeline");
    expect(drain).toBeGreaterThan(-1);
    expect(searchStop).toBeGreaterThan(-1);
    expect(searchStop).toBeLessThan(drain);
  });
});
