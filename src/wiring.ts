import Anthropic from "@anthropic-ai/sdk";
import type { BrowserContext } from "playwright";
import { MailReadError, createImapMailSource, type MailSource } from "./accounts/verification.js";
import { createClaudeAi } from "./ai/claude.js";
import { SetupRequiredError, type Ai } from "./ai/types.js";
import { createGmailSender, type EmailSender } from "./apply/emailSender.js";
import { launchAppBrowser } from "./browser/browser.js";
import type { Paths } from "./config/paths.js";
import type { Secrets } from "./config/secrets.js";
import type { Settings } from "./config/settings.js";
import type { FetchFn } from "./intake/intake.js";
import type { PipelineDeps } from "./pipeline/processJob.js";
import type { Profile } from "./profile/schema.js";

export const DEFAULT_PORT = 4477;
export const SETUP_REQUIRED_MESSAGE = "Finish setup first";

export type ServiceFactories = {
  makeAi(secrets: Secrets, getSettings: () => Settings): Ai;
  makeSender(secrets: Secrets, fromName: string): EmailSender;
  makeMail(secrets: Secrets): MailSource;
};

export const liveFactories: ServiceFactories = {
  makeAi(secrets, getSettings) {
    const client = new Anthropic({ apiKey: secrets.anthropicApiKey });
    // Settings are read per call so a model change on the setup page applies without a restart.
    return {
      triage: (input, profile) => createClaudeAi(client, getSettings()).triage(input, profile),
      writeEmail: (job, profile, resumeLabel) =>
        createClaudeAi(client, getSettings()).writeEmail(job, profile, resumeLabel),
      answerFormFields: (fields, job, profile) =>
        createClaudeAi(client, getSettings()).answerFormFields(fields, job, profile),
    };
  },
  makeSender: (secrets, fromName) => createGmailSender(secrets, fromName),
  makeMail: (secrets) => createImapMailSource(secrets),
};

export type Services = {
  /** Delegates to whatever client is current, so the web app can hold one stable reference. */
  ai: Ai;
  sender: EmailSender;
  /** The inbox reader for verification mails; refuses until secrets exist. */
  mail: MailSource;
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

  const rebuild = (secrets: Secrets): void => {
    ai = factories.makeAi(secrets, getSettings);
    sender = factories.makeSender(secrets, getProfile().fullName);
    mail = factories.makeMail(secrets);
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
