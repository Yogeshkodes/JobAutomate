import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ClaudeCodeError, ClaudeCodeLoginTypeError, SubscriptionLimitError } from "../src/ai/claudeCode/errors.js";
import { createClaudeCodeRunner, type ClaudeCodeResult, type ClaudeCodeRunner } from "../src/ai/claudeCode/run.js";
import { LOGIN_GATE_OFF } from "./helpers/fakeClaudeCodeRunner.js";
import type { ClaudeClient } from "../src/ai/keyPool.js";
import { SetupRequiredError, type Triage } from "../src/ai/types.js";
import type { Secrets } from "../src/config/secrets.js";
import { DEFAULT_SETTINGS, type Settings } from "../src/config/settings.js";
import type { JobInput } from "../src/intake/intake.js";
import { emptyProfile } from "../src/profile/schema.js";
import type { SearchTerms } from "../src/search/terms.js";
import { WebSearchError } from "../src/search/webSearch.js";
import { createLimitNotice, createLiveFactories, createServices } from "../src/wiring.js";

const secrets: Secrets = {
  anthropicApiKey: "sk-ant-test",
  gmailAddress: "me@gmail.com",
  gmailAppPassword: "abcd efgh ijkl mnop",
};
const { anthropicApiKey: _main, ...noKeys } = secrets;

const input: JobInput = { kind: "text", text: "Hiring an engineer", url: null };
const triage: Triage = {
  company: "Acme",
  role: "Engineer",
  location: null,
  isRemote: false,
  contactEmails: [],
  applyUrls: [],
  requirements: [],
  fitScore: 70,
  fitReason: "",
  resumeId: null,
  postText: "Hiring an engineer",
};
const terms: SearchTerms = {
  roles: ["Engineer"],
  skills: [],
  locations: [],
  regions: [],
  remoteOnly: false,
  maxAgeDays: 14,
  excludeKeywords: [],
  country: "",
};
const plan = { general: { maxUses: 1 }, companies: [] };

function settingsWith(ai: Partial<Settings["ai"]>): Settings {
  return { ...DEFAULT_SETTINGS, ai: { ...DEFAULT_SETTINGS.ai, ...ai } };
}

function fakePool() {
  const parse = vi.fn().mockResolvedValue({ stop_reason: "end_turn", parsed_output: triage });
  const create = vi.fn().mockResolvedValue({
    stop_reason: "end_turn",
    content: [],
    usage: { server_tool_use: { web_search_requests: 0 } },
  });
  const client = { messages: { parse, create }, beta: { messages: { parse: vi.fn() } } } as unknown as ClaudeClient;
  const makePool = vi.fn((_keys: readonly string[]) => client);
  return { makePool, parse, create };
}

const okTriage: ClaudeCodeResult = {
  structuredOutput: triage,
  text: "",
  toolResultUrls: [],
  webSearchCalls: 0,
  refused: false,
};
const okSearch: ClaudeCodeResult = {
  structuredOutput: undefined,
  text: "JOB https://acme.example/jobs/1 | Acme | Engineer",
  toolResultUrls: ["https://acme.example/jobs/1"],
  webSearchCalls: 1,
  refused: false,
};

/** A runner whose next answers are queued; a SubscriptionLimitError answer starts a limited period. */
function fakeRunner(...answers: (ClaudeCodeResult | Error)[]) {
  let limited: Date | null = null;
  const run = vi.fn<ClaudeCodeRunner["run"]>(async () => {
    if (limited) throw new SubscriptionLimitError(limited);
    const next = answers.shift() ?? okTriage;
    if (next instanceof SubscriptionLimitError) limited = next.resetAt;
    if (next instanceof Error) throw next;
    return next;
  });
  const runner: ClaudeCodeRunner = { run, close: async () => {}, limitedUntil: () => limited, setLoginBlock: () => {}, ...LOGIN_GATE_OFF };
  return { runner, run, endLimit: () => (limited = null) };
}

const limitError = () => new SubscriptionLimitError(new Date(Date.now() + 3_600_000));

describe("subscription mode routing", () => {
  test("backup on: an api-key login refusal is never moved to the pool and never counts as a limit", async () => {
    const pool = fakePool();
    const { runner, run } = fakeRunner(new ClaudeCodeLoginTypeError(), new ClaudeCodeLoginTypeError());
    const settings = settingsWith({ mode: "subscription", useApiKeysWhenLimited: true });
    const services = createServices(secrets, emptyProfile, () => settings, createLiveFactories(pool.makePool, { runner }));

    await expect(services.ai.triage(input, emptyProfile())).rejects.toBeInstanceOf(ClaudeCodeLoginTypeError);
    const searchErr = await services.searchAi.findJobs(plan, terms).catch((err: unknown) => err);
    expect(searchErr).not.toBeInstanceOf(SubscriptionLimitError);
    expect((searchErr as Error).cause).not.toBeInstanceOf(SubscriptionLimitError);

    expect(run).toHaveBeenCalledTimes(2);
    expect(runner.limitedUntil()).toBeNull();
    expect(pool.parse).not.toHaveBeenCalled();
    expect(pool.create).not.toHaveBeenCalled();
  });

  test("subscription mode never calls the pool when backup is off", async () => {
    const pool = fakePool();
    const { runner, run } = fakeRunner(limitError());
    const settings = settingsWith({ mode: "subscription", useApiKeysWhenLimited: false });
    const services = createServices(secrets, emptyProfile, () => settings, createLiveFactories(pool.makePool, { runner }));

    await expect(services.ai.triage(input, emptyProfile())).rejects.toBeInstanceOf(SubscriptionLimitError);
    await expect(services.ai.triage(input, emptyProfile())).rejects.toBeInstanceOf(SubscriptionLimitError);
    const searchErr = await services.searchAi.findJobs(plan, terms).catch((err: unknown) => err);
    expect(searchErr).toBeInstanceOf(WebSearchError);
    expect((searchErr as Error).cause).toBeInstanceOf(SubscriptionLimitError);

    expect(run).toHaveBeenCalledTimes(3);
    expect(pool.parse).not.toHaveBeenCalled();
    expect(pool.create).not.toHaveBeenCalled();
  });

  test("backup on: a limit moves that call to the pool once; while limited, later calls skip the runner", async () => {
    const pool = fakePool();
    const { runner, run, endLimit } = fakeRunner(limitError());
    const settings = settingsWith({ mode: "subscription", useApiKeysWhenLimited: true });
    const services = createServices(secrets, emptyProfile, () => settings, createLiveFactories(pool.makePool, { runner }));

    await expect(services.ai.triage(input, emptyProfile())).resolves.toMatchObject({ company: "Acme" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(pool.parse).toHaveBeenCalledTimes(1);

    await services.ai.triage(input, emptyProfile());
    await services.searchAi.findJobs(plan, terms);
    expect(run).toHaveBeenCalledTimes(1);
    expect(pool.parse).toHaveBeenCalledTimes(2);
    expect(pool.create).toHaveBeenCalledTimes(1);

    endLimit();
    await services.ai.triage(input, emptyProfile());
    expect(run).toHaveBeenCalledTimes(2);
    expect(pool.parse).toHaveBeenCalledTimes(2);
  });

  test("backup on: a web search limit is not replayed in the same call; the next search goes to the pool", async () => {
    const pool = fakePool();
    const { runner, run } = fakeRunner(limitError());
    const settings = settingsWith({ mode: "subscription", useApiKeysWhenLimited: true });
    const services = createServices(secrets, emptyProfile, () => settings, createLiveFactories(pool.makePool, { runner }));

    const err = await services.searchAi.findJobs(plan, terms).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WebSearchError);
    expect((err as Error).cause).toBeInstanceOf(SubscriptionLimitError);
    expect(pool.create).not.toHaveBeenCalled();

    await services.searchAi.findJobs(plan, terms);
    expect(run).toHaveBeenCalledTimes(1);
    expect(pool.create).toHaveBeenCalledTimes(1);
  });

  test("backup on: a ClaudeCodeError is not retried on the pool", async () => {
    const pool = fakePool();
    const { runner } = fakeRunner(new ClaudeCodeError("timeout"), new ClaudeCodeError("crash"));
    const settings = settingsWith({ mode: "subscription", useApiKeysWhenLimited: true });
    const services = createServices(secrets, emptyProfile, () => settings, createLiveFactories(pool.makePool, { runner }));

    await expect(services.ai.triage(input, emptyProfile())).rejects.toBeInstanceOf(ClaudeCodeError);
    const searchErr = await services.searchAi.findJobs(plan, terms).catch((e: unknown) => e);
    expect(searchErr).toBeInstanceOf(WebSearchError);
    expect((searchErr as Error).cause).toBeInstanceOf(ClaudeCodeError);
    expect(pool.parse).not.toHaveBeenCalled();
    expect(pool.create).not.toHaveBeenCalled();
  });

  test("backup on with no API keys saved: the limit is reported, nothing is called on a pool", async () => {
    const pool = fakePool();
    const { runner } = fakeRunner(limitError());
    const settings = settingsWith({ mode: "subscription", useApiKeysWhenLimited: true });
    const services = createServices(noKeys, emptyProfile, () => settings, createLiveFactories(pool.makePool, { runner }));

    await expect(services.ai.triage(input, emptyProfile())).rejects.toBeInstanceOf(SubscriptionLimitError);
    await expect(services.ai.triage(input, emptyProfile())).rejects.toBeInstanceOf(SubscriptionLimitError);
    expect(pool.makePool).not.toHaveBeenCalled();
  });

  test("switching mode in settings applies on the next call without new secrets", async () => {
    const pool = fakePool();
    const { runner, run } = fakeRunner(okTriage, okSearch);
    let settings = settingsWith({ mode: "api" });
    const factories = createLiveFactories(pool.makePool, { runner });
    const makeAi = vi.spyOn(factories, "makeAi");
    const services = createServices(secrets, emptyProfile, () => settings, factories);

    await services.ai.triage(input, emptyProfile());
    await services.searchAi.findJobs(plan, terms);
    expect(pool.parse).toHaveBeenCalledTimes(1);
    expect(pool.create).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();

    settings = settingsWith({ mode: "subscription" });
    await services.ai.triage(input, emptyProfile());
    await expect(services.searchAi.findJobs(plan, terms)).resolves.toMatchObject({ searchesUsed: 1 });
    expect(run).toHaveBeenCalledTimes(2);
    expect(pool.parse).toHaveBeenCalledTimes(1);
    expect(pool.create).toHaveBeenCalledTimes(1);

    settings = settingsWith({ mode: "api" });
    await services.ai.triage(input, emptyProfile());
    expect(pool.parse).toHaveBeenCalledTimes(2);
    expect(makeAi).toHaveBeenCalledTimes(1);
  });

  test("subscription mode works with no API keys saved", async () => {
    const pool = fakePool();
    const { runner, run } = fakeRunner(okTriage, okSearch);
    const settings = settingsWith({ mode: "subscription" });
    const services = createServices(noKeys, emptyProfile, () => settings, createLiveFactories(pool.makePool, { runner }));

    await expect(services.ai.triage(input, emptyProfile())).resolves.toMatchObject({ company: "Acme" });
    await expect(services.searchAi.findJobs(plan, terms)).resolves.toEqual({
      finds: [{ url: "https://acme.example/jobs/1", title: "Engineer", company: "Acme" }],
      searchesUsed: 1,
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(pool.makePool).not.toHaveBeenCalled();
  });

  test("API mode with no API keys still refuses with 'Finish setup first'", async () => {
    const pool = fakePool();
    const { runner, run } = fakeRunner();
    const services = createServices(noKeys, emptyProfile, () => DEFAULT_SETTINGS, createLiveFactories(pool.makePool, { runner }));

    await expect(services.ai.triage(input, emptyProfile())).rejects.toBeInstanceOf(SetupRequiredError);
    await expect(services.searchAi.findJobs(plan, terms)).rejects.toBeInstanceOf(SetupRequiredError);
    expect(run).not.toHaveBeenCalled();
  });

  test("subscription mode without a runner refuses and never falls back to the API keys", async () => {
    const pool = fakePool();
    const settings = settingsWith({ mode: "subscription", useApiKeysWhenLimited: true });
    const services = createServices(secrets, emptyProfile, () => settings, createLiveFactories(pool.makePool));

    await expect(services.ai.triage(input, emptyProfile())).rejects.toThrow(/Claude Code/);
    await expect(services.searchAi.findJobs(plan, terms)).rejects.toThrow(/Claude Code/);
    expect(pool.parse).not.toHaveBeenCalled();
    expect(pool.create).not.toHaveBeenCalled();
  });
});

describe("the limit Telegram notice", () => {
  const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-claude.mjs");
  const viaNode = ((_file: string, args: readonly string[], options: object) =>
    spawn(process.execPath, [FAKE, ...args], options)) as unknown as typeof spawn;
  let tempRoot: string | undefined;
  let runner: ClaudeCodeRunner | undefined;

  afterEach(async () => {
    await runner?.close();
    runner = undefined;
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = undefined;
  });

  const call = {
    model: "claude-test",
    systemPrompt: "rules",
    content: [{ type: "text" as const, text: "hi" }],
    tools: "none" as const,
    priority: "ai" as const,
    timeoutMs: 15_000,
  };

  test("the limit Telegram text is sent once per limited period", async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "claude-notice-"));
    const workDir = join(tempRoot, "work");
    mkdirSync(workDir);
    writeFileSync(join(workDir, "scenario.txt"), "limit-no-reset");
    let clock = new Date(2026, 11, 10, 14, 5, 0, 0).getTime();
    const notice = createLimitNotice();
    runner = createClaudeCodeRunner({
      command: () => "claude",
      workDir,
      now: () => clock,
      spawnImpl: viaNode,
      onLimit: notice.onLimit,
    });
    const send = vi.fn(async (_text: string) => true);
    notice.setSend(send);

    await expect(runner.run(call)).rejects.toBeInstanceOf(SubscriptionLimitError);
    await expect(runner.run(call)).rejects.toBeInstanceOf(SubscriptionLimitError);
    expect(send.mock.calls).toEqual([
      [
        "Your Claude subscription limit is reached. Jobs that need Claude will fail until about 15:05; press Retry on them after that.",
      ],
    ]);

    clock += 2 * 3_600_000;
    await expect(runner.run(call)).rejects.toBeInstanceOf(SubscriptionLimitError);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0]).toContain("until about 17:05;");
  });

  test("a limit before Telegram is ready, or a failed send, is logged without a crash", async () => {
    const log = vi.fn();
    const notice = createLimitNotice(log);
    notice.onLimit(new Date(2026, 11, 10, 9, 0));
    expect(log).toHaveBeenCalledTimes(1);

    notice.setSend(async () => {
      throw new Error("network down: token 123:abc");
    });
    notice.onLimit(new Date(2026, 11, 10, 9, 0));
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2));
    expect(log.mock.calls[1]![0]).not.toContain("123:abc");
  });
});
