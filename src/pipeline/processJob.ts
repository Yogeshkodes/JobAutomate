import crypto from "node:crypto";
import {
  APIConnectionError,
  APIError,
  AuthenticationError,
  PermissionDeniedError,
  RateLimitError,
} from "@anthropic-ai/sdk";
import type { Page } from "playwright";
import { z } from "zod";
import type { Vault } from "../accounts/vault.js";
import type { MailSource, WaitOptions } from "../accounts/verification.js";
import {
  ClaudeCodeError,
  ClaudeCodeLoginTypeError,
  ClaudeCodeNotFoundError,
  ClaudeCodeNotLoggedInError,
  SubscriptionLimitError,
} from "../ai/claudeCode/errors.js";
import { AiRefusalError, SetupRequiredError, TriageSchema, type Ai, type EmailDraft, type Triage } from "../ai/types.js";
import { EmailSendError, type EmailSender } from "../apply/emailSender.js";
import type { Paths } from "../config/paths.js";
import type { Secrets } from "../config/secrets.js";
import type { Settings } from "../config/settings.js";
import type { ApplicationRow, JobRepo, JobRow, JobState } from "../db/jobs.js";
import { makeDedupKey, waitingSince } from "../db/jobs.js";
import {
  CONFIRMED_ANSWER_PREFIX,
  FACT_CHECK_QUESTION_PREFIX,
  USER_CONFIRMED_MARKER,
  confirmedRecipients,
  describeUnsupported,
  factCheck,
  validRecipients,
} from "../guard/factCheck.js";
import type { JobInput } from "../intake/intake.js";
import type { PortalTaskRepo } from "../portal/tasks.js";
import { isAffirmative } from "../profile/answers.js";
import type { Profile } from "../profile/schema.js";
import { resumePath, saveAnswer } from "../profile/store.js";
import type { SearchRepo } from "../search/repo.js";
import {
  UNCONFIRMED_SUBMIT,
  applyViaForm,
  formRetriesAfterUnconfirmed,
  formTarget,
  pickApplyUrl,
  type ChannelResult,
  type FormChannelOptions,
} from "./applyForm.js";
import {
  PORTAL_HANDED_TO_FORM,
  isPortalSiteUrl,
  portalActive,
  portalChannel,
  portalUrlOf,
  unconfirmedPortalRows,
  portalRetryUsed,
  type PortalChannelOptions,
} from "./portal.js";

export type PipelineDeps = {
  repo: JobRepo;
  ai: Ai;
  sender: EmailSender;
  paths: Paths;
  getProfile(): Profile;
  getSettings(): Settings;
  now(): Date;
  /** A fresh page for the form channel (app: in the persistent browser context). Closed by the caller. */
  openPage(): Promise<{ page: Page; close(): Promise<void> }>;
  /** Site logins for the login and registration step of the form channel. */
  vault: Vault;
  /** The inbox, read for verification mails after a registration. */
  mail: MailSource;
  getSecrets(): Secrets | null;
  /** Shorter waits for tests; the defaults (D4, D10) apply when left out. */
  formTimings?: { settleTimeoutMs?: number; verification?: WaitOptions };
  /**
   * Told about the stored row after every finished run (process, answer, retry, mark done), once
   * the pipeline queue has moved on, so it may start pipeline work itself. Errors are logged and
   * never change the run's result. The app passes the Telegram notifier here.
   */
  onStateChange?: (job: JobRow) => void | Promise<void>;
  /**
   * The portal task queue for the browser extension (Phase 4). Without it, or with portal apply
   * off, a job's portal links are handled as in Phase 3 (the career-form channel may open them).
   */
  portalTasks?: PortalTaskRepo;
  /**
   * Auto search's record of where a found job came from (Phase 5). Without it, found jobs run like
   * shared ones; with it, a board that allows applying only through its own link gets exactly that.
   */
  searchHits?: Pick<SearchRepo, "hitForJob">;
};

export const NO_RESUME_QUESTION = "Upload at least one resume";
export { FACT_CHECK_QUESTION_PREFIX };
export const RECIPIENT_CONFIRM_PREFIX = "Confirm the email address(es) read from the screenshot: ";

/** A job that fails the fact check this many times stops asking and fails (no more AI calls). */
export const MAX_FACT_CHECK_ROUNDS = 3;
export const FACT_CHECK_UNRESOLVED = "fact_check_unresolved";

type ChannelName = "email" | "form" | "portal";

const ChannelMemoSchema = z.object({
  state: z.enum(["sent", "practiced", "needs_input", "needs_user", "failed", "skipped", "ready"]),
  reason: z.string().nullable(),
});
type ChannelMemo = z.infer<typeof ChannelMemoSchema>;

/** The portal's memo also keeps the portal page, so a hand-off can link to it. */
const PortalMemoSchema = ChannelMemoSchema.extend({ url: z.string() });
export type PortalMemo = z.infer<typeof PortalMemoSchema>;

// What the last run of each channel ended with, so an answer or a retry re-runs only the channel
// that needs it. Optional everywhere: rows written by Phase 1 have none of it.
const runMemoFields = {
  /** The channel that asked the pending question. Phase 1 questions all came from email. */
  channel: z.enum(["email", "form", "portal"]).optional(),
  channels: z
    .object({ email: ChannelMemoSchema.optional(), form: ChannelMemoSchema.optional(), portal: PortalMemoSchema.optional() })
    .optional(),
};

/**
 * Machine-readable details stored as JSON in jobs.pending_data, so the question type is never
 * recovered by parsing the displayed text. `question` is a plain question (a field label, an
 * unknown fact); `channels` carries only the channel memo of a job that is not waiting on anyone.
 */
const PendingDataSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fact_check"), items: z.array(z.string()), ...runMemoFields }),
  z.object({ kind: z.literal("recipient_confirm"), addresses: z.array(z.string()), ...runMemoFields }),
  z.object({ kind: z.literal("question"), ...runMemoFields }),
  z.object({ kind: z.literal("channels"), ...runMemoFields }),
]);
type PendingData = z.infer<typeof PendingDataSchema>;

type QuestionData = { kind: "fact_check"; items: string[] } | { kind: "recipient_confirm"; addresses: string[] };

function parsePendingData(json: string | null): PendingData | null {
  if (json === null) return null;
  try {
    const parsed = PendingDataSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** What each channel's last run of the job ended with; empty for rows without a channel memo. */
export function channelMemosOf(job: JobRow): { email?: ChannelMemo; form?: ChannelMemo; portal?: PortalMemo } {
  return parsePendingData(job.pendingData)?.channels ?? {};
}

/** Which kind of confirmation question a needs_input job is parked on, or null for a plain question. */
export function pendingKindOf(job: JobRow): "fact_check" | "recipient_confirm" | null {
  const kind = parsePendingData(job.pendingData)?.kind;
  return kind === "fact_check" || kind === "recipient_confirm" ? kind : null;
}

/**
 * A failed channel the general Retry button may re-run. Fact-check loops are final. An unconfirmed
 * form or portal submit is never re-run by it: only the separate "Retry form once" (retryFormOnce)
 * or "Retry portal once" (retryPortalOnce) may.
 */
function retryableChannel(name: ChannelName, memo: ChannelMemo | undefined): boolean {
  if (memo?.state !== "failed" || memo.reason === FACT_CHECK_UNRESOLVED) return false;
  return !(name !== "email" && memo.reason === UNCONFIRMED_SUBMIT);
}

/**
 * Hand-off reasons the form channel only produces before any click that could send data (I4):
 * after the user fixed the cause (switched on account creation, cleared a CAPTCHA, installed
 * Chromium) the general Retry may run the form again. The form channel re-checks dedup, the daily
 * cap and unconfirmed rows itself. `validation_error` follows a click and `unconfirmed_submit` may
 * have gone through, so neither is here: they have "Retry form once" and "Mark as done".
 */
export const RETRYABLE_HANDOFF_REASONS: ReadonlySet<string> = new Set([
  "captcha",
  "login_required",
  "register_required",
  "account_creation_disabled",
  "practice_mode",
  "verification_timeout",
  "verification_failed",
  "registration_failed",
  "registration_incomplete",
  "login_failed",
  "cross_site_redirect",
  "combined_application_form",
  "not_found",
  "linkedin",
  "browser_unavailable",
  // The codes the form channel actually stores for the "not_found" and "linkedin" blockers, and
  // for a sign-in that needs the setup page finished first.
  "form_not_found",
  "linkedin_only",
  "setup_required",
]);

function retryableHandoff(memo: ChannelMemo | undefined): boolean {
  return memo?.state === "needs_user" && memo.reason !== null && RETRYABLE_HANDOFF_REASONS.has(memo.reason);
}

/**
 * Portal hand-offs the general Retry may queue again: found before anything was filled or clicked,
 * and fixed by the user outside the tool (logging in to the portal). Other portal hand-offs need a
 * person on the page, or may follow a click.
 */
export const RETRYABLE_PORTAL_HANDOFF_REASONS: ReadonlySet<string> = new Set(["portal_login_required"]);

function retryablePortalHandoff(memo: ChannelMemo | undefined): boolean {
  return memo?.state === "needs_user" && memo.reason !== null && RETRYABLE_PORTAL_HANDOFF_REASONS.has(memo.reason);
}

/**
 * What the job page button does for this job, or null when there is none. A practised job can be
 * sent for real, but only once practice mode is off. Pass the job's applications when they are at
 * hand: a hand-off is then not offered as retryable once any form submit of the job was unconfirmed
 * (only "Retry form once" may touch that form).
 */
export function retryKind(
  job: JobRow,
  practiceMode: boolean,
  applications?: ApplicationRow[],
): "retry" | "send_for_real" | null {
  if (job.state === "practiced") return practiceMode ? null : "send_for_real";
  const channels = parsePendingData(job.pendingData)?.channels;
  // Read from the applications when given: once a portal submit may have gone out, only "Retry portal once" touches it.
  const portalUnconfirmed = applications !== undefined && unconfirmedPortalRows(applications).length > 0;
  if (job.state === "needs_user") {
    const form = retryableHandoff(channels?.form) && !(applications && formRetriesAfterUnconfirmed(applications) !== null);
    const portal = retryablePortalHandoff(channels?.portal) && !portalUnconfirmed;
    return form || portal ? "retry" : null;
  }
  if (job.state === "ready") return job.reason === "daily_cap" ? "retry" : null;
  if (job.state !== "failed") return null;
  const memos = [channels?.email, channels?.form, channels?.portal];
  // Without a channel memo that explains the failure (Phase 1 rows, a crash), the Phase 1 rule applies.
  if (!channels || !memos.some((m) => m?.state === "failed")) {
    return job.reason !== FACT_CHECK_UNRESOLVED ? "retry" : null;
  }
  const retryable =
    retryableChannel("email", channels.email) ||
    retryableChannel("form", channels.form) ||
    (retryableChannel("portal", channels.portal) && !portalUnconfirmed);
  return retryable ? "retry" : null;
}

type Outcome = {
  state: JobRow["state"];
  reason: string | null;
  pendingQuestion?: string | null;
  pendingData?: PendingData | null;
};

function normaliseText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

// Company and role are the identity of a job. When the model could not read either,
// fall back to the post text so unrelated unknown jobs do not all share the key "|".
export function dedupKeyFor(triage: Triage, sourceText: string): string {
  const key = makeDedupKey(triage.company, triage.role);
  if (key !== "|") return key;
  const text = normaliseText(triage.postText) || normaliseText(sourceText);
  return `post:${crypto.createHash("sha256").update(text).digest("hex")}`;
}

function clampScore(score: number): number {
  if (Number.isNaN(score)) return 0;
  return Math.min(100, Math.max(0, score));
}

export function chooseResume(profile: Profile, triage: Triage): Profile["resumes"][number] | null {
  return profile.resumes.find((r) => r.id === triage.resumeId) ?? profile.resumes[0] ?? null;
}

function storedTriage(job: JobRow): Triage {
  if (job.triageJson === null) throw new Error(`Job ${job.id} has no stored triage`);
  return TriageSchema.parse(JSON.parse(job.triageJson));
}

function finish(deps: Pick<PipelineDeps, "repo">, jobId: number, outcome: Outcome): JobRow {
  return deps.repo.update(jobId, {
    state: outcome.state,
    reason: outcome.reason,
    pendingQuestion: outcome.pendingQuestion ?? null,
    pendingData: outcome.pendingData ? JSON.stringify(outcome.pendingData) : null,
  });
}

// Reasons are shown in the UI and stored, so unexpected errors never carry their raw message
// (it could echo configuration). Known error types already have safe, hand-written messages.
export function failureReason(err: unknown): string {
  if (err instanceof AiRefusalError || err instanceof EmailSendError) return err.message;
  if (err instanceof SetupRequiredError) return "Finish setup first.";
  if (
    err instanceof SubscriptionLimitError ||
    err instanceof ClaudeCodeNotLoggedInError ||
    err instanceof ClaudeCodeNotFoundError ||
    err instanceof ClaudeCodeLoginTypeError
  ) {
    return err.message;
  }
  if (err instanceof ClaudeCodeError && err.category === "model") {
    return "Claude Code did not accept the model. Check the model names in the settings.";
  }
  if (err instanceof ClaudeCodeError) return `Claude Code failed (${err.category}). Retry, or check the server log.`;
  // Anthropic SDK errors carry the server's message text, so only the kind (class or status) is used.
  if (err instanceof AuthenticationError) return "Claude rejected the API key. Check it on the setup page.";
  if (err instanceof PermissionDeniedError) return "This API key is not allowed to use the model.";
  if (err instanceof RateLimitError) return "Claude rate limit reached. Retry in a few minutes.";
  // Timeouts are connection errors too.
  if (err instanceof APIConnectionError) return "Could not reach Claude. Check the internet connection and retry.";
  if (err instanceof APIError) return `Claude API error (status ${err.status}).`;
  const name = err instanceof Error ? err.name : typeof err;
  // The stack frames locate the failure; the message line is left out because it could echo configuration.
  const frames = (err instanceof Error ? (err.stack ?? "") : "")
    .split("\n")
    .filter((line) => line.trimStart().startsWith("at "))
    .slice(0, 6);
  console.error(`Pipeline step failed unexpectedly (${name}).`, frames.join("\n"));
  return `Unexpected error (${name}). Check the server log.`;
}

async function guarded(deps: PipelineDeps, jobId: number, step: () => Promise<JobRow>): Promise<JobRow> {
  try {
    return await step();
  } catch (err) {
    return finish(deps, jobId, { state: "failed", reason: failureReason(err) });
  }
}

type Prepared = {
  draft: EmailDraft;
  resume: Profile["resumes"][number];
  attachmentPath: string;
};

type EmailResult = ChannelResult & { data?: QuestionData };

/** The email channel: pick recipients, then write, check and send (or practise) one email per recipient. */
async function emailChannel(job: JobRow, triage: Triage, deps: PipelineDeps): Promise<EmailResult> {
  const { repo, ai, sender, paths } = deps;
  const settings = deps.getSettings();
  const recipients = validRecipients(triage, job.sourceText);
  if (recipients.length === 0) return { state: "skipped", reason: "no_valid_recipient" };

  const dedupKey = job.dedupKey ?? dedupKeyFor(triage, job.sourceText);
  // Practice runs only block a repeat while practice mode is on; otherwise they must not stop the real send.
  const pending = recipients.filter(
    (to) => !repo.hasApplication(dedupKey, "email", to, settings.practiceMode),
  );
  if (pending.length === 0) {
    const own = repo.applicationsFor(job.id).filter((a) => a.channel === "email");
    if (own.some((a) => a.status === "sent")) return { state: "sent", reason: null };
    if (settings.practiceMode && own.some((a) => a.status === "practiced")) return { state: "practiced", reason: null };
    return { state: "skipped", reason: "duplicate" };
  }

  type Parked = { question: string; data?: QuestionData };
  // The model transcribes screenshots, so it would be both the source and the proof of an address.
  // A person has to confirm what was read before the first real send.
  if (job.sourceKind === "image" && !settings.practiceMode) {
    const confirmed = confirmedRecipients(job.sourceText);
    const unconfirmed = pending.filter((to) => !confirmed.has(to));
    if (unconfirmed.length > 0) {
      return {
        state: "needs_input",
        reason: null,
        question: `${RECIPIENT_CONFIRM_PREFIX}${unconfirmed.join(", ")}`,
        data: { kind: "recipient_confirm", addresses: unconfirmed },
      };
    }
  }

  let prepared: Prepared | Parked | { failed: string } | null = null;
  const prepare = async (): Promise<Prepared | Parked | { failed: string }> => {
    if (prepared) return prepared;
    if (job.factCheckRounds >= MAX_FACT_CHECK_ROUNDS) return (prepared = { failed: FACT_CHECK_UNRESOLVED });
    const profile = deps.getProfile();
    const resume = chooseResume(profile, triage);
    if (!resume) return (prepared = { question: NO_RESUME_QUESTION });
    const draft = await ai.writeEmail(triage, profile, resume.label);
    if (draft.unknownQuestion !== null) return (prepared = { question: draft.unknownQuestion });
    const check = factCheck(draft, profile, triage);
    if (!check.ok) {
      const rounds = job.factCheckRounds + 1;
      repo.update(job.id, { factCheckRounds: rounds });
      if (rounds >= MAX_FACT_CHECK_ROUNDS) return (prepared = { failed: FACT_CHECK_UNRESOLVED });
      return (prepared = {
        question: describeUnsupported(draft, check.unsupported),
        data: { kind: "fact_check", items: check.unsupported },
      });
    }
    return (prepared = { draft, resume, attachmentPath: resumePath(paths, resume.id) });
  };

  for (const to of pending) {
    if (!settings.practiceMode && repo.countSentToday("email", deps.now()) >= settings.dailyCaps.email) {
      return { state: "ready", reason: "daily_cap" };
    }

    const ready = await prepare();
    if ("failed" in ready) return { state: "failed", reason: ready.failed };
    if ("question" in ready) {
      return { state: "needs_input", reason: null, question: ready.question, ...(ready.data ? { data: ready.data } : {}) };
    }

    const { draft, resume, attachmentPath } = ready;
    const payload = {
      to,
      subject: draft.subject,
      body: draft.body,
      resumeId: resume.id,
      resumeLabel: resume.label,
      resumeFileName: resume.fileName,
      factsUsed: draft.factsUsed,
    };

    if (settings.practiceMode) {
      repo.recordApplication({
        jobId: job.id,
        channel: "email",
        target: to,
        status: "practiced",
        payloadJson: JSON.stringify(payload),
        error: null,
      });
      continue;
    }

    try {
      const { messageId } = await sender.send({
        to,
        subject: draft.subject,
        body: draft.body,
        attachment: { filename: resume.fileName, path: attachmentPath },
      });
      repo.recordApplication({
        jobId: job.id,
        channel: "email",
        target: to,
        status: "sent",
        payloadJson: JSON.stringify({ ...payload, messageId }),
        error: null,
      });
    } catch (err) {
      if (!(err instanceof EmailSendError)) throw err;
      repo.recordApplication({
        jobId: job.id,
        channel: "email",
        target: to,
        status: "failed",
        payloadJson: JSON.stringify(payload),
        error: err.message,
      });
      return { state: "failed", reason: err.message };
    }
  }

  return { state: settings.practiceMode ? "practiced" : "sent", reason: null };
}

/** For each channel: run it now, or reuse what its last run ended with. */
type ChannelPlan = { email: "run" | ChannelMemo; form: "run" | ChannelMemo; portal: "run" | ChannelMemo };

const RUN_ALL: ChannelPlan = { email: "run", form: "run", portal: "run" };

/** Options for the one-time retries by hand. */
type RunOptions = { form?: FormChannelOptions; portal?: PortalChannelOptions };

// The job takes the state of the most pressing channel.
const STATE_ORDER: ChannelResult["state"][] = [
  "needs_input",
  "needs_user",
  "failed",
  "ready",
  "sent",
  "practiced",
  "skipped",
];

type Ran = { name: ChannelName; result: EmailResult };

async function runChannel(run: () => Promise<EmailResult>): Promise<EmailResult> {
  try {
    return await run();
  } catch (err) {
    // One channel failing must not hide what the other one already did.
    return { state: "failed", reason: failureReason(err) };
  }
}

function aggregate(ran: Ran[]): { state: JobRow["state"]; reason: string | null } {
  const email = ran.find((r) => r.name === "email")?.result;
  if (ran.length === 1 && email) {
    // Email only: exactly the Phase 1 states and reasons.
    if (email.state !== "skipped") return { state: email.state, reason: email.reason };
    return { state: "dropped", reason: email.reason === "no_valid_recipient" ? "no_apply_path" : email.reason };
  }
  const top = STATE_ORDER.find((s) => ran.some((r) => r.result.state === s)) ?? "skipped";
  const state = top === "skipped" ? "dropped" : top;
  if (state === "ready") {
    // The daily sweep and the retry button look for exactly this reason; it wins over a queued portal task.
    const capped = ran.some((r) => r.result.state === "ready" && r.result.reason === "daily_cap");
    return { state, reason: capped ? "daily_cap" : (ran.find((r) => r.result.state === "ready")?.result.reason ?? "daily_cap") };
  }
  // A skipped channel only explains anything when nothing else happened.
  const parts = ran
    .filter((r) => r.result.reason !== null && (state === "dropped" || r.result.state !== "skipped"))
    .map((r) => `${r.name}: ${r.result.reason}`);
  return { state, reason: parts.length > 0 ? parts.join("; ") : null };
}

type Channels = NonNullable<PendingData["channels"]>;

/** The memo stored for each channel that ran; the portal's keeps its page. */
function channelsOf(ran: Ran[], portalUrl: string | null): Channels {
  const channels: Channels = {};
  for (const r of ran) {
    const memo = { state: r.result.state, reason: r.result.reason };
    if (r.name === "portal") channels.portal = { ...memo, url: portalUrl ?? "" };
    else channels[r.name] = memo;
  }
  return channels;
}

/** The stored channel memos as channel results, in the order the channels run. */
function ranFrom(channels: Channels): Ran[] {
  const ran: Ran[] = [];
  for (const name of ["email", "form", "portal"] as const) {
    const memo = channels[name];
    if (memo) ran.push({ name, result: { state: memo.state, reason: memo.reason } });
  }
  return ran;
}

/** How the portal channel ended for a job, as `decide` and the task clean-ups report it. */
export type PortalOutcome = {
  state: JobState;
  reason: string | null;
  /** The portal page of the task. */
  url: string;
  /** With `needs_input`: the question for the user and what kind it is. */
  question?: string;
  pending?: { kind: "fact_check"; items: string[] } | { kind: "question" };
};

function portalMemoState(state: JobState): ChannelMemo["state"] {
  switch (state) {
    case "sent":
    case "practiced":
    case "needs_input":
    case "needs_user":
    case "failed":
    case "ready":
      return state;
    case "dropped":
      return "skipped";
    case "new":
    case "expired":
      return "failed";
  }
}

/** The portal's memo while the email or form channel has the job's one open question. */
export const PORTAL_WAITING_FOR_OTHER_QUESTION = "portal_waiting_for_other_question";

/**
 * True when the job waits on a question that the email or form channel asked. A job has one open
 * question at a time, so a portal question must not replace it. Phase 1 questions (no stored
 * channel) all came from email.
 */
export function otherChannelQuestionOpen(job: JobRow): boolean {
  if (job.state !== "needs_input" || job.pendingQuestion === null) return false;
  const data = parsePendingData(job.pendingData);
  return (data?.channel ?? "email") !== "portal";
}

/**
 * Stores the portal channel's outcome on the job next to what the email and form channels
 * recorded, and gives the job the combined state, like a pipeline run does: a portal that sent
 * does not hide an email still waiting on the daily cap or on a question. A portal question is
 * stored as the job's question (channel `portal`), so the answer resumes the portal. When another
 * channel's question is open, that one stays, and the portal only notes that it waits: it runs
 * again (a new task) once that question is answered.
 */
export function recordPortalOutcome(deps: Pick<PipelineDeps, "repo">, job: JobRow, outcome: PortalOutcome): JobRow {
  const data = parsePendingData(job.pendingData);
  const waitsBehindOther = outcome.state === "needs_input" && otherChannelQuestionOpen(job);
  const memo = waitsBehindOther
    ? { state: "needs_input" as const, reason: PORTAL_WAITING_FOR_OTHER_QUESTION }
    : { state: portalMemoState(outcome.state), reason: outcome.reason };
  const channels: Channels = { ...data?.channels, portal: { ...memo, url: outcome.url } };
  const { state, reason } = aggregate(ranFrom(channels));
  if (outcome.state === "needs_input" && !waitsBehindOther) {
    return finish(deps, job.id, {
      state: "needs_input",
      reason,
      pendingQuestion: outcome.question ?? null,
      pendingData: { ...(outcome.pending ?? { kind: "question" }), channel: "portal", channels },
    });
  }
  // Another channel's question stays open.
  if (state === "needs_input" && job.pendingQuestion !== null && (data === null || data.kind !== "channels")) {
    const kept = data ?? { kind: "question" as const };
    return finish(deps, job.id, { state, reason, pendingQuestion: job.pendingQuestion, pendingData: { ...kept, channels } });
  }
  return finish(deps, job.id, { state, reason, pendingData: { kind: "channels", channels } });
}

/**
 * Runs (or reuses) the email channel, then the form channel when the post has apply links, then the
 * portal channel when the post is on an allowlisted portal, and stores the combined state. The
 * first channel with a question gets to ask it; the others are re-run after the answer if they
 * were waiting for input too.
 */
async function runChannels(
  job: JobRow,
  triage: Triage,
  deps: PipelineDeps,
  plan: ChannelPlan,
  opts: RunOptions = {},
): Promise<JobRow> {
  const ran: Ran[] = [];
  const email = plan.email === "run" ? await runChannel(() => emailChannel(job, triage, deps)) : plan.email;
  ran.push({ name: "email", result: email });
  const active = portalActive(deps);
  const portalUrl = portalUrlOf(job, triage);
  // The portal's own pages are the extension's: the career-form browser never opens them.
  const formTriage =
    active && portalUrl !== null ? { ...triage, applyUrls: triage.applyUrls.filter((u) => !isPortalSiteUrl(u)) } : triage;
  if (formTriage.applyUrls.length > 0) {
    const fresh = deps.repo.get(job.id) ?? job;
    const form = plan.form === "run" ? await runChannel(() => applyViaForm(fresh, formTriage, deps, opts.form)) : plan.form;
    ran.push({ name: "form", result: form });
  }
  // With portal apply off (or no task queue), nothing new is queued, but an earlier portal result is kept.
  if (portalUrl !== null && (active || plan.portal !== "run")) {
    const fresh = deps.repo.get(job.id) ?? job;
    const portal =
      plan.portal === "run" ? await runChannel(() => portalChannel(fresh, triage, deps, portalUrl, opts.portal)) : plan.portal;
    ran.push({ name: "portal", result: portal });
  }

  const { state, reason } = aggregate(ran);
  const memo = { channels: channelsOf(ran, portalUrl) };

  const asking = state === "needs_input" ? ran.find((r) => r.result.state === "needs_input") : undefined;
  if (!asking) return finish(deps, job.id, { state, reason, pendingData: { kind: "channels", ...memo } });

  const { result } = asking;
  const question: QuestionData | { kind: "question" } = result.data
    ? result.data
    : result.factCheckItems
      ? { kind: "fact_check", items: result.factCheckItems }
      : { kind: "question" };
  return finish(deps, job.id, {
    state,
    reason,
    pendingQuestion: result.question ?? null,
    pendingData: { ...question, channel: asking.name, ...memo },
  });
}

// The web server handles requests concurrently (double clicks, a retry overlapping the hourly
// sweep). The dedup check and the send are separated by awaits, so every pipeline run is
// serialised: the next run only starts after the previous one has recorded its application.
let queue: Promise<unknown> = Promise.resolve();
let accepting = true;

/** Thrown for work handed to the pipeline after shutdown began. */
export class PipelineClosedError extends Error {
  constructor() {
    super("The app is shutting down; the job was not started.");
    this.name = "PipelineClosedError";
  }
}

export function exclusive<T>(run: () => Promise<T>): Promise<T> {
  if (!accepting) return Promise.reject(new PipelineClosedError());
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}

/**
 * Runs one pipeline step in the queue, then tells deps.onStateChange about the row it stored. The
 * hook is called after the queue has released this run, never inside it: a hook that starts
 * pipeline work (a Telegram button) would otherwise wait on itself. A run that throws (refused,
 * shutting down) changed nothing, so the hook is not called.
 */
async function exclusiveRun(deps: PipelineDeps, run: () => Promise<JobRow>): Promise<JobRow> {
  const job = await exclusive(run);
  await tellStateChange(deps, job);
  return job;
}

export async function tellStateChange(deps: PipelineDeps, job: JobRow): Promise<void> {
  if (!deps.onStateChange) return;
  try {
    await deps.onStateChange(job);
  } catch (err) {
    // The class only: a message could quote a token, a URL or the user's text.
    console.error(`The job state-change hook failed (${err instanceof Error ? err.name : typeof err}).`);
  }
}

/**
 * For shutdown: refuses new pipeline work from now on and waits for the runs already queued.
 * True when they all finished within `timeoutMs`, false when time ran out first.
 */
export async function drainPipeline(timeoutMs: number): Promise<boolean> {
  accepting = false;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([queue.then(() => true as const), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

const INTERRUPTED_DETAIL =
  "The app stopped while this form was being sent, so the result is unknown. The application may have gone through; check the site before trying again.";

/**
 * For startup: a form or portal row still `submitting` belongs to a run the process never finished
 * (a crash, a kill). The click may have sent the application, so the row becomes an unconfirmed
 * submit and its job a failed one that only "Retry form once" / "Retry portal once" or "Mark as
 * done" can move on. Returns how many rows were found.
 */
export function recoverInterruptedSubmits(repo: JobRepo): number {
  const rows = repo.submittingApplications();
  for (const row of rows) {
    let payload: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(row.payloadJson);
      if (parsed && typeof parsed === "object") payload = parsed as Record<string, unknown>;
    } catch {
      // The row is rewritten with a readable payload below.
    }
    repo.updateApplication(row.id, {
      status: "failed",
      payloadJson: JSON.stringify({ ...payload, outcome: "unconfirmed", detail: INTERRUPTED_DETAIL }),
      error: UNCONFIRMED_SUBMIT,
    });
    const job = repo.get(row.jobId);
    if (!job) continue;
    if (row.channel === "portal") {
      const url = typeof payload["url"] === "string" ? payload["url"] : row.target;
      recordPortalOutcome({ repo }, job, { state: "failed", reason: UNCONFIRMED_SUBMIT, url });
      continue;
    }
    const { form: _replaced, ...others } = parsePendingData(job.pendingData)?.channels ?? {};
    repo.update(job.id, {
      state: "failed",
      reason: `form: ${UNCONFIRMED_SUBMIT}`,
      pendingQuestion: null,
      pendingData: JSON.stringify({
        kind: "channels",
        channels: { ...others, form: { state: "failed", reason: UNCONFIRMED_SUBMIT } },
      } satisfies PendingData),
    });
  }
  return rows.length;
}

function mustGetJob(jobId: number, deps: PipelineDeps): JobRow {
  const job = deps.repo.get(jobId);
  if (!job) throw new Error(`Job ${jobId} not found`);
  return job;
}

export function processJob(jobId: number, input: JobInput, deps: PipelineDeps): Promise<JobRow> {
  return exclusiveRun(deps, () => processJobNow(jobId, input, deps));
}

/**
 * D2: some boards (Himalayas, Jobicy) allow applying only through their own link. Their jobs keep
 * exactly that link and no email address, whatever triage read from the description.
 */
function applyListingPolicy(triage: Triage, jobId: number, deps: PipelineDeps): Triage {
  const listing = deps.searchHits?.hitForJob(jobId)?.listing;
  if (listing?.applyPolicy !== "listing_only") return triage;
  return { ...triage, applyUrls: listing.applyUrl ? [listing.applyUrl] : [], contactEmails: [] };
}

async function processJobNow(jobId: number, input: JobInput, deps: PipelineDeps): Promise<JobRow> {
  const initial = mustGetJob(jobId, deps);
  const practiceMode = deps.getSettings().practiceMode;
  return guarded(deps, jobId, async () => {
    // An exact re-paste is caught before triage, so it cannot slip through on a differently
    // worded company or role from the model (and costs no AI call).
    if (initial.sourceKind !== "image" && deps.repo.appliedWithSameSource(initial.sourceText, jobId, practiceMode)) {
      return finish(deps, jobId, { state: "dropped", reason: "duplicate" });
    }

    let triage = await deps.ai.triage(input, deps.getProfile());
    if (initial.origin === "search") triage = applyListingPolicy(triage, jobId, deps);

    // The key must be stored before any application lookup: hasApplication joins through it.
    const dedupKey = dedupKeyFor(triage, initial.sourceText);
    const job = deps.repo.update(jobId, { triageJson: JSON.stringify(triage), dedupKey });

    // D8: a found job never runs beside another copy of the same job, whatever state that copy is in.
    if (initial.origin === "search" && deps.repo.findByDedupKey(dedupKey, jobId) !== null) {
      return finish(deps, jobId, { state: "dropped", reason: "duplicate" });
    }

    if (deps.repo.appliedElsewhere(dedupKey, jobId, practiceMode)) {
      return finish(deps, jobId, { state: "dropped", reason: "duplicate" });
    }

    if (clampScore(triage.fitScore) < deps.getSettings().fitThreshold) {
      return finish(deps, jobId, { state: "dropped", reason: `low_fit: ${triage.fitReason}` });
    }

    return runChannels(job, triage, deps, RUN_ALL);
  });
}

/**
 * Thrown by answerQuestion when the caller named the question it answers (expectedQuestion) and the
 * job is no longer parked on exactly that one. Nothing was saved and no pipeline step ran.
 */
export class StaleAnswerError extends Error {
  constructor() {
    super("That question is no longer open");
    this.name = "StaleAnswerError";
  }
}

export type AnswerOptions = {
  /**
   * The question text the answer was given for. Checked inside the pipeline queue, where an answer
   * that waited behind other runs may find the job on a different question by now. Left out, the
   * answer goes to whatever question is open (the job page form).
   */
  expectedQuestion?: string;
};

export function answerQuestion(
  jobId: number,
  answer: string,
  deps: PipelineDeps,
  opts: AnswerOptions = {},
): Promise<JobRow> {
  return exclusiveRun(deps, () => answerQuestionNow(jobId, answer, deps, opts));
}

/** After an answer: the asking channel runs again, and so does any other channel that was waiting. */
function resumePlan(data: PendingData | null, override?: Partial<ChannelPlan>): ChannelPlan {
  const asking = data?.channel ?? "email";
  const reuse = (name: ChannelName): "run" | ChannelMemo => {
    const memo = data?.channels?.[name];
    return name === asking || !memo || memo.state === "needs_input" ? "run" : memo;
  };
  return { email: reuse("email"), form: reuse("form"), portal: reuse("portal"), ...override };
}

async function answerQuestionNow(
  jobId: number,
  answer: string,
  deps: PipelineDeps,
  opts: AnswerOptions,
): Promise<JobRow> {
  const job = mustGetJob(jobId, deps);
  if (job.state !== "needs_input" || job.pendingQuestion === null) {
    if (opts.expectedQuestion !== undefined) throw new StaleAnswerError();
    throw new Error(`Job ${jobId} is not waiting for an answer`);
  }
  if (opts.expectedQuestion !== undefined && opts.expectedQuestion !== job.pendingQuestion) throw new StaleAnswerError();
  const data = parsePendingData(job.pendingData);
  if (data?.kind === "recipient_confirm") {
    if (!isAffirmative(answer)) {
      const cleared = deps.repo.update(jobId, { pendingQuestion: null, pendingData: null });
      const plan = resumePlan(data, { email: { state: "skipped", reason: "recipient_not_confirmed" } });
      return guarded(deps, jobId, () => runChannels(cleared, storedTriage(cleared), deps, plan));
    }
    // The stored text now holds the addresses in user-confirmed form, which validRecipients accepts.
    const confirmedText = `${job.sourceText}\n${USER_CONFIRMED_MARKER}${data.addresses.join(", ")}`;
    const confirmedJob = deps.repo.update(jobId, { sourceText: confirmedText, pendingQuestion: null, pendingData: null });
    return guarded(deps, jobId, () => runChannels(confirmedJob, storedTriage(confirmedJob), deps, resumePlan(data)));
  }
  if (data?.kind === "fact_check") {
    // A yes turns the flagged values into profile facts; anything else is kept as typed so the
    // writer sees it. factCheck ignores such answers, so a "no" can never approve a claim.
    const items = data.items.join(", ");
    const stored = isAffirmative(answer) ? `${CONFIRMED_ANSWER_PREFIX}${items}` : answer;
    saveAnswer(deps.paths, `${FACT_CHECK_QUESTION_PREFIX} ${items}`, stored);
  } else if (job.pendingQuestion !== NO_RESUME_QUESTION) {
    saveAnswer(deps.paths, job.pendingQuestion, answer);
  }
  const cleared = deps.repo.update(jobId, { pendingQuestion: null, pendingData: null });
  return guarded(deps, jobId, () => runChannels(cleared, storedTriage(cleared), deps, resumePlan(data)));
}

/** The reason an unanswered job is closed with (D6). */
export const EXPIRED_REASON = "no_answer_7d";

/**
 * The sweep's expiry (D6): closes a job that has waited on the user since `staleBefore` or longer.
 * The job is read again inside the pipeline queue, so an answer or button press that was queued
 * first (and moved the job on, or started a new wait) wins: then nothing changes and this returns
 * null. The hook is told afterwards, like after any other run.
 */
export async function expireJob(jobId: number, deps: PipelineDeps, opts: { staleBefore: Date }): Promise<JobRow | null> {
  const expired = await exclusive(async (): Promise<JobRow | null> => {
    const job = deps.repo.get(jobId);
    if (!job || (job.state !== "needs_input" && job.state !== "needs_user")) return null;
    if (waitingSince(job) > opts.staleBefore.toISOString()) return null;
    return deps.repo.update(jobId, { state: "expired", reason: EXPIRED_REASON, pendingQuestion: null, pendingData: null });
  });
  if (expired) await tellStateChange(deps, expired);
  return expired;
}

/** A retry that cannot happen; the message is safe to show to the user. */
export class RetryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryError";
  }
}

/**
 * True when the user may retry the career form by hand: the job failed and its form submit was
 * unconfirmed with no manual attempt since. Read from the applications table, the same source
 * applyViaForm enforces the limit from, so a lost pending memo cannot hand out a second retry.
 * Never while practice mode is on: a practice run would only fill the form, and the one real
 * retry must stay for when practice mode is off (M1).
 */
export function canRetryFormOnce(job: JobRow, applications: ApplicationRow[], practiceMode: boolean): boolean {
  return !practiceMode && job.state === "failed" && formRetriesAfterUnconfirmed(applications) === 0;
}

/** The "Retry form once" button: runs the form channel again and leaves the email channel as it was. */
export function retryFormOnce(jobId: number, deps: PipelineDeps): Promise<JobRow> {
  return exclusiveRun(deps, () => retryFormOnceNow(jobId, deps));
}

async function retryFormOnceNow(jobId: number, deps: PipelineDeps): Promise<JobRow> {
  const job = mustGetJob(jobId, deps);
  if (deps.getSettings().practiceMode) {
    throw new RetryError("Turn practice mode off in Setup first: Retry form once is for a real submit.");
  }
  if (!canRetryFormOnce(job, deps.repo.applicationsFor(jobId), false)) {
    throw new RetryError("The form can't be retried: it did not end unconfirmed, or its one retry is used.");
  }
  const channels = parsePendingData(job.pendingData)?.channels;
  const plan: ChannelPlan = { email: channels?.email ?? SKIPPED, form: "run", portal: channels?.portal ?? SKIPPED };
  return guarded(deps, jobId, () =>
    runChannels(job, storedTriage(job), deps, plan, { form: { allowUnconfirmedRetry: true } }),
  );
}

const SKIPPED: ChannelMemo = { state: "skipped", reason: null };

/**
 * True when the user may retry the portal application by hand: the job failed, a portal submit of
 * it may have gone through (unconfirmed), and "Retry portal once" was not used yet. Read from the
 * applications table, like the form's one retry. Never while practice mode is on.
 */
export function canRetryPortalOnce(job: JobRow, applications: ApplicationRow[], practiceMode: boolean): boolean {
  return (
    !practiceMode &&
    job.state === "failed" &&
    unconfirmedPortalRows(applications).length > 0 &&
    !portalRetryUsed(applications)
  );
}

/**
 * The "Retry portal once" button: queues one new portal task for a job whose portal submit was
 * unconfirmed (the user checked the portal and it did not go through). The email and form
 * channels stay as they were. Throws RetryError when it is not allowed.
 */
export function retryPortalOnce(jobId: number, deps: PipelineDeps): Promise<JobRow> {
  return exclusiveRun(deps, () => retryPortalOnceNow(jobId, deps));
}

async function retryPortalOnceNow(jobId: number, deps: PipelineDeps): Promise<JobRow> {
  const job = mustGetJob(jobId, deps);
  if (deps.getSettings().practiceMode) {
    throw new RetryError("Turn practice mode off in Setup first: Retry portal once is for a real application.");
  }
  if (!portalActive(deps)) throw new RetryError("Turn portal applications on in Setup first.");
  if (!canRetryPortalOnce(job, deps.repo.applicationsFor(jobId), false)) {
    throw new RetryError("The portal application can't be retried: it did not end unconfirmed, or its one retry is used.");
  }
  const triage = storedTriage(job);
  if (portalUrlOf(job, triage) === null) throw new RetryError("This job has no portal page to retry.");
  const channels = parsePendingData(job.pendingData)?.channels;
  const plan: ChannelPlan = { email: channels?.email ?? SKIPPED, form: channels?.form ?? SKIPPED, portal: "run" };
  return guarded(deps, jobId, () => runChannels(job, triage, deps, plan, { portal: { allowUnconfirmedRetry: true } }));
}

/**
 * Runs the career-form channel of a job now and keeps what the email channel recorded. Used when a
 * portal page points to the company's own site (the portal hand-off adds that link to the job's
 * apply links first): the portal is recorded as handed over, so it is not queued again. The form
 * channel applies its own dedup, cap and unconfirmed-submit rules.
 */
export function runFormChannel(jobId: number, deps: PipelineDeps): Promise<JobRow> {
  return exclusiveRun(deps, async () => {
    const job = mustGetJob(jobId, deps);
    const email = parsePendingData(job.pendingData)?.channels?.email ?? SKIPPED;
    const plan: ChannelPlan = { email, form: "run", portal: { state: "skipped", reason: PORTAL_HANDED_TO_FORM } };
    return guarded(deps, jobId, () => runChannels(job, storedTriage(job), deps, plan));
  });
}

/**
 * The user may record an application as done by hand when the tool handed it over, or when a form
 * or portal submit was unconfirmed and they checked the site themselves (D4).
 */
export function canMarkDone(job: JobRow, applications: ApplicationRow[]): boolean {
  if (job.state === "needs_user") return true;
  if (job.state !== "failed") return false;
  return formRetriesAfterUnconfirmed(applications) !== null || portalAwaitsCheck(job, applications);
}

/** The portal channel failed with a submit that may have gone out, and the user has not recorded it yet. */
function portalAwaitsCheck(job: JobRow, applications: ApplicationRow[]): boolean {
  return parsePendingData(job.pendingData)?.channels?.portal?.state === "failed" && unconfirmedPortalRows(applications).length > 0;
}

/**
 * Which channel handed the job over: the one "Mark as done" records, the form when unsure (Phase 2).
 * The job page and the Telegram hand-off use this same rule to show the portal hand-off.
 */
export function handoverChannel(job: JobRow, applications: ApplicationRow[]): "form" | "portal" {
  const channels = parsePendingData(job.pendingData)?.channels;
  if (job.state === "needs_user") {
    return channels?.form?.state !== "needs_user" && channels?.portal?.state === "needs_user" ? "portal" : "form";
  }
  if (channels?.form?.state === "failed" && channels.form.reason === UNCONFIRMED_SUBMIT) return "form";
  return portalAwaitsCheck(job, applications) ? "portal" : "form";
}

/**
 * The form target "Mark as done" records: the job's apply link as the form channel stores it
 * (D5), or "manual" when the job has no link the form channel could open.
 */
function markDoneTarget(job: JobRow): string {
  const parsed = TriageSchema.safeParse(parseJsonOrNull(job.triageJson));
  const link = parsed.success ? pickApplyUrl(parsed.data.applyUrls) : null;
  return link ? formTarget(link) : "manual";
}

function parseJsonOrNull(json: string | null): unknown {
  if (json === null) return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/**
 * "Mark as done" (the job page and the Telegram button): records the application the tool handed
 * over (the form, or the portal when the portal handed it over) as sent by the user and sets only
 * that channel to sent/done_by_user. What the other channels recorded stays, so a capped or failed
 * email still waits for the sweep or the Retry button. Runs in the pipeline queue, so it never
 * interleaves with a run of the same job. Throws RetryError when the job is not waiting for the user.
 */
export function markFormDone(jobId: number, deps: PipelineDeps): Promise<JobRow> {
  return exclusiveRun(deps, async () => {
    const job = mustGetJob(jobId, deps);
    const applications = deps.repo.applicationsFor(jobId);
    if (!canMarkDone(job, applications)) throw new RetryError("This job is not waiting for you.");
    const channel = handoverChannel(job, applications);
    const current = parsePendingData(job.pendingData)?.channels ?? {};
    const done = { state: "sent" as const, reason: "done_by_user" };
    const portalUrl = channel === "portal" ? (current.portal?.url ?? portalUrlOfJob(job)) : null;
    // Recorded as sent so dedup sees it; countSentToday leaves it out of the daily cap because of markedByUser.
    deps.repo.recordApplication({
      jobId,
      channel,
      target: channel === "form" ? markDoneTarget(job) : portalTarget(portalUrl),
      status: "sent",
      payloadJson: JSON.stringify({ markedByUser: true }),
      error: null,
    });
    const channels: Channels =
      channel === "form" ? { ...current, form: done } : { ...current, portal: { ...done, url: portalUrl ?? "" } };
    const { state, reason } = aggregate(ranFrom(channels));
    return finish(deps, jobId, { state, reason, pendingData: { kind: "channels", channels } });
  });
}

function portalUrlOfJob(job: JobRow): string | null {
  const parsed = TriageSchema.safeParse(parseJsonOrNull(job.triageJson));
  return parsed.success ? portalUrlOf(job, parsed.data) : null;
}

/** The portal target "Mark as done" records, the same way decide stores it (or "manual"). */
function portalTarget(url: string | null): string {
  if (url === null) return "manual";
  try {
    return formTarget(new URL(url));
  } catch {
    return "manual";
  }
}

export function retryJob(jobId: number, deps: PipelineDeps): Promise<JobRow> {
  return exclusiveRun(deps, () => retryJobNow(jobId, deps));
}

async function retryJobNow(jobId: number, deps: PipelineDeps): Promise<JobRow> {
  const job = mustGetJob(jobId, deps);
  if (retryKind(job, deps.getSettings().practiceMode, deps.repo.applicationsFor(jobId)) === null) {
    throw new RetryError(`Job ${jobId} cannot be retried from state ${job.state}`);
  }

  if (job.triageJson === null) {
    // Failed before triage finished: there is nothing to resume from, so run the whole flow again.
    if (job.sourceKind === "image") {
      throw new RetryError("Re-upload the screenshot: the image is not stored, so this job cannot be retried.");
    }
    return processJobNow(jobId, { kind: "text", text: job.sourceText, url: job.sourceUrl }, deps);
  }

  // Channels that already sent, were skipped, or wait for the user keep their result; each channel
  // re-checks its own dedup, cap and fact-check limits when it runs.
  const memos = parsePendingData(job.pendingData)?.channels;
  const again = (memo: ChannelMemo | undefined): "run" | ChannelMemo =>
    !memo || memo.state === "failed" || memo.state === "ready" || memo.state === "practiced" ? "run" : memo;
  // D4: once a form submit of this job was unconfirmed, this retry (the general button, the daily
  // sweep) never touches the form again; only retryFormOnce may. Read from the applications table,
  // so a lost memo cannot open the form either.
  // A memo that would otherwise re-run (a form retry that hit the cap) goes back to unconfirmed, so
  // the job shows "Retry form once" again instead of waiting on the sweep forever.
  const applications = deps.repo.applicationsFor(jobId);
  const unconfirmed = formRetriesAfterUnconfirmed(applications) !== null;
  const kept = (memo: ChannelMemo | undefined): ChannelMemo =>
    memo && (memo.state === "failed" || again(memo) !== "run") ? memo : { state: "failed", reason: UNCONFIRMED_SUBMIT };
  // A hand-off found before any submit click runs again: the user may have fixed the cause.
  const form = unconfirmed ? kept(memos?.form) : retryableHandoff(memos?.form) ? "run" : again(memos?.form);
  // The same for the portal: a submit that may have gone out is only ever retried by "Retry portal once".
  const portalUnconfirmed = unconfirmedPortalRows(applications).length > 0;
  const portal = portalUnconfirmed
    ? kept(memos?.portal)
    : retryablePortalHandoff(memos?.portal)
      ? "run"
      : again(memos?.portal);
  const plan: ChannelPlan = { email: again(memos?.email), form, portal };
  return guarded(deps, jobId, () => runChannels(job, storedTriage(job), deps, plan));
}
