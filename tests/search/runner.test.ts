import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Vault } from "../../src/accounts/vault.js";
import { SetupRequiredError, type Ai, type EmailDraft, type FormAnswers, type Triage } from "../../src/ai/types.js";
import type { EmailSender, OutgoingEmail } from "../../src/apply/emailSender.js";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo } from "../../src/db/jobs.js";
import type { JobInput } from "../../src/intake/intake.js";
import { PipelineClosedError, exclusive, processJob, type PipelineDeps } from "../../src/pipeline/processJob.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { addResume, loadProfile } from "../../src/profile/store.js";
import type { Connector, ConnectorContext, ConnectorResult } from "../../src/search/connectors/types.js";
import type { SearchHttp } from "../../src/search/http.js";
import type { ReadPageResult } from "../../src/search/readPage.js";
import { SearchRepo } from "../../src/search/repo.js";
import { admitListing, runSearch, type SearchDeps } from "../../src/search/runner.js";
import type { Listing, SourceId } from "../../src/search/types.js";
import { WebSearchError, type JobSearchAi, type WebFind, type WebSearchPlan } from "../../src/search/webSearch.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const FILLER = " We build fast, accessible web apps for small clinics and their patients.".repeat(8);
const TEXT = `Acme is hiring a React Developer. Send your CV to hr@acme.com.${FILLER}`;

const tmpDirs: string[] = [];
afterEach(async () => {
  // Every admitted job runs in the shared pipeline queue; let it finish before the next test.
  await settle();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function settle(): Promise<void> {
  return exclusive(async () => undefined);
}

class FakeAi implements Ai {
  triageCalls = 0;
  writeCalls = 0;
  triageResult: Triage;
  block: Promise<void> | null = null;

  constructor(triage: Triage) {
    this.triageResult = triage;
  }

  async triage(_input?: JobInput): Promise<Triage> {
    this.triageCalls += 1;
    if (this.block) await this.block;
    return this.triageResult;
  }

  async writeEmail(): Promise<EmailDraft> {
    this.writeCalls += 1;
    return {
      subject: "Application for React Developer",
      body: "Hello, I would like to apply for the React Developer role.",
      factsUsed: [],
      unknownQuestion: null,
    };
  }

  async answerFormFields(): Promise<FormAnswers> {
    throw new Error("not used");
  }
}

class FakeSender implements EmailSender {
  sent: OutgoingEmail[] = [];
  async send(mail: OutgoingEmail): Promise<{ messageId: string }> {
    this.sent.push(mail);
    return { messageId: `<m-${this.sent.length}@test>` };
  }
}

function triage(over: Partial<Triage> = {}): Triage {
  return {
    company: "Acme",
    role: "React Developer",
    location: "Remote",
    isRemote: true,
    contactEmails: ["hr@acme.com"],
    applyUrls: [],
    requirements: ["React"],
    fitScore: 90,
    fitReason: "Strong match",
    resumeId: null,
    postText: TEXT,
    ...over,
  };
}

function listing(over: Partial<Listing> = {}): Listing {
  return {
    source: "remoteok",
    sourceLabel: "Remote OK",
    externalId: "ro-1",
    url: "https://remoteok.com/remote-jobs/ro-1",
    applyUrl: null,
    company: "Acme",
    title: "React Developer",
    location: "Worldwide",
    remote: true,
    postedAt: null,
    text: TEXT,
    applyPolicy: "any",
    ...over,
  };
}

type FakeConnector = Connector & { calls: number; contexts: ConnectorContext[] };

function connector(
  id: SourceId,
  result: ConnectorResult | ((ctx: ConnectorContext, call: number) => ConnectorResult | Promise<ConnectorResult>),
  minIntervalMinutes = 0,
): FakeConnector {
  const c: FakeConnector = {
    id,
    label: `Label ${id}`,
    minIntervalMinutes,
    calls: 0,
    contexts: [],
    async fetch(ctx) {
      c.calls += 1;
      c.contexts.push(ctx);
      return typeof result === "function" ? result(ctx, c.calls) : result;
    },
  };
  return c;
}

const ok = (listings: Listing[]): ConnectorResult => ({ status: "ok", listings });

class FakeWebSearch implements JobSearchAi {
  plans: WebSearchPlan[] = [];
  finds: WebFind[] = [];
  error: Error | null = null;
  async findJobs(plan: WebSearchPlan): Promise<{ finds: WebFind[]; searchesUsed: number }> {
    this.plans.push(plan);
    if (this.error) throw this.error;
    const used = (plan.general?.maxUses ?? 0) + plan.companies.reduce((n, c) => n + c.maxUses, 0);
    return { finds: this.finds, searchesUsed: used };
  }
}

const forbiddenHttp: SearchHttp = {
  get: async () => {
    throw new Error("the runner must not call the HTTP client itself in these tests");
  },
  postJson: async () => {
    throw new Error("the runner must not call the HTTP client itself in these tests");
  },
};

type SetupOpts = {
  settings?: Partial<Settings>;
  search?: Partial<Settings["search"]>;
  connectors?: Connector[];
  clock?: Date;
};

function setup(opts: SetupOpts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-runner-"));
  tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  addResume(paths, "General", "cv.pdf", new Uint8Array([1, 2, 3]));
  const db = openDb(":memory:");
  const repo = new JobRepo(db);
  const searchRepo = new SearchRepo(db);
  const ai = new FakeAi(triage());
  const sender = new FakeSender();
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    practiceMode: true,
    ...opts.settings,
    search: {
      ...DEFAULT_SETTINGS.search,
      enabled: true,
      roles: ["React Developer"],
      ...opts.search,
    },
  };
  const pipeline: PipelineDeps = {
    repo,
    ai,
    sender,
    paths,
    getProfile: (): Profile => loadProfile(paths) ?? emptyProfile(),
    getSettings: () => settings,
    now: () => new Date(),
    openPage: async () => {
      throw new Error("no browser in these tests");
    },
    vault: new Vault(paths),
    mail: { fetchSince: async () => [] },
    getSecrets: () => null,
    searchHits: searchRepo,
  };
  const state = { clock: opts.clock ?? new Date(), connectors: opts.connectors ?? [] };
  const readPage = vi.fn(async (_url: string): Promise<ReadPageResult> => ({ ok: true, text: TEXT }));
  const webSearch = new FakeWebSearch();
  const connectorsFor = vi.fn((_search: Settings["search"]) => state.connectors);
  const deps: SearchDeps = {
    pipeline,
    search: searchRepo,
    http: forbiddenHttp,
    webSearch,
    connectors: connectorsFor,
    readPage,
    now: () => state.clock,
    random: () => 0,
  };
  return { deps, repo, searchRepo, ai, sender, settings, state, readPage, webSearch, connectorsFor };
}

async function run(t: ReturnType<typeof setup>, manual = false) {
  const summary = await runSearch(t.deps, { manual });
  await settle();
  return summary;
}

function advance(t: ReturnType<typeof setup>, ms: number): void {
  t.state.clock = new Date(t.state.clock.getTime() + ms);
}

describe("found jobs go through the normal pipeline", () => {
  test("a found job is triaged and goes through the normal channels", async () => {
    const t = setup({ connectors: [connector("remoteok", ok([listing()]))] });
    const summary = await run(t);

    expect(summary.admittedJobIds).toHaveLength(1);
    const jobId = summary.admittedJobIds[0] ?? 0;
    const job = t.repo.get(jobId);
    expect(job?.state).toBe("practiced");
    expect(job?.origin).toBe("search");
    expect(job?.sourceKind).toBe("url");
    expect(job?.sourceUrl).toBe("https://remoteok.com/remote-jobs/ro-1");
    const apps = t.repo.applicationsFor(jobId);
    expect(apps.map((a) => [a.channel, a.status])).toEqual([["email", "practiced"]]);
    expect(apps.some((a) => a.status === "sent")).toBe(false);
    expect(t.sender.sent).toHaveLength(0);
    const hit = t.searchRepo.hitForJob(jobId);
    expect(hit?.status).toBe("admitted");
    expect(summary.sources[0]).toMatchObject({ id: "remoteok", status: "ok", found: 1, admitted: 1 });
  });

  test("practice off and the email cap reached gives ready daily_cap, nothing sent", async () => {
    const t = setup({
      settings: { practiceMode: false, dailyCaps: { ...DEFAULT_SETTINGS.dailyCaps, email: 0 } },
      connectors: [connector("remoteok", ok([listing()]))],
    });
    const summary = await run(t);
    const job = t.repo.get(summary.admittedJobIds[0] ?? 0);
    expect(job?.state).toBe("ready");
    expect(job?.reason).toBe("daily_cap");
    expect(t.sender.sent).toHaveLength(0);
  });
});

describe("duplicates", () => {
  test("a listing already shared by the user is not admitted", async () => {
    const t = setup({ connectors: [connector("remoteok", ok([listing()]))] });
    const shared = t.repo.insertJob({ sourceKind: "text", sourceText: "Acme React Developer post", sourceUrl: null });
    t.repo.update(shared.id, { dedupKey: "acme|react developer" });

    const summary = await run(t);
    expect(summary.admittedJobIds).toEqual([]);
    expect(t.repo.list()).toHaveLength(1);
    expect(t.searchRepo.recentHits(5)[0]).toMatchObject({ status: "duplicate" });
    expect(summary.sources[0]).toMatchObject({ duplicates: 1, admitted: 0 });
    expect(t.ai.triageCalls).toBe(0);
  });

  test("a listing whose url is already a job's source url is not admitted", async () => {
    const t = setup({ connectors: [connector("remoteok", ok([listing({ company: "Other Co" })]))] });
    t.repo.insertJob({ sourceKind: "url", sourceText: "x", sourceUrl: "https://remoteok.com/remote-jobs/ro-1" });
    const summary = await run(t);
    expect(summary.admittedJobIds).toEqual([]);
    expect(t.searchRepo.recentHits(5)[0]).toMatchObject({ status: "duplicate" });
  });

  test("a found job whose triaged key matches another job is dropped as duplicate before any channel", async () => {
    // The listing names the company differently, so only the triaged key shows it is the same job.
    const t = setup({ connectors: [connector("remoteok", ok([listing({ company: "Acme Labs Europe" })]))] });
    const shared = t.repo.insertJob({ sourceKind: "text", sourceText: "Acme React Developer post", sourceUrl: null });
    t.repo.update(shared.id, { dedupKey: "acme|react developer", state: "failed", reason: "x" });

    const summary = await run(t);
    const jobId = summary.admittedJobIds[0] ?? 0;
    const job = t.repo.get(jobId);
    expect(job?.state).toBe("dropped");
    expect(job?.reason).toBe("duplicate");
    expect(t.repo.applicationsFor(jobId)).toEqual([]);
    expect(t.ai.writeCalls).toBe(0);
  });

  test("the same listing on two runs is admitted once", async () => {
    const c = connector("remoteok", ok([listing()]));
    const t = setup({ connectors: [c] });
    const first = await run(t);
    advance(t, 2 * DAY);
    const second = await run(t);
    expect(c.calls).toBe(2);
    expect(first.admittedJobIds).toHaveLength(1);
    expect(second.admittedJobIds).toEqual([]);
    expect(t.repo.list()).toHaveLength(1);
    expect(t.ai.triageCalls).toBe(1);
  });

  test("the same job from two sources is admitted once", async () => {
    const t = setup({
      connectors: [
        connector("remoteok", ok([listing()])),
        connector(
          "himalayas",
          ok([listing({ source: "himalayas", externalId: "h-1", url: "https://himalayas.app/jobs/h-1" })]),
        ),
      ],
    });
    const summary = await run(t);
    expect(summary.admittedJobIds).toHaveLength(1);
    expect(t.repo.list()).toHaveLength(1);
    expect(summary.sources[1]).toMatchObject({ id: "himalayas", duplicates: 1, admitted: 0 });
  });
});

describe("apply policy", () => {
  test("listing_only jobs apply only through the listing link and send no email", async () => {
    const t = setup({
      settings: { practiceMode: false },
      connectors: [
        connector(
          "himalayas",
          ok([
            listing({
              source: "himalayas",
              sourceLabel: "Himalayas",
              externalId: "h-1",
              url: "https://himalayas.app/jobs/h-1",
              applyUrl: "https://himalayas.app/jobs/h-1/apply",
              applyPolicy: "listing_only",
            }),
          ]),
        ),
      ],
    });
    t.ai.triageResult = triage({ applyUrls: ["https://acme.example/careers/42"], contactEmails: ["hr@acme.com"] });

    const summary = await run(t);
    const jobId = summary.admittedJobIds[0] ?? 0;
    const job = t.repo.get(jobId);
    const stored = JSON.parse(job?.triageJson ?? "{}") as Triage;
    expect(stored.applyUrls).toEqual(["https://himalayas.app/jobs/h-1/apply"]);
    expect(stored.contactEmails).toEqual([]);
    expect(t.repo.applicationsFor(jobId).filter((a) => a.channel === "email")).toEqual([]);
    expect(t.sender.sent).toHaveLength(0);
  });
});

describe("caps and deferred listings", () => {
  function three(source: SourceId = "remoteok"): Listing[] {
    return [1, 2, 3].map((n) =>
      listing({ source, externalId: `ro-${n}`, url: `https://remoteok.com/remote-jobs/ro-${n}`, company: `Acme ${n}` }),
    );
  }

  test("over maxNewJobsPerRun the rest is deferred and admitted first next run", async () => {
    const c = connector("remoteok", (_ctx, call) => ok(call === 1 ? three() : []));
    const t = setup({ search: { maxNewJobsPerRun: 2 }, connectors: [c] });
    t.ai.triageResult = triage({ company: "Acme 1" });

    const first = await run(t);
    expect(first.admittedJobIds).toHaveLength(2);
    expect(first.sources[0]).toMatchObject({ found: 3, admitted: 2, deferred: 1 });
    const deferred = t.searchRepo.deferredHits(10);
    expect(deferred.map((h) => h.externalId)).toEqual(["ro-3"]);
    expect(deferred[0]?.reason).toBe("over_run_cap");

    advance(t, 2 * DAY);
    const second = await run(t);
    expect(second.admittedJobIds).toHaveLength(1);
    expect(t.searchRepo.deferredHits(10)).toEqual([]);
    const hit = t.searchRepo.hitForJob(second.admittedJobIds[0] ?? 0);
    expect(hit?.externalId).toBe("ro-3");
    expect(hit?.status).toBe("admitted");
  });

  test("over maxNewJobsPerDay the rest is deferred", async () => {
    const t = setup({ search: { maxNewJobsPerDay: 1 }, connectors: [connector("remoteok", ok(three()))] });
    const summary = await run(t);
    expect(summary.admittedJobIds).toHaveLength(1);
    expect(t.searchRepo.deferredHits(10).map((h) => h.reason)).toEqual(["over_day_cap", "over_day_cap"]);
  });

  test("a deferred listing that got too old is filtered", async () => {
    const posted = new Date();
    const c = connector("remoteok", (_ctx, call) =>
      ok(call === 1 ? three().map((l) => ({ ...l, postedAt: posted.toISOString() })) : []),
    );
    const t = setup({ search: { maxNewJobsPerRun: 2, maxAgeDays: 14 }, connectors: [c] });
    await run(t);
    expect(t.searchRepo.deferredHits(10)).toHaveLength(1);

    advance(t, 15 * DAY);
    const second = await run(t);
    expect(second.admittedJobIds).toEqual([]);
    const hit = t.searchRepo.recentHits(10).find((h) => h.externalId === "ro-3");
    expect(hit).toMatchObject({ status: "filtered", reason: "too_old" });
  });
});

describe("listings that are not admitted", () => {
  test("pre-filtered listings are recorded with their reason and cost no AI call", async () => {
    const t = setup({
      connectors: [
        connector(
          "remoteok",
          ok([
            listing({ externalId: "a", url: "https://www.linkedin.com/jobs/view/1" }),
            listing({ externalId: "b", url: "https://remoteok.com/b", title: "Accountant" }),
          ]),
        ),
      ],
    });
    const summary = await run(t);
    expect(summary.sources[0]).toMatchObject({ found: 2, filtered: 2, admitted: 0 });
    const reasons = t.searchRepo.recentHits(5).map((h) => [h.externalId, h.status, h.reason]);
    expect(reasons).toEqual([
      ["b", "filtered", "title_mismatch"],
      ["a", "filtered", "linkedin"],
    ]);
    expect(t.ai.triageCalls).toBe(0);
  });

  test("a listing whose url is not an http(s) URL is rejected at admission", async () => {
    const t = setup({
      connectors: [
        connector(
          "remoteok",
          ok([
            listing({ externalId: "a", url: "javascript:alert(1)" }),
            listing({ externalId: "b", url: "not a url" }),
            listing({ externalId: "c", url: "ftp://remoteok.com/c" }),
          ]),
        ),
      ],
    });
    const summary = await run(t);
    expect(summary.admittedJobIds).toEqual([]);
    expect(summary.sources[0]).toMatchObject({ failed: 3 });
    expect(t.searchRepo.recentHits(5).every((h) => h.status === "failed" && h.reason === "bad_url")).toBe(true);
    expect(t.repo.list()).toEqual([]);
  });

  test("a non-http or LinkedIn apply link is dropped from the listing", async () => {
    const t = setup({
      connectors: [
        connector(
          "himalayas",
          ok([
            listing({
              source: "himalayas",
              externalId: "h-1",
              url: "https://himalayas.app/jobs/h-1",
              applyUrl: "https://www.linkedin.com/jobs/view/9",
              applyPolicy: "listing_only",
            }),
          ]),
        ),
      ],
    });
    const summary = await run(t);
    const hit = t.searchRepo.hitForJob(summary.admittedJobIds[0] ?? 0);
    expect(hit?.listing.applyUrl).toBeNull();
    const stored = JSON.parse(t.repo.get(summary.admittedJobIds[0] ?? 0)?.triageJson ?? "{}") as Triage;
    expect(stored.applyUrls).toEqual([]);
  });

  test("a thin listing has its page read outside the queue; an unreadable page fails the hit", async () => {
    const t = setup({
      connectors: [
        connector(
          "remoteok",
          ok([
            listing({ externalId: "a", url: "https://remoteok.com/a", text: "short" }),
            listing({ externalId: "b", url: "https://remoteok.com/b", text: "short", company: "Beta" }),
          ]),
        ),
      ],
    });
    let insideQueue = false;
    t.readPage.mockImplementation(async (url: string) => {
      // If the runner called this inside `exclusive`, this probe would wait forever (deadlock) and the test would time out.
      await Promise.race([
        exclusive(async () => undefined),
        new Promise((resolve) => setTimeout(resolve, 2000)).then(() => {
          insideQueue = true;
        }),
      ]);
      return url.endsWith("/a") ? { ok: true, text: TEXT } : { ok: false, reason: "unreadable" };
    });
    const summary = await run(t);
    expect(insideQueue).toBe(false);
    expect(t.readPage.mock.calls.map((c) => c[0])).toEqual(["https://remoteok.com/a", "https://remoteok.com/b"]);
    expect(summary.admittedJobIds).toHaveLength(1);
    const hit = t.searchRepo.hitForJob(summary.admittedJobIds[0] ?? 0);
    expect(hit?.listing.text).toBe(TEXT);
    expect(t.searchRepo.recentHits(5).find((h) => h.externalId === "b")).toMatchObject({
      status: "failed",
      reason: "page_unreadable",
    });
  });

  test("a page that could not be read this time is deferred, retried next run, and does not hold up the queue", async () => {
    const thin = (id: string, company: string) =>
      listing({ externalId: id, url: `https://remoteok.com/${id}`, text: "short", company });
    const c = connector("remoteok", (_ctx, call) => ok(call === 1 ? [thin("a", "Alpha"), thin("b", "Beta"), thin("c", "Gamma")] : []));
    const t = setup({ search: { maxNewJobsPerRun: 1 }, connectors: [c] });
    t.readPage.mockImplementation(async (url: string) =>
      url.endsWith("/a") ? { ok: false, reason: "transient" } : { ok: true, text: TEXT },
    );

    const first = await run(t);
    expect(first.admittedJobIds).toHaveLength(1);
    expect(t.searchRepo.deferredHits(10).map((h) => [h.externalId, h.reason])).toEqual([
      ["a", "page_transient"],
      ["c", "over_run_cap"],
    ]);

    advance(t, 2 * DAY);
    const second = await run(t);
    // "a" fails again but stays deferred; "c" behind it is still admitted in the same run.
    expect(second.admittedJobIds).toHaveLength(1);
    expect(t.searchRepo.hitForJob(second.admittedJobIds[0] ?? 0)?.externalId).toBe("c");
    expect(t.searchRepo.deferredHits(10).map((h) => [h.externalId, h.reason])).toEqual([["a", "page_transient"]]);
  });

  test("a page that keeps failing for a passing reason is given up three days after it was found, even with no date", async () => {
    const c = connector("remoteok", (_ctx, call) =>
      ok(call === 1 ? [listing({ externalId: "a", url: "https://remoteok.com/a", text: "short", postedAt: null })] : []),
    );
    const t = setup({ connectors: [c] });
    t.readPage.mockResolvedValue({ ok: false, reason: "transient" });

    await run(t);
    expect(t.searchRepo.deferredHits(10).map((h) => h.externalId)).toEqual(["a"]);
    advance(t, 2 * DAY);
    await run(t);
    expect(t.searchRepo.deferredHits(10).map((h) => h.externalId)).toEqual(["a"]);
    advance(t, 2 * DAY);
    await run(t);
    expect(t.searchRepo.deferredHits(10)).toEqual([]);
    expect(t.searchRepo.recentHits(5).find((h) => h.externalId === "a")).toMatchObject({ status: "failed", reason: "page_transient" });
    expect(t.readPage).toHaveBeenCalledTimes(3);
  });

  test("keep() passes only listings that pass the pre-filter and were not stored before", async () => {
    const seen = listing({ externalId: "seen", url: "https://remoteok.com/seen" });
    let keepResults: boolean[] = [];
    const c = connector("remoteok", (ctx) => {
      keepResults = [
        ctx.keep?.(seen) ?? true,
        ctx.keep?.(listing({ externalId: "new", url: "https://remoteok.com/new" })) ?? true,
        ctx.keep?.(listing({ externalId: "bad", url: "https://remoteok.com/bad", title: "Accountant" })) ?? true,
      ];
      return ok([]);
    });
    const t = setup({ connectors: [c] });
    t.searchRepo.recordHit(seen, "filtered", "location", "acme|react developer");
    await run(t);
    expect(keepResults).toEqual([false, true, false]);
  });
});

describe("schedule and backoff", () => {
  function stateOf(t: ReturnType<typeof setup>, id: SourceId) {
    const s = t.searchRepo.sourceState(id);
    if (!s) throw new Error(`no state for ${id}`);
    return s;
  }

  test("a successful run schedules the next one after max(everyHours, source minimum)", async () => {
    const t = setup({ search: { everyHours: 12 }, connectors: [connector("remotive", ok([]), 360)] });
    const start = t.state.clock.getTime();
    await run(t);
    const s = stateOf(t, "remotive");
    expect(s.lastStatus).toBe("ok");
    expect(s.consecutiveFailures).toBe(0);
    expect(Date.parse(s.nextRunAt ?? "")).toBe(start + 12 * HOUR);
    expect(s.lastRunAt).toBe(new Date(start).toISOString());
  });

  test("a source's next run counts from when its own fetch returned, not from the start of the run", async () => {
    const t = setup({
      search: { everyHours: 3 },
      connectors: [
        connector("remoteok", () => {
          advance(t, 2 * HOUR);
          return ok([]);
        }),
        connector("remotive", () => {
          advance(t, 30 * MIN);
          return { status: "rate_limited", listings: [], retryAfterMs: HOUR };
        }, 360),
      ],
    });
    const start = t.state.clock.getTime();
    await run(t);
    expect(stateOf(t, "remoteok").lastRunAt).toBe(new Date(start + 2 * HOUR).toISOString());
    expect(Date.parse(stateOf(t, "remoteok").nextRunAt ?? "")).toBe(start + 2 * HOUR + 3 * HOUR);
    expect(Date.parse(stateOf(t, "remotive").nextRunAt ?? "")).toBe(start + 2 * HOUR + 30 * MIN + 6 * HOUR);
  });

  test("jitter adds up to 10 minutes", async () => {
    const t = setup({ search: { everyHours: 3 }, connectors: [connector("remotive", ok([]), 360)] });
    t.deps.random = () => 0.5;
    const start = t.state.clock.getTime();
    await run(t);
    expect(Date.parse(stateOf(t, "remotive").nextRunAt ?? "")).toBe(start + 6 * HOUR + 5 * MIN);
  });

  test("a source that is not due is not called; manual ignores everyHours but not the source minimum", async () => {
    const c = connector("jobicy", ok([]), 60);
    const t = setup({ search: { everyHours: 12 }, connectors: [c] });
    await run(t);
    advance(t, 30 * MIN);
    await run(t, true);
    expect(c.calls).toBe(1);
    advance(t, 31 * MIN);
    await run(t);
    expect(c.calls).toBe(1);
    await run(t, true);
    expect(c.calls).toBe(2);
  });

  test("a source error backs off 30 min, then 60 min; success resets", async () => {
    let fail = true;
    const c = connector("remoteok", () => (fail ? { status: "error", listings: [], detail: "network" } : ok([])));
    const t = setup({ search: { everyHours: 12 }, connectors: [c] });

    await run(t);
    let s = stateOf(t, "remoteok");
    expect(s.lastStatus).toBe("error");
    expect(s.lastDetail).toBe("network");
    expect(s.consecutiveFailures).toBe(1);
    expect(Date.parse(s.nextRunAt ?? "") - t.state.clock.getTime()).toBe(30 * MIN);

    advance(t, 30 * MIN);
    await run(t);
    s = stateOf(t, "remoteok");
    expect(s.consecutiveFailures).toBe(2);
    expect(Date.parse(s.nextRunAt ?? "") - t.state.clock.getTime()).toBe(60 * MIN);

    // Manual runs never beat a backoff.
    advance(t, 30 * MIN);
    await run(t, true);
    expect(c.calls).toBe(2);

    advance(t, 30 * MIN);
    fail = false;
    await run(t);
    s = stateOf(t, "remoteok");
    expect(s.lastStatus).toBe("ok");
    expect(s.consecutiveFailures).toBe(0);
    expect(Date.parse(s.nextRunAt ?? "") - t.state.clock.getTime()).toBe(12 * HOUR);
  });

  test("the error backoff never goes under the source minimum and is capped at 24 h", async () => {
    const c = connector("remotive", { status: "error", listings: [], detail: "timeout" }, 360);
    const t = setup({ connectors: [c] });
    await run(t);
    expect(Date.parse(stateOf(t, "remotive").nextRunAt ?? "") - t.state.clock.getTime()).toBe(360 * MIN);
    t.searchRepo.saveSourceState({ ...stateOf(t, "remotive"), consecutiveFailures: 20, nextRunAt: null });
    await run(t);
    expect(Date.parse(stateOf(t, "remotive").nextRunAt ?? "") - t.state.clock.getTime()).toBe(DAY);
  });

  test("a 429 sets next run from Retry-After, capped to the backoff ceiling", async () => {
    const c = connector("remoteok", { status: "rate_limited", listings: [], retryAfterMs: 2 * HOUR });
    const t = setup({ connectors: [c] });
    await run(t);
    let s = stateOf(t, "remoteok");
    expect(s.lastStatus).toBe("rate_limited");
    expect(Date.parse(s.nextRunAt ?? "") - t.state.clock.getTime()).toBe(2 * HOUR);

    t.searchRepo.saveSourceState({ ...s, nextRunAt: null });
    const c2 = connector("remoteok", { status: "rate_limited", listings: [], retryAfterMs: 7 * DAY });
    t.state.connectors = [c2];
    await run(t);
    s = stateOf(t, "remoteok");
    expect(Date.parse(s.nextRunAt ?? "") - t.state.clock.getTime()).toBe(DAY);
  });

  test("a 403 (blocked) waits 24 h", async () => {
    const t = setup({ connectors: [connector("weworkremotely", { status: "blocked", listings: [] }, 60)] });
    await run(t);
    const s = stateOf(t, "weworkremotely");
    expect(s.lastStatus).toBe("blocked");
    expect(Date.parse(s.nextRunAt ?? "") - t.state.clock.getTime()).toBe(DAY);
  });

  test("listings read before a late failure are admitted and the failure still schedules the source", async () => {
    const c = connector("remoteok", { status: "rate_limited", listings: [listing()], retryAfterMs: 3 * HOUR });
    const t = setup({ connectors: [c] });
    const summary = await run(t);
    expect(summary.admittedJobIds).toHaveLength(1);
    expect(summary.sources[0]).toMatchObject({ status: "rate_limited", found: 1, admitted: 1 });
    const s = stateOf(t, "remoteok");
    expect(s.foundLastRun).toBe(1);
    expect(Date.parse(s.nextRunAt ?? "") - t.state.clock.getTime()).toBe(3 * HOUR);
  });

  test("a source whose answer could not be read forgets the validators it got, so the next run reads it again", async () => {
    const http: SearchHttp = {
      get: async (url) => {
        t.searchRepo.saveValidators(url, { etag: '"v1"', lastModified: null });
        return { kind: "ok", status: 200, url, text: "{}", headers: { get: () => null } };
      },
      postJson: async () => {
        throw new Error("not used");
      },
    };
    const shape = connector("arbeitnow", async (ctx) => {
      await ctx.http.get("https://www.arbeitnow.com/api/job-board-api?page=1", { conditional: true });
      return { status: "unexpected_shape", listings: [] };
    });
    const fine = connector("jobicy", async (ctx) => {
      await ctx.http.get("https://jobicy.com/api/jobs?count=100", { conditional: true });
      return ok([]);
    });
    const t = setup({ connectors: [shape, fine] });
    t.deps.http = http;
    await run(t);
    expect(t.searchRepo.validators("https://www.arbeitnow.com/api/job-board-api?page=1")).toEqual({
      etag: null,
      lastModified: null,
    });
    expect(t.searchRepo.validators("https://jobicy.com/api/jobs?count=100")).toEqual({ etag: '"v1"', lastModified: null });
    expect(stateOf(t, "arbeitnow").lastStatus).toBe("unexpected_shape");
  });

  test("one failing source does not stop the others", async () => {
    const boom = connector("remotive", async () => {
      throw new TypeError("secret detail https://token@example.com");
    });
    const good = connector("remoteok", ok([listing()]));
    const t = setup({ connectors: [boom, good] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const summary = await run(t);
    errors.mockRestore();
    expect(good.calls).toBe(1);
    expect(summary.admittedJobIds).toHaveLength(1);
    expect(summary.sources.map((s) => [s.id, s.status])).toEqual([
      ["remotive", "error"],
      ["remoteok", "ok"],
    ]);
    const s = stateOf(t, "remotive");
    expect(s.lastDetail).toBe("TypeError");
    expect(s.consecutiveFailures).toBe(1);
    for (const call of errors.mock.calls) expect(String(call.join(" "))).not.toContain("token");
  });
});

describe("nothing is fetched without search terms", () => {
  test("search off: no connector is called", async () => {
    const c = connector("remoteok", ok([listing()]));
    const t = setup({ search: { enabled: false, webSearch: { ...DEFAULT_SETTINGS.search.webSearch, enabled: true } }, connectors: [c] });
    const summary = await run(t);
    expect(c.calls).toBe(0);
    expect(t.webSearch.plans).toEqual([]);
    expect(summary).toEqual({ sources: [], admittedJobIds: [] });
  });

  test("no roles: no connector is called and each source shows no_search_terms", async () => {
    const c = connector("remoteok", ok([listing()]));
    const t = setup({ search: { roles: [] }, connectors: [c] });
    const summary = await run(t);
    expect(c.calls).toBe(0);
    expect(summary.sources.map((s) => [s.id, s.status])).toEqual([["remoteok", "no_search_terms"]]);
    expect(t.searchRepo.sourceState("remoteok")?.lastStatus).toBe("no_search_terms");
    expect(t.searchRepo.sourceState("remoteok")?.nextRunAt).toBeNull();
  });
});

describe("admission", () => {
  test("admission waits for a running pipeline job", async () => {
    const t = setup();
    let release: () => void = () => undefined;
    t.ai.block = new Promise<void>((resolve) => {
      release = resolve;
    });
    const user = t.repo.insertJob({ sourceKind: "text", sourceText: "Someone else hiring", sourceUrl: null });
    const running = processJob(user.id, { kind: "text", text: "Someone else hiring", url: null }, t.deps.pipeline);
    await new Promise((resolve) => setTimeout(resolve, 10));

    let admitted = false;
    const admission = admitListing(listing({ company: "Other" }), t.deps).then((r) => {
      admitted = true;
      return r;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(admitted).toBe(false);
    expect(t.repo.list()).toHaveLength(1);

    t.ai.block = null;
    release();
    await running;
    const result = await admission;
    expect(admitted).toBe(true);
    expect("jobId" in result).toBe(true);
  });

  test("admitListing sets the hit's status and job id together", async () => {
    const t = setup();
    const result = await admitListing(listing(), t.deps);
    if (!("jobId" in result)) throw new Error("expected admission");
    const hit = t.searchRepo.hitForJob(result.jobId);
    expect(hit).toMatchObject({ status: "admitted", jobId: result.jobId, reason: null });
    expect(t.searchRepo.countSince("admitted", new Date(Date.now() - MIN).toISOString())).toBe(1);
    const job = t.repo.get(result.jobId);
    expect(job?.origin).toBe("search");
    expect(job?.sourceText).toContain("Job title: React Developer");
  });
});

describe("web search", () => {
  const find = (n: number): WebFind => ({
    url: `https://careers.acme.example/jobs/${n}`,
    title: "React Developer",
    company: `Acme ${n}`,
  });

  test("web search finds are read and admitted; the daily search budget is respected across two runs", async () => {
    const t = setup({
      search: { webSearch: { enabled: true, maxSearchesPerDay: 4, generalSearchesPerRun: 3 } },
    });
    t.webSearch.finds = [find(1)];
    t.ai.triageResult = triage({ company: "Acme 1" });

    const first = await run(t);
    expect(t.webSearch.plans).toEqual([{ general: { maxUses: 3 }, companies: [] }]);
    expect(t.readPage).toHaveBeenCalledWith("https://careers.acme.example/jobs/1");
    expect(first.admittedJobIds).toHaveLength(1);
    expect(first.sources).toEqual([
      expect.objectContaining({ id: "websearch", status: "ok", found: 1, admitted: 1 }),
    ]);
    const job = t.repo.get(first.admittedJobIds[0] ?? 0);
    expect(job?.origin).toBe("search");
    expect(job?.state).toBe("practiced");

    // Same day: only what is left of the budget is planned, and the found page is not admitted twice.
    const ws = t.searchRepo.sourceState("websearch");
    if (!ws) throw new Error("no websearch state");
    expect(Date.parse(ws.nextRunAt ?? "") - t.state.clock.getTime()).toBe(DAY);
    t.searchRepo.saveSourceState({ ...ws, nextRunAt: null });
    t.webSearch.finds = [find(1)];
    const second = await run(t);
    expect(t.webSearch.plans[1]).toEqual({ general: { maxUses: 1 }, companies: [] });
    expect(second.admittedJobIds).toEqual([]);

    // Budget used up: no request at all.
    t.searchRepo.saveSourceState({ ...ws, nextRunAt: null });
    await run(t);
    expect(t.webSearch.plans).toHaveLength(2);
  });

  test("web search is skipped when off or not due", async () => {
    const t = setup();
    await run(t);
    expect(t.webSearch.plans).toEqual([]);
  });

  test("a web search failure is recorded by class only and backs off", async () => {
    const t = setup({ search: { webSearch: { enabled: true, maxSearchesPerDay: 10, generalSearchesPerRun: 3 } } });
    t.webSearch.error = new SetupRequiredError("Add an API key on the setup page first.");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const summary = await run(t);
    errors.mockRestore();
    expect(summary.sources).toEqual([expect.objectContaining({ id: "websearch", status: "error" })]);
    const s = t.searchRepo.sourceState("websearch");
    expect(s?.lastDetail).toBe("setup_required");
    expect(s?.consecutiveFailures).toBe(1);
  });

  test("searches billed before a failure still count toward today's budget", async () => {
    const t = setup({ search: { webSearch: { enabled: true, maxSearchesPerDay: 10, generalSearchesPerRun: 3 } } });
    t.webSearch.error = new WebSearchError(new Error("boom"), 2);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await run(t);
    errors.mockRestore();
    const c = t.state.clock;
    const day = `${c.getFullYear()}-${String(c.getMonth() + 1).padStart(2, "0")}-${String(c.getDate()).padStart(2, "0")}`;
    expect(t.searchRepo.meta(`websearch_used:${day}`)).toBe("2");
  });
});

describe("a run whose listing loop did not finish", () => {
  const FEED = "https://remoteok.com/api";

  function threeListings(): Listing[] {
    return [1, 2, 3].map((n) =>
      listing({ externalId: `ro-${n}`, url: `https://remoteok.com/remote-jobs/ro-${n}`, company: `Acme ${n}` }),
    );
  }

  /** A feed with an ETag: once validators are stored, the next conditional GET answers 304. */
  function etagFeed(t: ReturnType<typeof setup>): void {
    t.deps.http = {
      get: async (url, opts) => {
        if (opts?.conditional === true && t.searchRepo.validators(url)?.etag) return { kind: "not_modified" };
        if (opts?.conditional === true) t.searchRepo.saveValidators(url, { etag: '"v1"', lastModified: null });
        return { kind: "ok", status: 200, url, text: "[]", headers: { get: () => null } };
      },
      postJson: async () => {
        throw new Error("not used");
      },
    };
  }

  function feedConnector(): FakeConnector {
    return connector("remoteok", async (ctx) => {
      const got = await ctx.http.get(FEED, { conditional: true });
      if (got.kind === "not_modified") return { status: "not_modified", listings: [] };
      return ok(threeListings());
    });
  }

  function failSecondInsert(t: ReturnType<typeof setup>, error: () => Error) {
    const real = t.repo.insertJob.bind(t.repo);
    let calls = 0;
    return vi.spyOn(t.repo, "insertJob").mockImplementation((input) => {
      calls += 1;
      if (calls === 2) throw error();
      return real(input);
    });
  }

  test("shutdown during admission forgets the source's validators, so the rest is admitted on the next run", async () => {
    const t = setup({ connectors: [feedConnector()] });
    etagFeed(t);
    t.ai.triageResult = triage({ company: "Acme 1" });
    const spy = failSecondInsert(t, () => new PipelineClosedError());

    const first = await run(t);
    expect(first.admittedJobIds).toHaveLength(1);
    expect(t.searchRepo.validators(FEED)).toEqual({ etag: null, lastModified: null });

    spy.mockRestore();
    advance(t, 2 * DAY);
    const second = await run(t);
    expect(second.admittedJobIds).toHaveLength(2);
    const admitted = t.searchRepo
      .recentHits(10)
      .filter((h) => h.status === "admitted")
      .map((h) => h.externalId)
      .sort();
    expect(admitted).toEqual(["ro-1", "ro-2", "ro-3"]);
  });

  test("a recording error part way through forgets the validators too", async () => {
    const t = setup({ connectors: [feedConnector()] });
    etagFeed(t);
    t.ai.triageResult = triage({ company: "Acme 1" });
    const spy = failSecondInsert(t, () => new TypeError("disk full"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const first = await run(t);
    errors.mockRestore();
    expect(first.sources[0]).toMatchObject({ status: "error" });
    expect(t.searchRepo.validators(FEED)).toEqual({ etag: null, lastModified: null });

    spy.mockRestore();
    advance(t, 2 * DAY);
    const second = await run(t);
    expect(second.admittedJobIds).toHaveLength(2);
  });

  test("a run that finished keeps its validators", async () => {
    const t = setup({ connectors: [feedConnector()] });
    etagFeed(t);
    await run(t);
    expect(t.searchRepo.validators(FEED)).toEqual({ etag: '"v1"', lastModified: null });
  });
});

describe("admission writes", () => {
  test("a fresh listing's hit is written once, with its job id", async () => {
    const t = setup({ connectors: [connector("remoteok", ok([listing()]))] });
    const updates = vi.spyOn(t.searchRepo, "updateHit");
    const summary = await run(t);
    expect(summary.admittedJobIds).toHaveLength(1);
    expect(updates).not.toHaveBeenCalled();
    expect(t.searchRepo.hitForJob(summary.admittedJobIds[0] ?? 0)).toMatchObject({ status: "admitted" });
  });

  test("when the hit cannot be written the job row is rolled back, and the listing is admitted next run", async () => {
    const t = setup({ connectors: [connector("remoteok", ok([listing()]))] });
    const spy = vi.spyOn(t.searchRepo, "recordHit").mockImplementationOnce(() => {
      throw new TypeError("disk full");
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const first = await run(t);
    errors.mockRestore();
    expect(first.admittedJobIds).toEqual([]);
    expect(t.repo.list()).toEqual([]);

    spy.mockRestore();
    advance(t, 2 * DAY);
    const second = await run(t);
    expect(second.admittedJobIds).toHaveLength(1);
    expect(t.repo.list()).toHaveLength(1);
  });
});

describe("a bad deferred listing", () => {
  test("is marked failed and does not stop this run or later runs", async () => {
    const listings = [1, 2].map((n) =>
      listing({ externalId: `ro-${n}`, url: `https://remoteok.com/remote-jobs/ro-${n}`, company: `Acme ${n}` }),
    );
    const c = connector("remoteok", (_ctx, call) => ok(call === 1 ? listings : []));
    const t = setup({ search: { maxNewJobsPerRun: 1 }, connectors: [c] });
    t.ai.triageResult = triage({ company: "Acme 1" });
    await run(t);
    expect(t.searchRepo.deferredHits(10).map((h) => h.externalId)).toEqual(["ro-2"]);

    // Admitting the deferred listing throws something unexpected (not a shutdown).
    const spy = vi.spyOn(t.repo, "insertJob").mockImplementation(() => {
      throw new TypeError("disk full");
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    advance(t, 2 * DAY);
    const second = await run(t);
    errors.mockRestore();
    spy.mockRestore();
    expect(c.calls).toBe(2);
    expect(second.sources.map((s) => s.id)).toEqual(["remoteok"]);
    expect(t.searchRepo.deferredHits(10)).toEqual([]);
    expect(t.searchRepo.recentHits(10).find((h) => h.externalId === "ro-2")).toMatchObject({ status: "failed" });
  });
});
