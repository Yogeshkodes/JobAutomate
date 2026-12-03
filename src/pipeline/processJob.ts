import crypto from "node:crypto";
import {
  APIConnectionError,
  APIError,
  AuthenticationError,
  PermissionDeniedError,
  RateLimitError,
} from "@anthropic-ai/sdk";
import { z } from "zod";
import { AiRefusalError, SetupRequiredError, TriageSchema, type Ai, type EmailDraft, type Triage } from "../ai/types.js";
import { EmailSendError, type EmailSender } from "../apply/emailSender.js";
import type { Paths } from "../config/paths.js";
import type { Settings } from "../config/settings.js";
import type { JobRepo, JobRow } from "../db/jobs.js";
import { makeDedupKey } from "../db/jobs.js";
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
import type { Profile } from "../profile/schema.js";
import { resumePath, saveAnswer } from "../profile/store.js";

export type PipelineDeps = {
  repo: JobRepo;
  ai: Ai;
  sender: EmailSender;
  paths: Paths;
  getProfile(): Profile;
  getSettings(): Settings;
  now(): Date;
};

export const NO_RESUME_QUESTION = "Upload at least one resume";
export { FACT_CHECK_QUESTION_PREFIX };
export const RECIPIENT_CONFIRM_PREFIX = "Confirm the email address(es) read from the screenshot: ";

/** A job that fails the fact check this many times stops asking and fails (no more AI calls). */
const MAX_FACT_CHECK_ROUNDS = 3;
export const FACT_CHECK_UNRESOLVED = "fact_check_unresolved";

/**
 * Machine-readable details of a parked question, stored as JSON in jobs.pending_data so the
 * question type is never recovered by parsing the displayed text.
 */
const PendingDataSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fact_check"), items: z.array(z.string()) }),
  z.object({ kind: z.literal("recipient_confirm"), addresses: z.array(z.string()) }),
]);
type PendingData = z.infer<typeof PendingDataSchema>;

function parsePendingData(json: string | null): PendingData | null {
  if (json === null) return null;
  try {
    const parsed = PendingDataSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Which kind of confirmation question a needs_input job is parked on, or null for a plain question. */
export function pendingKindOf(job: JobRow): PendingData["kind"] | null {
  return parsePendingData(job.pendingData)?.kind ?? null;
}

/**
 * What the job page button does for this job, or null when there is none. A practised job can be
 * sent for real, but only once practice mode is off.
 */
export function retryKind(job: JobRow, practiceMode: boolean): "retry" | "send_for_real" | null {
  if (job.state === "practiced") return practiceMode ? null : "send_for_real";
  const retryable =
    (job.state === "failed" && job.reason !== FACT_CHECK_UNRESOLVED) ||
    (job.state === "ready" && job.reason === "daily_cap");
  return retryable ? "retry" : null;
}

// Whole first word only, so "yo" and "yesterday" are not a yes.
const AFFIRMATIVE_RE = /^\s*(?:yes|y|haan|ha|confirm|confirmed|correct|true)\b/i;

function isAffirmative(answer: string): boolean {
  return AFFIRMATIVE_RE.test(answer);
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
function dedupKeyFor(triage: Triage, sourceText: string): string {
  const key = makeDedupKey(triage.company, triage.role);
  if (key !== "|") return key;
  const text = normaliseText(triage.postText) || normaliseText(sourceText);
  return `post:${crypto.createHash("sha256").update(text).digest("hex")}`;
}

function clampScore(score: number): number {
  if (Number.isNaN(score)) return 0;
  return Math.min(100, Math.max(0, score));
}

function chooseResume(profile: Profile, triage: Triage): Profile["resumes"][number] | null {
  return profile.resumes.find((r) => r.id === triage.resumeId) ?? profile.resumes[0] ?? null;
}

function storedTriage(job: JobRow): Triage {
  if (job.triageJson === null) throw new Error(`Job ${job.id} has no stored triage`);
  return TriageSchema.parse(JSON.parse(job.triageJson));
}

function finish(deps: PipelineDeps, jobId: number, outcome: Outcome): JobRow {
  return deps.repo.update(jobId, {
    state: outcome.state,
    reason: outcome.reason,
    pendingQuestion: outcome.pendingQuestion ?? null,
    pendingData: outcome.pendingData ? JSON.stringify(outcome.pendingData) : null,
  });
}

// Reasons are shown in the UI and stored, so unexpected errors never carry their raw message
// (it could echo configuration). Known error types already have safe, hand-written messages.
function failureReason(err: unknown): string {
  if (err instanceof AiRefusalError || err instanceof EmailSendError) return err.message;
  if (err instanceof SetupRequiredError) return "Finish setup first.";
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

/** Steps 3 and 4: pick recipients, then write, check and send (or practise) one email per recipient. */
async function deliver(job: JobRow, triage: Triage, deps: PipelineDeps): Promise<JobRow> {
  const { repo, ai, sender, paths } = deps;
  const settings = deps.getSettings();
  const recipients = validRecipients(triage, job.sourceText);

  if (recipients.length === 0) {
    return triage.applyUrls.length === 0
      ? finish(deps, job.id, { state: "dropped", reason: "no_apply_path" })
      : finish(deps, job.id, { state: "ready", reason: "career_form_pending" });
  }

  const dedupKey = job.dedupKey ?? dedupKeyFor(triage, job.sourceText);
  // Practice runs only block a repeat while practice mode is on; otherwise they must not stop the real send.
  const pending = recipients.filter(
    (to) => !repo.hasApplication(dedupKey, "email", to, settings.practiceMode),
  );
  if (pending.length === 0) {
    const own = repo.applicationsFor(job.id);
    if (own.some((a) => a.status === "sent")) return finish(deps, job.id, { state: "sent", reason: null });
    if (settings.practiceMode && own.some((a) => a.status === "practiced")) {
      return finish(deps, job.id, { state: "practiced", reason: null });
    }
    return finish(deps, job.id, { state: "dropped", reason: "duplicate" });
  }

  type Parked = { question: string; data?: PendingData };
  // The model transcribes screenshots, so it would be both the source and the proof of an address.
  // A person has to confirm what was read before the first real send.
  if (job.sourceKind === "image" && !settings.practiceMode) {
    const confirmed = confirmedRecipients(job.sourceText);
    const unconfirmed = pending.filter((to) => !confirmed.has(to));
    if (unconfirmed.length > 0) {
      return finish(deps, job.id, {
        state: "needs_input",
        reason: null,
        pendingQuestion: `${RECIPIENT_CONFIRM_PREFIX}${unconfirmed.join(", ")}`,
        pendingData: { kind: "recipient_confirm", addresses: unconfirmed },
      });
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
      return finish(deps, job.id, { state: "ready", reason: "daily_cap" });
    }

    const ready = await prepare();
    if ("failed" in ready) return finish(deps, job.id, { state: "failed", reason: ready.failed });
    if ("question" in ready) {
      return finish(deps, job.id, {
        state: "needs_input",
        reason: null,
        pendingQuestion: ready.question,
        pendingData: ready.data ?? null,
      });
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
      return finish(deps, job.id, { state: "failed", reason: err.message });
    }
  }

  return finish(deps, job.id, { state: settings.practiceMode ? "practiced" : "sent", reason: null });
}

// The web server handles requests concurrently (double clicks, a retry overlapping the hourly
// sweep). The dedup check and the send are separated by awaits, so every pipeline run is
// serialised: the next run only starts after the previous one has recorded its application.
let queue: Promise<unknown> = Promise.resolve();

function exclusive<T>(run: () => Promise<T>): Promise<T> {
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}

function mustGetJob(jobId: number, deps: PipelineDeps): JobRow {
  const job = deps.repo.get(jobId);
  if (!job) throw new Error(`Job ${jobId} not found`);
  return job;
}

export function processJob(jobId: number, input: JobInput, deps: PipelineDeps): Promise<JobRow> {
  return exclusive(() => processJobNow(jobId, input, deps));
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

    const triage = await deps.ai.triage(input, deps.getProfile());

    // The key must be stored before any application lookup: hasApplication joins through it.
    const dedupKey = dedupKeyFor(triage, initial.sourceText);
    const job = deps.repo.update(jobId, { triageJson: JSON.stringify(triage), dedupKey });

    if (deps.repo.appliedElsewhere(dedupKey, jobId, practiceMode)) {
      return finish(deps, jobId, { state: "dropped", reason: "duplicate" });
    }

    if (clampScore(triage.fitScore) < deps.getSettings().fitThreshold) {
      return finish(deps, jobId, { state: "dropped", reason: `low_fit: ${triage.fitReason}` });
    }

    return deliver(job, triage, deps);
  });
}

export function answerQuestion(jobId: number, answer: string, deps: PipelineDeps): Promise<JobRow> {
  return exclusive(() => answerQuestionNow(jobId, answer, deps));
}

async function answerQuestionNow(jobId: number, answer: string, deps: PipelineDeps): Promise<JobRow> {
  const job = mustGetJob(jobId, deps);
  if (job.state !== "needs_input" || job.pendingQuestion === null) {
    throw new Error(`Job ${jobId} is not waiting for an answer`);
  }
  const data = parsePendingData(job.pendingData);
  if (data?.kind === "recipient_confirm") {
    if (!isAffirmative(answer)) {
      return finish(deps, jobId, { state: "dropped", reason: "recipient_not_confirmed" });
    }
    // The stored text now holds the addresses in user-confirmed form, which validRecipients accepts.
    const confirmedText = `${job.sourceText}\n${USER_CONFIRMED_MARKER}${data.addresses.join(", ")}`;
    const confirmedJob = deps.repo.update(jobId, { sourceText: confirmedText, pendingQuestion: null, pendingData: null });
    return guarded(deps, jobId, () => deliver(confirmedJob, storedTriage(confirmedJob), deps));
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
  return guarded(deps, jobId, () => deliver(cleared, storedTriage(cleared), deps));
}

/** A retry that cannot happen; the message is safe to show to the user. */
export class RetryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryError";
  }
}

export function retryJob(jobId: number, deps: PipelineDeps): Promise<JobRow> {
  return exclusive(() => retryJobNow(jobId, deps));
}

async function retryJobNow(jobId: number, deps: PipelineDeps): Promise<JobRow> {
  const job = mustGetJob(jobId, deps);
  if (retryKind(job, deps.getSettings().practiceMode) === null) {
    throw new RetryError(`Job ${jobId} cannot be retried from state ${job.state}`);
  }

  if (job.triageJson === null) {
    // Failed before triage finished: there is nothing to resume from, so run the whole flow again.
    if (job.sourceKind === "image") {
      throw new RetryError("Re-upload the screenshot: the image is not stored, so this job cannot be retried.");
    }
    return processJobNow(jobId, { kind: "text", text: job.sourceText, url: job.sourceUrl }, deps);
  }
  return guarded(deps, jobId, () => deliver(job, storedTriage(job), deps));
}
