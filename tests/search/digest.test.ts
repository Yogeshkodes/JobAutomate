import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Triage } from "../../src/ai/types.js";
import { resolvePaths } from "../../src/config/paths.js";
import type { Secrets } from "../../src/config/secrets.js";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo, type JobRow, type JobState } from "../../src/db/jobs.js";
import type { FetchFn } from "../../src/intake/intake.js";
import type { PipelineDeps } from "../../src/pipeline/processJob.js";
import { buildDigest, digestDue, formatDigest, runDigestIfDue, type DigestData } from "../../src/search/digest.js";
import { SearchRepo } from "../../src/search/repo.js";
import type { Listing, SourceId } from "../../src/search/types.js";
import type { Bot } from "../../src/telegram/bot.js";
import type { Button, TelegramClient } from "../../src/telegram/client.js";
import type { TelegramNotifier } from "../../src/telegram/notifier.js";
import { createSearchRuntime, createTelegramRuntime } from "../../src/wiring.js";

const tmpDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function triage(company: string, role: string, fitScore: number): Triage {
  return {
    company,
    role,
    location: "Remote",
    isRemote: true,
    contactEmails: [],
    applyUrls: [],
    requirements: [],
    fitScore,
    fitReason: "Reason text",
    resumeId: null,
    postText: "Post text",
  };
}

let nextExternal = 1;
function listing(sourceLabel: string, source: SourceId = "himalayas"): Listing {
  const n = nextExternal++;
  return {
    source,
    sourceLabel,
    externalId: `ext-${n}`,
    url: `https://board.example/jobs/${n}`,
    applyUrl: null,
    company: "Co",
    title: "Title",
    location: null,
    remote: true,
    postedAt: null,
    text: "Listing text",
    applyPolicy: "any",
  };
}

function setup() {
  const db = openDb(":memory:");
  const repo = new JobRepo(db);
  const search = new SearchRepo(db);
  /** A found job in the given state, with its admitted hit. */
  const found = (
    o: { company?: string; role?: string; fit?: number; state?: JobState; reason?: string | null; via?: string; noTriage?: boolean } = {},
  ): JobRow => {
    const job = repo.insertJob({ sourceKind: "text", sourceText: "post", sourceUrl: null, origin: "search" });
    const hit = search.recordHit(listing(o.via ?? "Himalayas"), "admitted", null, `k${job.id}`);
    search.updateHit(hit.id, { jobId: job.id });
    if ((o.state ?? "sent") === "new") return job;
    return repo.update(job.id, {
      ...(o.noTriage ? {} : { triageJson: JSON.stringify(triage(o.company ?? "Acme", o.role ?? "React Developer", o.fit ?? 80)) }),
      state: o.state ?? "sent",
      reason: o.reason ?? null,
    });
  };
  return { db, repo, search, found };
}

const EPOCH = "1970-01-01T00:00:00.000Z";

function data(over: Partial<DigestData> = {}): DigestData {
  return { matches: [], dropped: {}, filteredBeforeAi: 0, problemSources: [], ...over };
}

describe("buildDigest", () => {
  test("collects matches, dropped reasons, filtered count and problem sources", () => {
    const s = setup();
    const a = s.found({ company: "Acme", role: "React Developer", fit: 82, state: "sent", via: "Himalayas" });
    const b = s.found({ company: "Beta", role: "Node Engineer", fit: 61, state: "needs_input", via: "Remote OK" });
    s.found({ company: "Low", role: "X", fit: 20, state: "dropped", reason: "low_fit: not a match" });
    s.found({ company: "Dup", role: "Y", fit: 90, state: "dropped", reason: "duplicate" });
    s.found({ company: "Below", role: "Z", fit: 59, state: "practiced" });
    s.found({ state: "new" });
    s.search.recordHit(listing("Jobicy", "jobicy"), "filtered", "too_old", "f1");
    s.search.recordHit(listing("Jobicy", "jobicy"), "filtered", "title_mismatch", "f2");
    s.search.saveSourceState({
      sourceId: "weworkremotely",
      lastRunAt: EPOCH,
      nextRunAt: null,
      lastStatus: "blocked",
      lastDetail: null,
      foundLastRun: 0,
      consecutiveFailures: 1,
    });
    s.search.saveSourceState({
      sourceId: "himalayas",
      lastRunAt: EPOCH,
      nextRunAt: null,
      lastStatus: "ok",
      lastDetail: null,
      foundLastRun: 3,
      consecutiveFailures: 0,
    });

    const d = buildDigest({ repo: s.repo, search: s.search, fitThreshold: 60 }, EPOCH);
    expect(d).not.toBeNull();
    expect(d?.matches).toEqual([
      { jobId: a.id, company: "Acme", role: "React Developer", fit: 82, state: "sent", via: "Himalayas" },
      { jobId: b.id, company: "Beta", role: "Node Engineer", fit: 61, state: "needs_input", via: "Remote OK" },
    ]);
    expect(d?.dropped).toEqual({ low_fit: 1, duplicate: 1 });
    expect(d?.filteredBeforeAi).toBe(2);
    expect(d?.problemSources).toEqual([{ label: "We Work Remotely", status: "blocked" }]);
  });

  test("is null when no found job finished triage, and ignores jobs the user shared", () => {
    const s = setup();
    s.found({ state: "new" });
    const shared = s.repo.insertJob({ sourceKind: "text", sourceText: "post", sourceUrl: null });
    s.repo.update(shared.id, { triageJson: JSON.stringify(triage("Shared", "Dev", 90)), state: "sent" });
    expect(buildDigest({ repo: s.repo, search: s.search, fitThreshold: 60 }, EPOCH)).toBeNull();
  });

  test("only looks at jobs that changed after the mark", () => {
    const s = setup();
    const old = s.found({ fit: 90 });
    expect(buildDigest({ repo: s.repo, search: s.search, fitThreshold: 60 }, old.updatedAt)).toBeNull();
  });
});

describe("formatDigest", () => {
  test("formatDigest lists matches by fit with via labels and job links", () => {
    const text = formatDigest(
      data({
        matches: [
          { jobId: 7, company: "Beta", role: "Node Engineer", fit: 61, state: "needs_input", via: "Remote OK" },
          { jobId: 3, company: "Acme", role: "React Developer", fit: 82, state: "sent", via: "Himalayas" },
        ],
      }),
    );
    const lines = text.split("\n");
    expect(lines[0]).toBe("New job matches (2)");
    expect(lines[1]).toBe("• Acme - React Developer (fit 82, via Himalayas) — sent /jobs/3");
    expect(lines[2]).toBe("• Beta - Node Engineer (fit 61, via Remote OK) — needs_input /jobs/7");
    expect(text).not.toMatch(/more on the Search page/);
    expect(text).not.toMatch(/Sources with problems/);
  });

  test('cuts at 15 with a "more" line and stays under 4000 chars', () => {
    const long = "L".repeat(500);
    const matches = Array.from({ length: 40 }, (_, i) => ({
      jobId: i + 1,
      company: `${long}${i}`,
      role: long,
      fit: 50 + i,
      state: "sent" as const,
      via: long,
    }));
    const text = formatDigest(
      data({
        matches,
        problemSources: Array.from({ length: 60 }, (_, i) => ({ label: `${long}${i}`, status: "error" as const })),
      }),
    );
    expect(text.length).toBeLessThanOrEqual(4000);
    expect(text.split("\n")[0]).toBe("New job matches (40)");
    const bullets = text.split("\n").filter((l) => l.startsWith("• "));
    expect(bullets).toHaveLength(15);
    // Highest fit first.
    expect(bullets[0]).toContain("fit 89");
    expect(bullets[0]).toContain("/jobs/40");
    expect(text).toContain("…and 25 more on the Search page");
  });

  test("shows dropped counts and problem sources", () => {
    const text = formatDigest(
      data({
        matches: [{ jobId: 1, company: "Acme", role: "Dev", fit: 70.4, state: "practiced", via: "Jobicy" }],
        dropped: { low_fit: 4, duplicate: 2 },
        filteredBeforeAi: 9,
        problemSources: [
          { label: "We Work Remotely", status: "blocked" },
          { label: "Remotive", status: "blocked_robots" },
        ],
      }),
    );
    expect(text).toContain("(fit 70, via Jobicy)");
    expect(text).toContain("Also looked at: 6 dropped (low fit 4, duplicate 2), 9 filtered before AI");
    expect(text).toContain("Sources with problems: We Work Remotely (blocked), Remotive (blocked by robots.txt)");
  });

  test("with no matches it still says what was looked at", () => {
    const text = formatDigest(data({ dropped: { low_fit: 3 }, filteredBeforeAi: 0 }));
    expect(text.split("\n")[0]).toBe("New job matches (0)");
    expect(text).toContain("Also looked at: 3 dropped (low fit 3), 0 filtered before AI");
  });
});

describe("digestDue", () => {
  const on = { enabled: true, hour: 19 };
  const local = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);

  test("digestDue is false before the hour and after today's send, true otherwise", () => {
    expect(digestDue(local(7, 18, 59), on, null)).toBe(false);
    expect(digestDue(local(7, 19, 0), on, null)).toBe(true);
    expect(digestDue(local(7, 23, 30), on, local(6, 19, 5).toISOString())).toBe(true);
    expect(digestDue(local(7, 20, 0), on, local(7, 19, 5).toISOString())).toBe(false);
    expect(digestDue(local(8, 19, 0), on, local(7, 19, 5).toISOString())).toBe(true);
    expect(digestDue(local(8, 9, 0), on, local(7, 19, 5).toISOString())).toBe(false);
    expect(digestDue(local(7, 20, 0), { enabled: false, hour: 19 }, null)).toBe(false);
    expect(digestDue(local(7, 0, 0), { enabled: true, hour: 0 }, null)).toBe(true);
  });

  test("an unreadable last-sent mark counts as never sent", () => {
    expect(digestDue(local(7, 20, 0), on, "not a date")).toBe(true);
  });
});

describe("runDigestIfDue", () => {
  const local = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);

  function run(s: ReturnType<typeof setup>, clock: { now: Date }, send: (text: string) => Promise<boolean>, settings?: Settings) {
    return runDigestIfDue({
      repo: s.repo,
      search: s.search,
      getSettings: () => settings ?? DEFAULT_SETTINGS,
      send,
      now: () => clock.now,
    });
  }

  test("runDigestIfDue sends once a day", async () => {
    const s = setup();
    const job = s.found({ company: "Acme", role: "React Developer", fit: 82, via: "Himalayas" });
    const sent: string[] = [];
    const send = async (text: string) => {
      sent.push(text);
      return true;
    };
    const clock = { now: local(7, 18, 0) };

    expect(await run(s, clock, send)).toBe("not_due");
    clock.now = local(7, 19, 10);
    expect(await run(s, clock, send)).toBe("sent");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`/jobs/${job.id}`);
    expect(s.search.meta("digest_sent_at")).toBe(clock.now.toISOString());

    clock.now = local(7, 22, 0);
    expect(await run(s, clock, send)).toBe("not_due");

    // The next evening, nothing changed since: no message, and the day stays open for a later find.
    clock.now = local(8, 19, 0);
    expect(await run(s, clock, send)).toBe("nothing_new");
    expect(sent).toHaveLength(1);

    // A new found job finishes triage: the next day's digest has it, and only it.
    // updated_at has millisecond resolution: keep the new job's write clear of the mark.
    await new Promise((r) => setTimeout(r, 5));
    const later = s.found({ company: "Later", role: "Vue Developer", fit: 75 });
    clock.now = local(8, 19, 5);
    expect(await run(s, clock, send)).toBe("sent");
    expect(sent).toHaveLength(2);
    const bullets = (sent[1] ?? "").split("\n").filter((l) => l.startsWith("• "));
    expect(bullets).toHaveLength(1);
    expect(bullets[0]).toMatch(new RegExp(`/jobs/${later.id}$`));
    expect(sent[1]).toContain("New job matches (1)");
  });

  test("no Telegram → no_telegram and nothing is marked sent", async () => {
    const s = setup();
    s.found({ fit: 82 });
    const send = vi.fn(async () => false);
    const clock = { now: local(7, 19, 30) };
    expect(await run(s, clock, send)).toBe("no_telegram");
    expect(send).toHaveBeenCalledTimes(1);
    expect(s.search.meta("digest_sent_at")).toBeNull();
    expect(s.search.meta("digest_since")).toBeNull();

    // Telegram is set up later the same evening: the digest goes out then.
    send.mockImplementation(async () => true);
    clock.now = local(7, 21, 0);
    expect(await run(s, clock, send)).toBe("sent");
  });

  test("no found jobs → nothing_new", async () => {
    const s = setup();
    const send = vi.fn(async () => true);
    expect(await run(s, { now: local(7, 19, 30) }, send)).toBe("nothing_new");
    expect(send).not.toHaveBeenCalled();
    expect(s.search.meta("digest_sent_at")).toBeNull();
  });

  test("a digest switched off sends nothing", async () => {
    const s = setup();
    s.found({ fit: 82 });
    const send = vi.fn(async () => true);
    const settings: Settings = { ...DEFAULT_SETTINGS, search: { ...DEFAULT_SETTINGS.search, digest: { enabled: false, hour: 19 } } };
    expect(await run(s, { now: local(7, 20, 0) }, send, settings)).toBe("not_due");
    expect(send).not.toHaveBeenCalled();
  });

  test("a send that throws marks nothing and passes the error on", async () => {
    const s = setup();
    s.found({ fit: 82 });
    const send = vi.fn(async (): Promise<boolean> => {
      throw new Error("network down");
    });
    await expect(run(s, { now: local(7, 19, 30) }, send)).rejects.toThrow("network down");
    expect(s.search.meta("digest_sent_at")).toBeNull();
  });

  test("uses the fit threshold from the settings", async () => {
    const s = setup();
    s.found({ company: "Acme", fit: 70 });
    const sent: string[] = [];
    const settings: Settings = { ...DEFAULT_SETTINGS, fitThreshold: 75 };
    await run(
      s,
      { now: local(7, 19, 30) },
      async (t) => {
        sent.push(t);
        return true;
      },
      settings,
    );
    expect(sent[0]).toContain("New job matches (0)");
  });

  test("problem sources list only sources the settings still use, by their labels", async () => {
    const s = setup();
    s.found({ fit: 82 });
    const state = (sourceId: SourceId) => ({
      sourceId,
      lastRunAt: EPOCH,
      nextRunAt: null,
      lastStatus: "error" as const,
      lastDetail: null,
      foundLastRun: 0,
      consecutiveFailures: 2,
    });
    s.search.saveSourceState(state("greenhouse:acme"));
    s.search.saveSourceState(state("lever:gone"));
    s.search.saveSourceState(state("arbeitnow"));
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      search: {
        ...DEFAULT_SETTINGS.search,
        sources: { ...DEFAULT_SETTINGS.search.sources, arbeitnow: false },
        boards: [{ kind: "greenhouse", id: "acme", label: "Acme Careers", enabled: true }],
      },
    };
    const sent: string[] = [];
    await run(
      s,
      { now: local(7, 19, 30) },
      async (t) => {
        sent.push(t);
        return true;
      },
      settings,
    );
    expect(sent[0]).toContain("Sources with problems: Acme Careers (error)");
    expect(sent[0]).not.toContain("gone");
    expect(sent[0]).not.toContain("Arbeitnow");
  });
});

describe("createSearchRuntime: the digest after a tick", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("a timer tick sends the due digest once through sendDigest", async () => {
    const s = setup();
    const job = s.found({ company: "Acme", fit: 82 });
    const pipeline = {
      repo: s.repo,
      getSettings: () => DEFAULT_SETTINGS,
      openPage: async () => {
        throw new Error("no browser here");
      },
    } as unknown as PipelineDeps;
    const sendDigest = vi.fn(async (_text: string) => true);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const runtime = createSearchRuntime({
      pipeline,
      db: s.db,
      searchAi: { findJobs: async () => ({ finds: [], searchesUsed: 0 }) },
      fetchImpl: async () => {
        throw new Error("no network in tests");
      },
      now: () => new Date(2026, 11, 7, 19, 30),
      sendDigest,
    });
    runtime.scheduler.start();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(sendDigest).toHaveBeenCalledTimes(1);
    expect(sendDigest.mock.calls[0]?.[0]).toContain(`/jobs/${job.id}`);
    // The next tick, the same evening: already sent today.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(sendDigest).toHaveBeenCalledTimes(1);
    await runtime.scheduler.stop();
  });
});

describe("TelegramRuntime.sendText", () => {
  const SECRETS: Secrets = { anthropicApiKey: "sk-ant-test", gmailAddress: "me@gmail.com", gmailAppPassword: "abcd efgh ijkl mnop" };

  function runtimeWith(secrets: Secrets | null) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-digest-"));
    tmpDirs.push(dataDir);
    const sent: { chatId: number; text: string; buttons?: Button[][] }[] = [];
    const client = {
      sendMessage: vi.fn(async (chatId: number, text: string) => {
        sent.push({ chatId, text });
        return { messageId: 1 };
      }),
    } as unknown as TelegramClient;
    const bot: Bot = { pollOnce: async () => undefined, run: (signal) => new Promise((r) => signal.addEventListener("abort", () => r())) };
    const notifier: TelegramNotifier = {
      onStateChange: async () => undefined,
      sweep: async () => undefined,
      handleReply: async () => undefined,
      handleCallback: async () => undefined,
    };
    const runtime = createTelegramRuntime({
      paths: resolvePaths(dataDir),
      pipeline: {} as PipelineDeps,
      fetchFn: (async () => ({ ok: true, status: 200, text: async () => "" })) as FetchFn,
      getSecrets: () => secrets,
      saveSecrets: () => undefined,
      makeClient: () => client,
      makeBot: () => bot,
      makeNotifier: () => notifier,
    });
    return { runtime, sent };
  }

  test("sends plain text to the bound chat", async () => {
    const t = runtimeWith({ ...SECRETS, telegramBotToken: "1:abc", telegramChatId: 99 });
    t.runtime.onSecretsChanged({ ...SECRETS, telegramBotToken: "1:abc", telegramChatId: 99 });
    await new Promise((r) => setTimeout(r, 0));
    expect(await t.runtime.sendText("hello")).toBe(true);
    expect(t.sent).toEqual([{ chatId: 99, text: "hello" }]);
    await t.runtime.stop();
  });

  test("is false and sends nothing without a client or without a bound chat", async () => {
    const none = runtimeWith(SECRETS);
    expect(await none.runtime.sendText("hello")).toBe(false);
    expect(none.sent).toEqual([]);
    await none.runtime.stop();

    const unpaired = runtimeWith({ ...SECRETS, telegramBotToken: "1:abc" });
    unpaired.runtime.onSecretsChanged({ ...SECRETS, telegramBotToken: "1:abc" });
    await new Promise((r) => setTimeout(r, 0));
    expect(await unpaired.runtime.sendText("hello")).toBe(false);
    expect(unpaired.sent).toEqual([]);
    await unpaired.runtime.stop();
  });
});

describe("a job is listed in one sent digest only", () => {
  const local = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);

  test("a job that changes state after it was listed is not listed again", async () => {
    const s = setup();
    const job = s.found({ company: "Acme", role: "React Developer", fit: 82, state: "ready", reason: "daily_cap" });
    const sent: string[] = [];
    const deps = (now: Date) => ({
      repo: s.repo,
      search: s.search,
      getSettings: () => DEFAULT_SETTINGS,
      send: async (text: string) => {
        sent.push(text);
        return true;
      },
      now: () => now,
    });

    expect(await runDigestIfDue(deps(local(7, 19, 30)))).toBe("sent");
    expect(sent[0]).toContain(`/jobs/${job.id}`);

    // The next day the parked job is sent: its updated_at moves past the mark, but it was already listed.
    await new Promise((r) => setTimeout(r, 5));
    s.repo.update(job.id, { state: "sent", reason: null });
    expect(await runDigestIfDue(deps(local(8, 19, 30)))).toBe("nothing_new");
    expect(sent).toHaveLength(1);

    // A new job next to it is listed alone.
    await new Promise((r) => setTimeout(r, 5));
    const other = s.found({ company: "Beta", role: "Vue Developer", fit: 75 });
    s.repo.update(job.id, { reason: "touched again" });
    expect(await runDigestIfDue(deps(local(9, 19, 30)))).toBe("sent");
    const bullets = (sent[1] ?? "").split("\n").filter((l) => l.startsWith("• "));
    expect(bullets).toHaveLength(1);
    expect(bullets[0]).toMatch(new RegExp(`/jobs/${other.id}$`));
    expect(sent[1]).toContain("New job matches (1)");
  });

  test("a digest Telegram did not take marks no job as listed", async () => {
    const s = setup();
    const job = s.found({ fit: 82 });
    const send = vi.fn(async (_text: string) => false);
    const deps = { repo: s.repo, search: s.search, getSettings: () => DEFAULT_SETTINGS, send, now: () => local(7, 19, 30) };
    expect(await runDigestIfDue(deps)).toBe("no_telegram");
    send.mockImplementation(async () => true);
    expect(await runDigestIfDue(deps)).toBe("sent");
    expect(send.mock.calls[1]?.[0]).toContain(`/jobs/${job.id}`);
  });
});
