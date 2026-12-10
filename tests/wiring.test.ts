import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { BrowserContext, Page } from "playwright";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MailReadError, type MailSource } from "../src/accounts/verification.js";
import { SetupRequiredError, type Ai } from "../src/ai/types.js";
import type { EmailSender } from "../src/apply/emailSender.js";
import type { Secrets } from "../src/config/secrets.js";
import { launchAppBrowser } from "../src/browser/browser.js";
import { resolvePaths } from "../src/config/paths.js";
import { DEFAULT_SETTINGS } from "../src/config/settings.js";
import type { JobRow } from "../src/db/jobs.js";
import type { FetchFn, JobInput } from "../src/intake/intake.js";
import type { PipelineDeps } from "../src/pipeline/processJob.js";
import { emptyProfile } from "../src/profile/schema.js";
import { createTelegramState } from "../src/telegram/state.js";
import type { Bot, BotDeps } from "../src/telegram/bot.js";
import type { TelegramClient } from "../src/telegram/client.js";
import type { NotifierDeps, TelegramNotifier } from "../src/telegram/notifier.js";
import type { ClaudeClient } from "../src/ai/keyPool.js";
import {
  DEFAULT_PORT,
  claudeApiKeys,
  createLiveFactories,
  SETUP_REQUIRED_MESSAGE,
  createAppBrowser,
  createFetchFn,
  createServices,
  createTelegramRuntime,
  parsePort,
  type ServiceFactories,
} from "../src/wiring.js";

const secrets: Secrets = {
  anthropicApiKey: "sk-ant-test",
  gmailAddress: "me@gmail.com",
  gmailAppPassword: "abcd efgh ijkl mnop",
};

const input: JobInput = { kind: "text", text: "Hiring an engineer", url: null };
const mail = {
  to: "hr@acme.com",
  subject: "Application",
  body: "Hello",
  attachment: { filename: "r.pdf", path: "/tmp/r.pdf" },
};

function fakeFactories() {
  const ai: Ai = {
    triage: vi.fn<Ai["triage"]>().mockRejectedValue(new Error("fake triage")),
    writeEmail: vi.fn<Ai["writeEmail"]>().mockRejectedValue(new Error("fake write")),
    answerFormFields: vi.fn<Ai["answerFormFields"]>().mockRejectedValue(new Error("fake form")),
  };
  const sender: EmailSender = { send: vi.fn<EmailSender["send"]>().mockResolvedValue({ messageId: "<id>" }) };
  const inbox: MailSource = { fetchSince: vi.fn<MailSource["fetchSince"]>().mockResolvedValue([]) };
  const factories: ServiceFactories = {
    makeAi: vi.fn<ServiceFactories["makeAi"]>(() => ai),
    makeSender: vi.fn<ServiceFactories["makeSender"]>(() => sender),
    makeMail: vi.fn<ServiceFactories["makeMail"]>(() => inbox),
  };
  return { ai, sender, inbox, factories };
}

describe("createServices", () => {
  test("before secrets exist, the AI and the sender refuse with 'Finish setup first'", async () => {
    const { factories } = fakeFactories();
    const services = createServices(null, emptyProfile, () => DEFAULT_SETTINGS, factories);

    await expect(services.ai.triage(input, emptyProfile())).rejects.toThrow(SETUP_REQUIRED_MESSAGE);
    await expect(services.ai.triage(input, emptyProfile())).rejects.toBeInstanceOf(SetupRequiredError);
    await expect(
      services.ai.writeEmail(
        {
          company: "",
          role: "",
          location: null,
          isRemote: false,
          contactEmails: [],
          applyUrls: [],
          requirements: [],
          fitScore: 0,
          fitReason: "",
          resumeId: null,
          postText: "",
        },
        emptyProfile(),
        "Main",
      ),
    ).rejects.toThrow(SETUP_REQUIRED_MESSAGE);
    await expect(services.sender.send(mail)).rejects.toThrow(SETUP_REQUIRED_MESSAGE);
    expect(factories.makeAi).not.toHaveBeenCalled();
    expect(factories.makeSender).not.toHaveBeenCalled();
  });

  test("saving secrets swaps in the real AI and sender without a restart", async () => {
    const { sender, factories } = fakeFactories();
    const services = createServices(null, () => ({ ...emptyProfile(), fullName: "Jane Doe" }), () => DEFAULT_SETTINGS, factories);

    services.onSecretsChanged(secrets);

    await expect(services.ai.triage(input, emptyProfile())).rejects.toThrow("fake triage");
    await expect(services.sender.send(mail)).resolves.toEqual({ messageId: "<id>" });
    expect(sender.send).toHaveBeenCalledWith(mail);
    expect(factories.makeAi).toHaveBeenCalledWith(secrets, expect.any(Function));
    expect(factories.makeSender).toHaveBeenCalledWith(secrets, "Jane Doe");
  });

  test("starts with the real services when secrets already exist", async () => {
    const { factories } = fakeFactories();
    const services = createServices(secrets, emptyProfile, () => DEFAULT_SETTINGS, factories);

    await expect(services.ai.triage(input, emptyProfile())).rejects.toThrow("fake triage");
  });

  test("rebuilding after a second save uses the newest secrets", () => {
    const { factories } = fakeFactories();
    const services = createServices(secrets, emptyProfile, () => DEFAULT_SETTINGS, factories);
    const next = { ...secrets, gmailAppPassword: "new password" };

    services.onSecretsChanged(next);

    expect(factories.makeSender).toHaveBeenLastCalledWith(next, "");
  });
});

describe("the Claude key pool in the live factories", () => {
  const triage = {
    company: "Acme",
    role: "Engineer",
    location: null,
    isRemote: false,
    contactEmails: [],
    applyUrls: [],
    requirements: [],
    fitScore: 70,
    fitReasons: [],
    resumeId: null,
    postText: "",
  };

  function fakeClaude() {
    const parse = vi.fn().mockResolvedValue({ stop_reason: "end_turn", parsed_output: triage });
    const create = vi.fn().mockResolvedValue({
      stop_reason: "end_turn",
      content: [],
      usage: { server_tool_use: { web_search_requests: 0 } },
    });
    const client = { messages: { parse, create }, beta: { messages: { parse: vi.fn() } } } as unknown as ClaudeClient;
    return { client, parse, create };
  }

  test("the AI and web search share one pool of the main and extra keys, rebuilt when the secrets change", async () => {
    const pools: { keys: string[]; fake: ReturnType<typeof fakeClaude> }[] = [];
    const factories = createLiveFactories((keys) => {
      const fake = fakeClaude();
      pools.push({ keys: [...keys], fake });
      return fake.client;
    });
    const services = createServices(null, emptyProfile, () => DEFAULT_SETTINGS, factories);
    expect(pools).toHaveLength(0);

    services.onSecretsChanged({ ...secrets, extraAnthropicApiKeys: ["sk-ant-two", "sk-ant-three"] });
    expect(pools.map((p) => p.keys)).toEqual([["sk-ant-test", "sk-ant-two", "sk-ant-three"]]);
    await services.ai.triage(input, emptyProfile());
    await services.searchAi.findJobs({ general: { maxUses: 1 }, companies: [] }, {
      roles: ["Engineer"],
      skills: [],
      locations: [],
      regions: [],
      remoteOnly: false,
      maxAgeDays: 14,
      excludeKeywords: [],
      country: "",
    });
    expect(pools[0]!.fake.parse).toHaveBeenCalledTimes(1);
    expect(pools[0]!.fake.create).toHaveBeenCalledTimes(1);

    services.onSecretsChanged(secrets);
    expect(pools.map((p) => p.keys)).toEqual([["sk-ant-test", "sk-ant-two", "sk-ant-three"], ["sk-ant-test"]]);
    await services.ai.triage(input, emptyProfile());
    expect(pools[1]!.fake.parse).toHaveBeenCalledTimes(1);
    expect(pools[0]!.fake.parse).toHaveBeenCalledTimes(1);
  });

  test("claudeApiKeys skips a missing main key", () => {
    const { anthropicApiKey: _main, ...noMain } = secrets;
    expect(claudeApiKeys({ ...noMain, extraAnthropicApiKeys: ["k2"] })).toEqual(["k2"]);
    expect(claudeApiKeys(noMain)).toEqual([]);
  });

  test("with no keys at all, the AI and web search refuse with 'Finish setup first' and no pool is built", async () => {
    const { anthropicApiKey: _main, ...noMain } = secrets;
    const makePool = vi.fn(() => fakeClaude().client);
    const factories = createLiveFactories(makePool);
    const services = createServices(noMain, emptyProfile, () => DEFAULT_SETTINGS, factories);

    await expect(services.ai.triage(input, emptyProfile())).rejects.toBeInstanceOf(SetupRequiredError);
    await expect(services.ai.triage(input, emptyProfile())).rejects.toThrow(SETUP_REQUIRED_MESSAGE);
    await expect(
      services.searchAi.findJobs({ general: { maxUses: 1 }, companies: [] }, {
        roles: [],
        skills: [],
        locations: [],
        regions: [],
        remoteOnly: false,
        maxAgeDays: 14,
        excludeKeywords: [],
        country: "",
      }),
    ).rejects.toBeInstanceOf(SetupRequiredError);
    expect(makePool).not.toHaveBeenCalled();
  });

  test("the default web search (no makeSearchAi factory) also refuses when there are no keys", async () => {
    const { anthropicApiKey: _main, ...noMain } = secrets;
    const { factories } = fakeFactories();
    const services = createServices(noMain, emptyProfile, () => DEFAULT_SETTINGS, factories);

    await expect(
      services.searchAi.findJobs({ general: { maxUses: 1 }, companies: [] }, {
        roles: [],
        skills: [],
        locations: [],
        regions: [],
        remoteOnly: false,
        maxAgeDays: 14,
        excludeKeywords: [],
        country: "",
      }),
    ).rejects.toThrow(SETUP_REQUIRED_MESSAGE);
  });

  test("claudeApiKeys lists the main key first, then the extras, without duplicates", () => {
    expect(claudeApiKeys(secrets)).toEqual(["sk-ant-test"]);
    expect(claudeApiKeys({ ...secrets, extraAnthropicApiKeys: ["sk-ant-b", "sk-ant-test", "sk-ant-b", "sk-ant-c"] })).toEqual([
      "sk-ant-test",
      "sk-ant-b",
      "sk-ant-c",
    ]);
  });
});

describe("createFetchFn", () => {
  test("never follows redirects and passes the abort signal through", async () => {
    const res = { ok: false, status: 302, text: async () => "" };
    const impl = vi.fn(async () => res);
    const signal = new AbortController().signal;

    await expect(createFetchFn(impl)("https://example.com/job", { signal })).resolves.toBe(res);

    expect(impl).toHaveBeenCalledWith("https://example.com/job", { redirect: "manual", signal });
  });

  test("works without a signal", async () => {
    const impl = vi.fn(async () => ({ ok: true, status: 200, text: async () => "hi" }));

    await createFetchFn(impl)("https://example.com/job");

    expect(impl).toHaveBeenCalledWith("https://example.com/job", { redirect: "manual" });
  });
});

describe("parsePort", () => {
  test("defaults to 4477 when unset or blank", () => {
    expect(parsePort(undefined)).toBe(DEFAULT_PORT);
    expect(parsePort("  ")).toBe(DEFAULT_PORT);
  });

  test("accepts a valid port", () => {
    expect(parsePort("5000")).toBe(5000);
  });

  test.each(["0", "65536", "abc", "-1", "12.5", "99999999"])("rejects %s", (raw) => {
    expect(() => parsePort(raw)).toThrow(/JOBAUTOMATE_PORT/);
  });
});

describe("inbox reader", () => {
  test("is never built without secrets, and reading refuses until they exist", async () => {
    const { factories } = fakeFactories();
    const services = createServices(null, emptyProfile, () => DEFAULT_SETTINGS, factories);

    await expect(services.mail.fetchSince(new Date())).rejects.toBeInstanceOf(MailReadError);
    expect(factories.makeMail).not.toHaveBeenCalled();
  });

  test("is built from the secrets at hand and rebuilt when they change", async () => {
    const { inbox, factories } = fakeFactories();
    const services = createServices(secrets, emptyProfile, () => DEFAULT_SETTINGS, factories);
    const since = new Date("2026-01-01T00:00:00Z");

    await services.mail.fetchSince(since, {});
    expect(factories.makeMail).toHaveBeenLastCalledWith(secrets);
    expect(inbox.fetchSince).toHaveBeenCalledWith(since, {});

    const next = { ...secrets, gmailAppPassword: "new password" };
    services.onSecretsChanged(next);
    await services.mail.fetchSince(since);
    expect(factories.makeMail).toHaveBeenLastCalledWith(next);
  });
});

type FakePage = { close: ReturnType<typeof vi.fn>; isClosed: () => boolean };

function fakeLauncher() {
  const pages: FakePage[] = [];
  const handlers: Record<string, () => void> = {};
  const context = {
    newPage: vi.fn(async () => {
      const page: FakePage = { close: vi.fn(async () => undefined), isClosed: () => false };
      pages.push(page);
      return page as unknown as Page;
    }),
    close: vi.fn(async () => undefined),
    on: vi.fn((event: string, handler: () => void) => {
      handlers[event] = handler;
    }),
  };
  const launch = vi.fn(async () => context as unknown as BrowserContext);
  return { launch, context, pages, handlers };
}

describe("createAppBrowser", () => {
  const paths = { browserProfileDir: "unused" } as never;

  test("launches nothing until the first page is asked for, then reuses one context", async () => {
    const { launch, context } = fakeLauncher();
    const browser = createAppBrowser(paths, () => DEFAULT_SETTINGS, launch);
    expect(launch).not.toHaveBeenCalled();

    const first = await browser.openPage();
    const second = await browser.openPage();

    expect(launch).toHaveBeenCalledTimes(1);
    expect(context.newPage).toHaveBeenCalledTimes(2);
    expect(first.page).not.toBe(second.page);
  });

  test("asks for headless or headed from the current settings at launch time", async () => {
    const { launch } = fakeLauncher();
    let settings = { ...DEFAULT_SETTINGS, browserHeadless: true };
    const browser = createAppBrowser(paths, () => settings, launch);
    settings = { ...settings, browserHeadless: false };

    await browser.openPage();

    expect(launch).toHaveBeenCalledWith(paths, expect.objectContaining({ browserHeadless: false }));
  });

  test("two page requests at once still launch one context", async () => {
    const { launch } = fakeLauncher();
    const browser = createAppBrowser(paths, () => DEFAULT_SETTINGS, launch);

    await Promise.all([browser.openPage(), browser.openPage()]);

    expect(launch).toHaveBeenCalledTimes(1);
  });

  test("a failed launch is not cached, so installing Chromium and retrying works", async () => {
    const { launch } = fakeLauncher();
    launch.mockRejectedValueOnce(new Error("Executable doesn't exist at C:\\secret\\chrome.exe"));
    const browser = createAppBrowser(paths, () => DEFAULT_SETTINGS, launch);

    await expect(browser.openPage()).rejects.toThrow();
    await expect(browser.openPage()).resolves.toBeDefined();
    expect(launch).toHaveBeenCalledTimes(2);
  });

  test("a page's close() closes that page only", async () => {
    const { context, pages } = fakeLauncher();
    const browser = createAppBrowser(paths, () => DEFAULT_SETTINGS, async () => context as unknown as BrowserContext);

    const opened = await browser.openPage();
    await opened.close();

    expect(pages[0]?.close).toHaveBeenCalledTimes(1);
    expect(context.close).not.toHaveBeenCalled();
  });

  test("close() shuts the context, and does nothing when no browser was ever started", async () => {
    const idle = fakeLauncher();
    await createAppBrowser(paths, () => DEFAULT_SETTINGS, idle.launch).close();
    expect(idle.launch).not.toHaveBeenCalled();

    const { launch, context } = fakeLauncher();
    const browser = createAppBrowser(paths, () => DEFAULT_SETTINGS, launch);
    await browser.openPage();
    await browser.close();
    await browser.close();

    expect(context.close).toHaveBeenCalledTimes(1);
    await expect(browser.openPage()).rejects.toThrow(/shut down/i);
  });

  test("when the user closes the browser window, the next job starts a fresh one", async () => {
    const { launch, handlers } = fakeLauncher();
    const browser = createAppBrowser(paths, () => DEFAULT_SETTINGS, launch);
    await browser.openPage();

    handlers["close"]?.();
    await browser.openPage();

    expect(launch).toHaveBeenCalledTimes(2);
  });
});

describe("launchAppBrowser (real Chromium, local server only)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  test("blocks service workers", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/sw.js") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end("self.addEventListener('fetch', () => {});");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>t</title>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-browser-"));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const context = await launchAppBrowser(resolvePaths(dataDir), { ...DEFAULT_SETTINGS, browserHeadless: true });
    cleanups.push(() => context.close());

    const page = await context.newPage();
    await page.goto(base + "/");
    // With service workers allowed, ready resolves at once. When blocked, it never does.
    const outcome = await page.evaluate(async () => {
      const sw = (navigator as unknown as {
        serviceWorker: { register(url: string): Promise<unknown>; ready: Promise<unknown> };
      }).serviceWorker;
      try {
        await sw.register("/sw.js");
        return await Promise.race([
          sw.ready.then(() => "ready"),
          new Promise<string>((resolve) => setTimeout(() => resolve("never-ready"), 2000)),
        ]);
      } catch {
        return "rejected";
      }
    });

    expect(outcome).not.toBe("ready");
    expect(context.serviceWorkers()).toHaveLength(0);
  }, 60_000);
});

describe("createTelegramRuntime", () => {
  const SWEEP_MS = 15 * 60 * 1000;
  const withToken = (token: string, chatId?: number): Secrets => ({
    ...secrets,
    telegramBotToken: token,
    ...(chatId === undefined ? {} : { telegramChatId: chatId }),
  });

  // Restarts run one step behind the call that asked for them, so tests let the queue drain first.
  const settle = () => vi.advanceTimersByTimeAsync(0);

  type FakeBot = { deps: BotDeps; signal: AbortSignal | null; stopped: boolean; release: () => void };

  /**
   * `slowStop: true` makes every fake loop ignore the abort signal until the test calls its
   * `release()`, like a real loop that is still handling an update. `active` counts loops that
   * were started and have not ended; `maxActive` is the most that ever ran at once.
   */
  function setup(initial: Secrets | null, options: { slowStop?: boolean } = {}) {
    let current = initial;
    const saved: Secrets[] = [];
    const clients: Record<string, TelegramClient> = {};
    const bots: FakeBot[] = [];
    const running = { active: 0, maxActive: 0 };
    const notifier = {
      onStateChange: vi.fn<TelegramNotifier["onStateChange"]>(async () => undefined),
      sweep: vi.fn<TelegramNotifier["sweep"]>(async () => undefined),
      handleReply: vi.fn(async () => undefined),
      handleCallback: vi.fn(async () => undefined),
    } satisfies TelegramNotifier;
    let notifierDeps: NotifierDeps | null = null;

    const makeClient = vi.fn((token: string) => {
      const client = { tag: token } as unknown as TelegramClient;
      clients[token] = client;
      return client;
    });
    const makeBot = vi.fn((deps: BotDeps): Bot => {
      const entry: FakeBot = { deps, signal: null, stopped: false, release: () => undefined };
      bots.push(entry);
      return {
        pollOnce: async () => undefined,
        run: (signal) => {
          entry.signal = signal;
          running.active += 1;
          running.maxActive = Math.max(running.maxActive, running.active);
          return new Promise<void>((resolve) => {
            const end = () => {
              entry.stopped = true;
              running.active -= 1;
              resolve();
            };
            if (options.slowStop) {
              entry.release = () => {
                if (signal.aborted) end();
              };
              return;
            }
            signal.addEventListener("abort", end);
          });
        },
      };
    });
    const makeNotifier = vi.fn((deps: NotifierDeps) => {
      notifierDeps = deps;
      return notifier;
    });
    const paths = resolvePaths(fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-tg-")));
    const runtime = createTelegramRuntime({
      paths,
      pipeline: {} as PipelineDeps,
      fetchFn: (async () => ({ ok: true, status: 200, text: async () => "" })) as FetchFn,
      getSecrets: () => current,
      saveSecrets: (s) => {
        current = s;
        saved.push(s);
      },
      makeClient,
      makeBot,
      makeNotifier,
      now: () => new Date("2026-12-04T10:00:00Z"),
    });
    const change = (next: Secrets | null) => {
      current = next;
      if (next) runtime.onSecretsChanged(next);
    };
    return {
      runtime,
      paths,
      notifier,
      makeClient,
      makeBot,
      bots,
      clients,
      saved,
      change,
      running,
      getNotifierDeps: () => notifierDeps,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("does not start the bot while there is no bot token, and the notifier has no client", async () => {
    const t = setup(secrets);
    t.runtime.start();
    await settle();

    expect(t.makeBot).not.toHaveBeenCalled();
    expect(t.makeClient).not.toHaveBeenCalled();
    expect(t.getNotifierDeps()?.getClient()).toBeNull();
  });

  test("a token for a different bot resets the stored offset and message links; the same bot keeps them", async () => {
    const t = setup(withToken("111:aaa"));
    const state = createTelegramState(t.paths);
    state.adoptBot("111");
    state.setOffset(500);
    state.rememberMessage(10, { jobId: 3, kind: "question" });
    state.addPendingDelivery(3);

    t.runtime.start();
    await settle();
    // Same bot id: nothing is reset.
    expect(state.getOffset()).toBe(500);
    expect(state.lookupMessage(10)).toBeDefined();

    // Same bot, new secret part (token re-issued in BotFather): still the same bot.
    t.change(withToken("111:bbb"));
    await settle();
    expect(state.getOffset()).toBe(500);

    // A different bot: its update ids start from its own sequence.
    t.change(withToken("222:ccc"));
    await settle();
    expect(t.bots).toHaveLength(3);
    expect(t.bots[2]?.deps.state.getOffset()).toBe(0);
    expect(state.getOffset()).toBe(0);
    expect(state.lookupMessage(10)).toBeUndefined();
    expect(state.listPendingDeliveries()).toEqual([]);
  });

  test("the stored state holds the bot id only, never the token", async () => {
    const t = setup(withToken("123456789:AAH-very-secret"));
    t.runtime.start();
    await settle();
    const raw = fs.readFileSync(t.paths.telegramStateFile, "utf8");
    expect(JSON.parse(raw).botId).toBe("123456789");
    expect(raw).not.toContain("AAH-very-secret");
  });

  test("does not start the bot when no secrets exist yet", async () => {
    const t = setup(null);
    t.runtime.start();
    await settle();

    expect(t.makeBot).not.toHaveBeenCalled();
  });

  test("starts the bot loop with the client for the token when a bot token exists", async () => {
    const t = setup(withToken("123:abc"));
    t.runtime.start();
    await settle();

    expect(t.makeClient).toHaveBeenCalledWith("123:abc");
    expect(t.makeBot).toHaveBeenCalledTimes(1);
    expect(t.bots[0]?.deps.client).toBe(t.clients["123:abc"]);
    expect(t.bots[0]?.deps.notifier).toBe(t.notifier);
    expect(t.bots[0]?.signal?.aborted).toBe(false);
    expect(t.getNotifierDeps()?.getClient()).toBe(t.clients["123:abc"]);
  });

  test("restarts the bot on a changed token: the old loop stops, a new client and loop start", async () => {
    const t = setup(withToken("old:token"));
    t.runtime.start();
    await settle();
    const first = t.bots[0];

    t.change(withToken("new:token"));
    await settle();

    expect(first?.signal?.aborted).toBe(true);
    expect(first?.stopped).toBe(true);
    expect(t.bots).toHaveLength(2);
    expect(t.bots[1]?.deps.client).toBe(t.clients["new:token"]);
    expect(t.bots[1]?.signal?.aborted).toBe(false);
    expect(t.getNotifierDeps()?.getClient()).toBe(t.clients["new:token"]);
  });

  test("keeps the running bot when the token is unchanged (a chat binding or another field changed)", async () => {
    const t = setup(withToken("123:abc"));
    t.runtime.start();
    await settle();

    t.change({ ...withToken("123:abc", 42), gmailAppPassword: "other" });
    await settle();

    expect(t.makeBot).toHaveBeenCalledTimes(1);
    expect(t.bots[0]?.signal?.aborted).toBe(false);
  });

  test("starts the bot when a token is added later, and stops it when the token is removed", async () => {
    const t = setup(secrets);
    t.runtime.start();
    await settle();
    expect(t.makeBot).not.toHaveBeenCalled();

    t.change(withToken("123:abc"));
    await settle();
    expect(t.makeBot).toHaveBeenCalledTimes(1);

    t.change(secrets);
    await settle();
    expect(t.bots[0]?.signal?.aborted).toBe(true);
    expect(t.makeBot).toHaveBeenCalledTimes(1);
    expect(t.getNotifierDeps()?.getClient()).toBeNull();
  });

  test("stop() aborts the loop, waits for it to end, and later secrets changes start nothing", async () => {
    const t = setup(withToken("123:abc"));
    t.runtime.start();
    await settle();

    await t.runtime.stop();

    expect(t.bots[0]?.signal?.aborted).toBe(true);
    expect(t.bots[0]?.stopped).toBe(true);
    t.change(withToken("another:token"));
    await settle();
    expect(t.makeBot).toHaveBeenCalledTimes(1);
  });

  test("a new loop starts only after the old loop has ended, even if it ignores the abort for a while", async () => {
    const t = setup(withToken("old:token"), { slowStop: true });
    t.runtime.start();
    await settle();
    const first = t.bots[0];

    t.change(withToken("new:token"));
    await settle();

    // The old loop was told to stop but is still busy: nothing new may start yet.
    expect(first?.signal?.aborted).toBe(true);
    expect(first?.stopped).toBe(false);
    expect(t.makeBot).toHaveBeenCalledTimes(1);
    expect(t.makeClient).toHaveBeenCalledTimes(1);

    first?.release();
    await settle();

    expect(first?.stopped).toBe(true);
    expect(t.makeBot).toHaveBeenCalledTimes(2);
    expect(t.bots[1]?.deps.client).toBe(t.clients["new:token"]);
    expect(t.running.maxActive).toBe(1);
  });

  test("quick token changes A to B to C never overlap loops and end on the last token", async () => {
    const t = setup(withToken("A:token"), { slowStop: true });
    t.runtime.start();
    await settle();

    t.change(withToken("B:token"));
    t.change(withToken("C:token"));
    await settle();
    expect(t.makeBot).toHaveBeenCalledTimes(1);

    t.bots[0]?.release();
    await settle();

    // B was skipped: only C starts, and only after A has ended.
    expect(t.makeBot).toHaveBeenCalledTimes(2);
    expect(t.makeClient).not.toHaveBeenCalledWith("B:token");
    expect(t.bots[1]?.deps.client).toBe(t.clients["C:token"]);
    expect(t.bots[1]?.signal?.aborted).toBe(false);
    expect(t.getNotifierDeps()?.getClient()).toBe(t.clients["C:token"]);
    expect(t.running.maxActive).toBe(1);
    expect(t.running.active).toBe(1);
  });

  test("changing back to the running token while a restart is pending starts nothing new", async () => {
    const t = setup(withToken("A:token"), { slowStop: true });
    t.runtime.start();
    await settle();

    t.change(withToken("B:token"));
    t.change(withToken("A:token"));
    await settle();
    // The restart to B was dropped before it began, so the first loop was never aborted.
    expect(t.bots).toHaveLength(1);
    expect(t.bots[0]?.signal?.aborted).toBe(false);
    expect(t.makeClient).toHaveBeenCalledTimes(1);
    expect(t.makeClient).not.toHaveBeenCalledWith("B:token");
    expect(t.running.active).toBe(1);
    expect(t.getNotifierDeps()?.getClient()).toBe(t.clients["A:token"]);
  });

  test("stop() during a pending restart waits for the old loop and starts no new one", async () => {
    const t = setup(withToken("old:token"), { slowStop: true });
    t.runtime.start();
    await settle();
    t.change(withToken("new:token"));
    await settle();

    let stopped = false;
    const stopping = t.runtime.stop().then(() => (stopped = true));
    await settle();
    expect(stopped).toBe(false);

    t.bots[0]?.release();
    await stopping;

    expect(stopped).toBe(true);
    expect(t.makeBot).toHaveBeenCalledTimes(1);
    expect(t.running.active).toBe(0);
  });

  test("stop() right after start() never starts a loop", async () => {
    const t = setup(withToken("123:abc"));
    t.runtime.start();

    await t.runtime.stop();
    await settle();

    expect(t.makeBot).not.toHaveBeenCalled();
  });

  test("a factory that throws is logged by error class and a later token change still works", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const t = setup(withToken("bad:token"));
    t.makeClient.mockImplementationOnce(() => {
      throw new TypeError("token bad:token in this message");
    });

    t.runtime.start();
    await settle();
    t.change(withToken("good:token"));
    await settle();

    const logged = error.mock.calls.flat().join(" ");
    expect(logged).toContain("TypeError");
    expect(logged).not.toContain("bad:token");
    expect(t.bots).toHaveLength(1);
    expect(t.bots[0]?.deps.client).toBe(t.clients["good:token"]);
  });

  test("a loop that fails is logged by error class only and does not crash the app", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const t = setup(withToken("123:abc"));
    t.makeBot.mockImplementationOnce(() => ({
      pollOnce: async () => undefined,
      run: async () => {
        throw new RangeError("secret 123:abc in this message");
      },
    }));

    t.runtime.start();
    await vi.advanceTimersByTimeAsync(0);

    const logged = error.mock.calls.flat().join(" ");
    expect(logged).toContain("RangeError");
    expect(logged).not.toContain("123:abc");
  });

  test("saveChatId stores the chat in the secrets and keeps everything else", async () => {
    const t = setup(withToken("123:abc"));
    t.runtime.start();
    await settle();

    t.bots[0]?.deps.saveChatId(777);

    expect(t.saved).toEqual([{ ...withToken("123:abc"), telegramChatId: 777 }]);
  });

  test("runs the notifier sweep every 15 minutes, with or without a bot token", async () => {
    const t = setup(secrets);
    t.runtime.start();
    expect(t.notifier.sweep).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(SWEEP_MS - 1);
    expect(t.notifier.sweep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.notifier.sweep).toHaveBeenCalledTimes(1);
    expect(t.notifier.sweep).toHaveBeenCalledWith(new Date("2026-12-04T10:00:00Z"));
    await vi.advanceTimersByTimeAsync(SWEEP_MS);
    expect(t.notifier.sweep).toHaveBeenCalledTimes(2);
  });

  test("a sweep that is still running is not started a second time", async () => {
    const t = setup(secrets);
    let finish: () => void = () => undefined;
    t.notifier.sweep.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    t.runtime.start();

    await vi.advanceTimersByTimeAsync(SWEEP_MS * 3);
    expect(t.notifier.sweep).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(SWEEP_MS);
    expect(t.notifier.sweep).toHaveBeenCalledTimes(2);
  });

  test("a failing sweep is logged by error class and the timer keeps running", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const t = setup(secrets);
    t.notifier.sweep.mockRejectedValueOnce(new TypeError("token 123:abc leaked"));
    t.runtime.start();

    await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);

    expect(error.mock.calls.flat().join(" ")).toContain("TypeError");
    expect(error.mock.calls.flat().join(" ")).not.toContain("123:abc");
    expect(t.notifier.sweep).toHaveBeenCalledTimes(2);
  });

  test("stop() cancels the sweep timer", async () => {
    const t = setup(secrets);
    t.runtime.start();

    await t.runtime.stop();
    await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);

    expect(t.notifier.sweep).not.toHaveBeenCalled();
  });

  test("onStateChange never makes the caller wait on Telegram", async () => {
    const t = setup(withToken("123:abc", 1));
    t.runtime.start();
    let finish: () => void = () => undefined;
    t.notifier.onStateChange.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    const job = { id: 5 } as JobRow;

    const result = t.runtime.onStateChange(job);

    expect(result).toBeUndefined();
    expect(t.notifier.onStateChange).toHaveBeenCalledWith(job);
    let stopped = false;
    const stopping = t.runtime.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(stopped).toBe(true);
  });

  test("a notifier that rejects is logged by error class only", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const t = setup(withToken("123:abc", 1));
    t.notifier.onStateChange.mockRejectedValueOnce(new SyntaxError("question text with 123:abc"));

    t.runtime.onStateChange({ id: 5 } as JobRow);
    await vi.advanceTimersByTimeAsync(0);

    const logged = error.mock.calls.flat().join(" ");
    expect(logged).toContain("SyntaxError");
    expect(logged).not.toContain("123:abc");
    expect(logged).not.toContain("question text");
  });
});
