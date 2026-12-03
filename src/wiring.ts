import Anthropic from "@anthropic-ai/sdk";
import { Vault } from "./accounts/vault.js";
import { MailReadError } from "./accounts/verification.js";
import { createClaudeAi } from "./ai/claude.js";
import { SetupRequiredError, type Ai } from "./ai/types.js";
import { createGmailSender, type EmailSender } from "./apply/emailSender.js";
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
};

export type Services = {
  /** Delegates to whatever client is current, so the web app can hold one stable reference. */
  ai: Ai;
  sender: EmailSender;
  onSecretsChanged(secrets: Secrets): void;
};

/**
 * Builds the AI and email sender. Until secrets exist both are stubs that throw a plain
 * Error, which the pipeline records as a failed job. Saving secrets swaps in the real ones.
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

  const rebuild = (secrets: Secrets): void => {
    ai = factories.makeAi(secrets, getSettings);
    sender = factories.makeSender(secrets, getProfile().fullName);
  };
  if (initial) rebuild(initial);

  return {
    ai: {
      triage: (input, profile) => ai.triage(input, profile),
      writeEmail: (job, profile, resumeLabel) => ai.writeEmail(job, profile, resumeLabel),
      answerFormFields: (fields, job, profile) => ai.answerFormFields(fields, job, profile),
    },
    sender: { send: (mail) => sender.send(mail) },
    onSecretsChanged: rebuild,
  };
}

/**
 * Temporary form-channel dependencies until the app browser and the inbox are wired up (Task 12).
 * The page opener refuses, so a job with an apply link records its form channel as failed with
 * the reason browser_unavailable; no browser is started and no inbox is read.
 */
export function unwiredFormChannel(
  paths: Paths,
  getSecrets: () => Secrets | null,
): Pick<PipelineDeps, "openPage" | "vault" | "mail" | "getSecrets"> {
  return {
    openPage: async () => {
      throw new Error("The browser for career forms is not set up yet.");
    },
    vault: new Vault(paths),
    mail: {
      fetchSince: async () => {
        throw new MailReadError("Reading verification mail is not set up yet.");
      },
    },
    getSecrets,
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
