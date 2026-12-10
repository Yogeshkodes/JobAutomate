import type { BrowserContext } from "playwright";
import type { DatabaseSync } from "node:sqlite";
import { MailReadError, createImapMailSource, type MailSource } from "./accounts/verification.js";
import { createClaudeAi } from "./ai/claude.js";
import { SubscriptionLimitError, localHhMm } from "./ai/claudeCode/errors.js";
import type { ClaudeCodeRunner } from "./ai/claudeCode/run.js";
import { createClaudeCodeAi } from "./ai/claudeCodeAi.js";
import { createKeyPool, type ClaudeClient } from "./ai/keyPool.js";
import { SetupRequiredError, type Ai } from "./ai/types.js";
import { createGmailSender, type EmailSender } from "./apply/emailSender.js";
import { launchAppBrowser } from "./browser/browser.js";
import type { Paths } from "./config/paths.js";
import type { Secrets } from "./config/secrets.js";
import type { Settings } from "./config/settings.js";
import type { JobRow } from "./db/jobs.js";
import type { FetchFn } from "./intake/intake.js";
import { failPortalTask, onPortalTasksExpired, recoverInterruptedPortalTasks, sweepPortalTasks } from "./pipeline/portal.js";
import { recoverInterruptedSubmits, type PipelineDeps } from "./pipeline/processJob.js";
import { decidePortalAction, type PortalDecideDeps } from "./portal/decide.js";
import type { PortalTaskRepo } from "./portal/tasks.js";
import type { Profile } from "./profile/schema.js";
import { createClaudeCodeJobSearch } from "./search/claudeCodeSearch.js";
import { buildConnectors } from "./search/connectors/index.js";
import { createSearchHttp, type FetchLike } from "./search/http.js";
import { runDigestIfDue } from "./search/digest.js";
import { readJobPage } from "./search/readPage.js";
import { SearchRepo } from "./search/repo.js";
import { runSearch, type SearchDeps } from "./search/runner.js";
import { createSearchScheduler, type SearchScheduler } from "./search/scheduler.js";
import { createClaudeJobSearch, type JobSearchAi } from "./search/webSearch.js";
import { createBot, type Bot, type BotDeps } from "./telegram/bot.js";
import { createTelegramClient, type TelegramClient } from "./telegram/client.js";
import { createNotifier, type NotifierDeps, type TelegramNotifier } from "./telegram/notifier.js";
import { botIdOfToken, createTelegramState } from "./telegram/state.js";
import { runDailySweep } from "./web/app.js";
import type { PortalApiDeps } from "./web/portalApi.js";

export const DEFAULT_PORT = 4477;
export const SETUP_REQUIRED_MESSAGE = "Finish setup first";

export type ServiceFactories = {
  makeAi(secrets: Secrets, getSettings: () => Settings): Ai;
  makeSender(secrets: Secrets, fromName: string): EmailSender;
  makeMail(secrets: Secrets): MailSource;
  /** Optional: the default is the live Claude web search. Tests pass a fake. */
  makeSearchAi?(secrets: Secrets, getSettings: () => Settings): JobSearchAi;
};

/** The keys Claude calls may use, in the order they are tried: the main key (if saved), then the extras. May be empty. */
export function claudeApiKeys(secrets: Secrets): string[] {
  const main = secrets.anthropicApiKey === undefined ? [] : [secrets.anthropicApiKey];
  return [...new Set([...main, ...(secrets.extraAnthropicApiKeys ?? [])])];
}

const refuseWithoutKeys = async (): Promise<never> => {
  throw new SetupRequiredError(SETUP_REQUIRED_MESSAGE);
};

/** A limit from an AI job, or from web search (which wraps it as the `cause` of a WebSearchError). */
export function isSubscriptionLimit(err: unknown): boolean {
  return err instanceof SubscriptionLimitError || (err instanceof Error && err.cause instanceof SubscriptionLimitError);
}

const noRunner = async (): Promise<never> => {
  throw new Error("Subscription mode needs Claude Code, but this app was started without it.");
};

export type LiveFactoryOptions = {
  /** Runs `claude -p` for subscription mode. Without it, subscription mode refuses every call. */
  runner?: ClaudeCodeRunner;
};

/**
 * The real services. `makePool` builds the Claude client over the keys (tests pass a fake). One
 * pool serves both the AI and web search for a given secrets object, so a key one of them found
 * rejected or rate limited is skipped by the other too. Saving secrets builds a new pool.
 *
 * `settings.ai` is read on every call, so switching between the API keys and the subscription on the
 * setup page applies to the next call. In subscription mode the API keys are used only when the backup
 * is ticked, and only for a call the subscription limit refused (or while that limit lasts).
 */
export function createLiveFactories(
  makePool: (keys: readonly string[]) => ClaudeClient = (keys) => createKeyPool(keys),
  opts: LiveFactoryOptions = {},
): ServiceFactories & Required<Pick<ServiceFactories, "makeSearchAi">> {
  const runner = opts.runner;
  let current: { secrets: Secrets; pool: ClaudeClient } | null = null;
  const poolFor = (secrets: Secrets): ClaudeClient => {
    if (current?.secrets !== secrets) current = { secrets, pool: makePool(claudeApiKeys(secrets)) };
    return current.pool;
  };

  /**
   * Picks the route for one call. `replayOnLimit` is false for web search: a run the limit stopped has
   * already spent searches and kept none of its finds, so it is not run again; the next run uses the pool.
   */
  function route<T>(
    getSettings: () => Settings,
    viaSubscription: (() => Promise<T>) | null,
    viaPool: (() => Promise<T>) | null,
    replayOnLimit: boolean,
  ): Promise<T> {
    const ai = getSettings().ai;
    // With no API key saved there is nothing to call: API mode refuses like before setup.
    if (ai.mode === "api") return viaPool ? viaPool() : refuseWithoutKeys();
    if (!viaSubscription || !runner) return noRunner();
    const backup = ai.useApiKeysWhenLimited ? viaPool : null;
    if (!backup) return viaSubscription();
    if (runner.limitedUntil() !== null) return backup();
    return viaSubscription().catch((err: unknown) => {
      if (replayOnLimit && isSubscriptionLimit(err)) return backup();
      throw err;
    });
  }

  return {
    makeAi(secrets, getSettings) {
      const client = claudeApiKeys(secrets).length === 0 ? null : poolFor(secrets);
      const subscription = runner ? createClaudeCodeAi(runner, getSettings) : null;
      // Settings are read per call so a model change on the setup page applies without a restart.
      const via = <T>(call: (ai: Ai) => Promise<T>): Promise<T> =>
        route(
          getSettings,
          subscription ? () => call(subscription) : null,
          client ? () => call(createClaudeAi(client, getSettings())) : null,
          true,
        );
      return {
        triage: (input, profile) => via((ai) => ai.triage(input, profile)),
        writeEmail: (job, profile, resumeLabel) => via((ai) => ai.writeEmail(job, profile, resumeLabel)),
        answerFormFields: (fields, job, profile) => via((ai) => ai.answerFormFields(fields, job, profile)),
      };
    },
    makeSender: (secrets, fromName) => createGmailSender(secrets, fromName),
    makeMail: (secrets) => createImapMailSource(secrets),
    makeSearchAi(secrets, getSettings) {
      const pool = claudeApiKeys(secrets).length === 0 ? null : createClaudeJobSearch(poolFor(secrets), getSettings);
      const subscription = runner ? createClaudeCodeJobSearch(runner, getSettings) : null;
      return {
        findJobs: (plan, terms) =>
          route(
            getSettings,
            subscription ? () => subscription.findJobs(plan, terms) : null,
            pool ? () => pool.findJobs(plan, terms) : null,
            false,
          ),
      };
    },
  };
}

export const liveFactories = createLiveFactories();

function makeLiveSearchAi(secrets: Secrets, getSettings: () => Settings): JobSearchAi {
  return liveFactories.makeSearchAi(secrets, getSettings);
}

/** The Telegram text sent when a limited period starts. */
export function subscriptionLimitNotice(resetAt: Date): string {
  return `Your Claude subscription limit is reached. Jobs that need Claude will fail until about ${localHhMm(resetAt)}; press Retry on them after that.`;
}

export type LimitNotice = {
  /** Pass as the runner's `onLimit`. Never throws; the send runs in the background. */
  onLimit(resetAt: Date): void;
  /** Late binding: the runner exists before Telegram does. Pass `TelegramRuntime.sendText`. */
  setSend(send: (text: string) => Promise<boolean>): void;
};

/** Tells the owner on Telegram that the subscription limit was reached (once per limited period; the runner decides when). */
export function createLimitNotice(log: (line: string) => void = (line) => console.error(line)): LimitNotice {
  let send: ((text: string) => Promise<boolean>) | null = null;
  return {
    onLimit(resetAt) {
      if (!send) {
        log("Claude Code: the subscription limit notice was not sent (Telegram is not ready).");
        return;
      }
      send(subscriptionLimitNotice(resetAt)).catch((err: unknown) => {
        log(`Claude Code: the subscription limit notice could not be sent (${errorClass(err)}).`);
      });
    },
    setSend(next) {
      send = next;
    },
  };
}

export type Services = {
  /** Delegates to whatever client is current, so the web app can hold one stable reference. */
  ai: Ai;
  sender: EmailSender;
  /** The inbox reader for verification mails; refuses until secrets exist. */
  mail: MailSource;
  /** The Claude web search for auto search; refuses (SetupRequiredError) until secrets exist. */
  searchAi: JobSearchAi;
  onSecretsChanged(secrets: Secrets): void;
};

/**
 * Builds the AI, email sender and inbox reader. Until secrets exist they are stubs that throw,
 * which the pipeline records as a failed job. Saving secrets swaps in the real ones.
 */
export function createServices(
  initial: Secrets | null,
  getProfile: () => Profile,
  getSettings: () => Settings,
  factories: ServiceFactories = liveFactories,
): Services {
  const stub = async (): Promise<never> => {
    throw new SetupRequiredError(SETUP_REQUIRED_MESSAGE);
  };
  let ai: Ai = { triage: stub, writeEmail: stub, answerFormFields: stub };
  let sender: EmailSender = { send: stub };
  let mail: MailSource = {
    fetchSince: async () => {
      throw new MailReadError("Reading verification mail needs your Gmail details. Finish setup first.");
    },
  };

  let searchAi: JobSearchAi = { findJobs: stub };

  const rebuild = (secrets: Secrets): void => {
    ai = factories.makeAi(secrets, getSettings);
    sender = factories.makeSender(secrets, getProfile().fullName);
    mail = factories.makeMail(secrets);
    searchAi = (factories.makeSearchAi ?? makeLiveSearchAi)(secrets, getSettings);
  };
  if (initial) rebuild(initial);

  return {
    ai: {
      triage: (input, profile) => ai.triage(input, profile),
      writeEmail: (job, profile, resumeLabel) => ai.writeEmail(job, profile, resumeLabel),
      answerFormFields: (fields, job, profile) => ai.answerFormFields(fields, job, profile),
    },
    sender: { send: (outgoing) => sender.send(outgoing) },
    mail: { fetchSince: (since, query) => mail.fetchSince(since, query) },
    searchAi: { findJobs: (plan, terms) => searchAi.findJobs(plan, terms) },
    onSecretsChanged: rebuild,
  };
}

export type AppBrowser = {
  openPage: PipelineDeps["openPage"];
  /** Closes the browser if one was started. After this, openPage refuses. */
  close(): Promise<void>;
};

/**
 * The browser for career forms. One persistent context is launched on the first page request
 * and reused, so the app never starts Chromium until a job has an application form. A failed
 * launch (for example Chromium not installed yet) is not remembered, so the next job tries again.
 * If the user closes the browser window by hand, the next job starts a fresh one.
 */
export function createAppBrowser(
  paths: Paths,
  getSettings: () => Settings,
  launch: (paths: Paths, settings: Settings) => Promise<BrowserContext> = launchAppBrowser,
): AppBrowser {
  let current: Promise<BrowserContext> | null = null;
  let shutDown = false;

  const context = (): Promise<BrowserContext> => {
    if (shutDown) return Promise.reject(new Error("The browser was shut down."));
    if (current) return current;
    const launching = launch(paths, getSettings()).then(
      (ctx) => {
        ctx.on("close", () => {
          if (current === launching) current = null;
        });
        return ctx;
      },
      (err: unknown) => {
        if (current === launching) current = null;
        throw err;
      },
    );
    current = launching;
    return launching;
  };

  return {
    async openPage() {
      const page = await (await context()).newPage();
      return {
        page,
        close: async () => {
          if (!page.isClosed()) await page.close();
        },
      };
    },
    async close() {
      shutDown = true;
      const launching = current;
      current = null;
      if (!launching) return;
      let ctx: BrowserContext;
      try {
        ctx = await launching;
      } catch {
        // The launch failed, so there is nothing to close.
        return;
      }
      await ctx.close();
    },
  };
}

type FetchImpl = (
  url: string,
  init: { redirect: "manual"; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/**
 * Fetch for pasted public URLs. Redirects are not followed, so a link that bounces to
 * LinkedIn is never opened; the 3xx answer counts as "not ok" and intake reports it.
 */
export function createFetchFn(fetchImpl: FetchImpl = fetch): FetchFn {
  return (url, init) =>
    fetchImpl(url, { redirect: "manual", ...(init?.signal ? { signal: init.signal } : {}) });
}

export type SearchRuntimeDeps = {
  /** The pipeline the found jobs go through. `searchHits` is set here, so the caller need not. */
  pipeline: PipelineDeps;
  db: DatabaseSync;
  searchAi: JobSearchAi;
  /** The network. Defaults to the global `fetch`; tests pass a fake. */
  fetchImpl?: FetchLike;
  now?: () => Date;
  /** The wait between two requests to one site. Defaults to a real timer; tests make it instant. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /**
   * Sends the daily digest of found jobs (D12); pass `TelegramRuntime.sendText`. It is tried after
   * every timer tick and goes out at most once a day. Without it no digest is sent.
   */
  sendDigest?: (text: string) => Promise<boolean>;
};

export type SearchRuntime = {
  scheduler: SearchScheduler;
  /** Pass this as `PipelineDeps.searchHits` everywhere else the pipeline runs. */
  repo: SearchRepo;
};

/**
 * Everything auto search needs in the running app: its tables, the polite HTTP client, the sources
 * (rebuilt from the live settings on every run, so the setup page applies without a restart), the
 * page reader and the timer. Nothing starts until `scheduler.start()`, and with search off in the
 * settings a run returns before any request.
 *
 * The HTTP client always refuses private and loopback addresses; the test-only switches that lift
 * that are never set here.
 */
export function createSearchRuntime(deps: SearchRuntimeDeps): SearchRuntime {
  const repo = new SearchRepo(deps.db);
  const now = deps.now ?? (() => new Date());
  // The pipeline step that reads `hitForJob` (the listing_only rule) fails open without this.
  const pipeline: PipelineDeps = { ...deps.pipeline, searchHits: repo };
  const http = createSearchHttp({
    fetchImpl: deps.fetchImpl ?? ((url, init) => fetch(url, init)),
    repo,
    now,
    sleep: deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
  });
  const searchDeps: SearchDeps = {
    pipeline,
    search: repo,
    http,
    webSearch: deps.searchAi,
    connectors: (search) => buildConnectors(search),
    readPage: (url) => readJobPage(url, { http, openPage: pipeline.openPage }),
    now,
    random: deps.random ?? Math.random,
  };
  const sendDigest = deps.sendDigest;
  const scheduler = createSearchScheduler({
    run: (opts) => runSearch(searchDeps, opts),
    now,
    // Failures reach the scheduler, which logs them by class; the next tick tries again.
    ...(sendDigest
      ? {
          afterTick: async (at: Date) => {
            const result = await runDigestIfDue({
              repo: pipeline.repo,
              search: repo,
              getSettings: pipeline.getSettings,
              send: sendDigest,
              now: () => at,
            });
            if (result === "sent") console.log("Sent the daily Telegram digest of found jobs.");
          },
        }
      : {}),
  });
  return { scheduler, repo };
}

export const TELEGRAM_SWEEP_INTERVAL_MS = 15 * 60 * 1000;

export type TelegramRuntimeDeps = {
  paths: Paths;
  pipeline: PipelineDeps;
  fetchFn: FetchFn;
  /** Read on every call: the setup page can change the token or the bound chat while the app runs. */
  getSecrets(): Secrets | null;
  /** Writes the secrets file and tells the rest of the app (used to store the bound chat id). */
  saveSecrets(secrets: Secrets): void;
  makeClient?: (token: string) => TelegramClient;
  makeBot?: (deps: BotDeps) => Bot;
  makeNotifier?: (deps: NotifierDeps) => TelegramNotifier;
  now?: () => Date;
  sweepIntervalMs?: number;
};

export type TelegramRuntime = {
  /** Starts the bot loop (when a bot token exists) and the 15-minute sweep timer. */
  start(): void;
  /** Call after the secrets changed: starts, restarts or stops the bot loop when the bot token changed. */
  onSecretsChanged(secrets: Secrets): void;
  /** For `PipelineDeps.onStateChange`: fire and forget, so a web click never waits on Telegram. */
  onStateChange(job: JobRow): void;
  /** One notifier sweep now (expiry, redelivery, reminders). Skipped while one is still running. */
  sweepNow(): Promise<void>;
  /**
   * Sends one plain-text message to the bound chat. False (nothing sent) while there is no client
   * or no bound chat; a send that fails rejects, so the caller can try again later.
   */
  sendText(text: string): Promise<boolean>;
  /**
   * Aborts the bot loop and cancels the sweep timer at once. The returned promise settles when the
   * loop and any notification in flight have ended, so the caller can drain the pipeline first and
   * close the database after. Later secrets changes start nothing.
   */
  stop(): Promise<void>;
};

const errorClass = (err: unknown): string => (err instanceof Error ? err.name : typeof err);

/**
 * Owns everything Telegram in the running app: the client, the long-polling bot loop, the notifier
 * and the sweep timer. The bot loop is rebuilt when the bot token is added, changed or removed (the
 * chat binding is read live, so it never needs a rebuild). The notifier and the sweep exist even
 * with no token: they do nothing without a client, but waiting jobs still expire after 7 days.
 *
 * Logs carry the error class only: messages can quote the token, a URL or the user's text.
 */
export function createTelegramRuntime(deps: TelegramRuntimeDeps): TelegramRuntime {
  const makeClient = deps.makeClient ?? ((token: string) => createTelegramClient(token));
  const makeBot = deps.makeBot ?? createBot;
  const makeNotifier = deps.makeNotifier ?? createNotifier;
  const now = deps.now ?? (() => new Date());
  const state = createTelegramState(deps.paths);

  let client: TelegramClient | null = null;
  let token: string | undefined;
  let loop: { abort: AbortController; done: Promise<void> } | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let sweeping = false;
  const inflight = new Set<Promise<void>>();

  const notifier = makeNotifier({
    getClient: () => client,
    state,
    getSecrets: deps.getSecrets,
    pipeline: deps.pipeline,
  });

  function stopBot(): Promise<void> {
    const current = loop;
    loop = null;
    client = null;
    token = undefined;
    if (!current) return Promise.resolve();
    current.abort.abort();
    return current.done;
  }

  function startBot(botToken: string): void {
    // Update ids and message ids belong to one bot: a stored offset from another bot would hide this
    // bot's updates for good. Only the public bot id (before the ':') is stored, never the token.
    try {
      if (state.adoptBot(botIdOfToken(botToken))) {
        console.error("The Telegram bot token belongs to a different bot than before; starting its updates from the beginning.");
      }
    } catch (err) {
      console.error(`The Telegram bot id could not be saved (${errorClass(err)}); continuing with the stored offset.`);
    }
    const botClient = makeClient(botToken);
    const abort = new AbortController();
    const bot = makeBot({
      client: botClient,
      state,
      getSecrets: deps.getSecrets,
      saveChatId(id) {
        const current = deps.getSecrets();
        if (current === null) throw new Error("Cannot bind a chat before the setup is saved.");
        deps.saveSecrets({ ...current, telegramChatId: id });
      },
      pipeline: deps.pipeline,
      fetchFn: deps.fetchFn,
      notifier,
    });
    // Set only after both factories succeeded: if one throws, nothing is half-started and a later
    // save with the same token can try again.
    client = botClient;
    token = botToken;
    const done = bot.run(abort.signal).catch((err: unknown) => {
      console.error(`The Telegram bot loop stopped unexpectedly (${errorClass(err)}).`);
    });
    loop = { abort, done };
  }

  // Two loops must never poll at once (they would fight over updates and could process one post
  // twice), so a restart waits for the previous loop to finish, including an update it is still
  // handling. Quick successive token changes collapse to the last one.
  let desired: string | undefined;
  let transition: Promise<void> = Promise.resolve();
  function sync(secrets: Secrets | null): void {
    if (stopped) return;
    const wanted = secrets?.telegramBotToken;
    if (wanted === desired) return;
    desired = wanted;
    transition = transition.then(async () => {
      // Superseded by a later change (A to B to C runs only the C step), or already running that token.
      if (desired !== wanted) return;
      if (wanted === token && loop !== null) return;
      try {
        await stopBot();
        if (!stopped && desired === wanted && wanted !== undefined) startBot(wanted);
      } catch (err) {
        console.error(`The Telegram bot could not be restarted (${errorClass(err)}).`);
      }
    });
  }

  function track(work: Promise<void>): void {
    inflight.add(work);
    void work.finally(() => inflight.delete(work));
  }

  async function sweepNow(): Promise<void> {
    if (sweeping) return;
    sweeping = true;
    try {
      await notifier.sweep(now());
    } catch (err) {
      console.error(`The Telegram sweep failed (${errorClass(err)}).`);
    } finally {
      sweeping = false;
    }
  }

  return {
    start() {
      if (stopped || timer !== null) return;
      sync(deps.getSecrets());
      timer = setInterval(() => track(sweepNow()), deps.sweepIntervalMs ?? TELEGRAM_SWEEP_INTERVAL_MS);
    },
    onSecretsChanged: sync,
    onStateChange(job) {
      track(
        notifier.onStateChange(job).catch((err: unknown) => {
          console.error(`Telegram notification for job ${job.id} failed (${errorClass(err)}).`);
        }),
      );
    },
    sweepNow,
    async sendText(text) {
      const current = client;
      const chatId = deps.getSecrets()?.telegramChatId;
      if (current === null || chatId === undefined) return false;
      const sending = current.sendMessage(chatId, text);
      // `stop` waits for it, so the database is not closed under a send that is still going.
      track(sending.then(() => undefined, () => undefined));
      await sending;
      return true;
    },
    async stop() {
      stopped = true;
      if (timer !== null) clearInterval(timer);
      timer = null;
      // A pending restart sees `stopped` and does not start a new loop; then stop the current one.
      await transition;
      await stopBot();
      while (inflight.size > 0) await Promise.allSettled([...inflight]);
    },
  };
}

/** Reads JOBAUTOMATE_PORT; throws a readable error for anything that is not a valid port. */
export function parsePort(raw: string | undefined): number {
  const value = raw?.trim();
  if (!value) return DEFAULT_PORT;
  const port = /^\d{1,5}$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`JOBAUTOMATE_PORT must be a number from 1 to 65535 (got "${value}").`);
  }
  return port;
}

/** The pipeline dependencies once the portal task queue exists (it is optional for Phase 1-3 tests). */
export type PortalPipelineDeps = PipelineDeps & { portalTasks: PortalTaskRepo };

/**
 * What the portal routes for the browser extension need: the task queue, the decision maker, and
 * the two hooks that settle a job when its task timed out or was refused. Decisions and settling
 * all go through the pipeline's own serial queue, so a portal report never races a pipeline run.
 * `overrides` is for tests (a fresh decision memory, a fake company-site hand-off).
 */
export function createPortalApiDeps(
  pipeline: PortalPipelineDeps,
  overrides: Pick<PortalDecideDeps, "memory" | "startFormChannel"> = {},
): PortalApiDeps {
  const decideDeps: PortalDecideDeps = { ...pipeline, tasks: pipeline.portalTasks, ...overrides };
  return {
    tasks: pipeline.portalTasks,
    decide: (task, observation) => decidePortalAction(task, observation, decideDeps),
    onExpired: (tasks) => onPortalTasksExpired(tasks, pipeline),
    onRejected: (task, reason) => failPortalTask(task, reason, pipeline),
  };
}

export type StartupRecovery = { interruptedSubmits: number; interruptedPortalTasks: number };

/**
 * Startup, before the server accepts anything. First, form and portal rows left `submitting` become
 * unconfirmed (the click may have gone through). Then every portal task that had been handed out
 * fails as `portal_interrupted` and is never re-run by the tool: its lease lived in memory, so
 * nobody drives it any more, and the user decides by hand whether to try again.
 */
export function recoverAtStartup(pipeline: PipelineDeps): StartupRecovery {
  const interruptedSubmits = recoverInterruptedSubmits(pipeline.repo);
  const interruptedPortalTasks = recoverInterruptedPortalTasks(pipeline);
  return { interruptedSubmits, interruptedPortalTasks };
}

export type SweepResult = {
  /** Jobs that waited on the daily cap and were looked at again. */
  rechecked: number;
  /** Portal tasks that passed their deadline and were closed. */
  portalExpired: number;
  /** Error class names of sweeps that threw. One failing sweep never stops the other. */
  failures: string[];
};

/**
 * One pass of the app's periodic sweep: the daily-cap re-check, then the portal sweep (stale tasks
 * time out; jobs whose task was closed without a decision are settled). Each runs in the pipeline
 * queue. Only error classes are reported, because messages can quote page text.
 */
export async function runPeriodicSweep(pipeline: PipelineDeps): Promise<SweepResult> {
  const result: SweepResult = { rechecked: 0, portalExpired: 0, failures: [] };
  try {
    result.rechecked = await runDailySweep(pipeline);
  } catch (err) {
    result.failures.push(errorClass(err));
  }
  try {
    result.portalExpired = await sweepPortalTasks(pipeline);
  } catch (err) {
    result.failures.push(errorClass(err));
  }
  return result;
}
