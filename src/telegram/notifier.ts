import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { TriageSchema, type Triage } from "../ai/types.js";
import type { Secrets } from "../config/secrets.js";
import { waitingSince, type ApplicationRow, type JobRow } from "../db/jobs.js";
import { UNCONFIRMED_SUBMIT, pickApplyUrl } from "../pipeline/applyForm.js";
import {
  NO_RESUME_QUESTION,
  PipelineClosedError,
  RetryError,
  StaleAnswerError,
  answerQuestion,
  canMarkDone,
  canRetryFormOnce,
  canRetryPortalOnce,
  channelMemosOf,
  chooseResume,
  expireJob,
  markFormDone,
  pendingKindOf,
  retryFormOnce,
  retryPortalOnce,
  type PipelineDeps,
  type PortalMemo,
} from "../pipeline/processJob.js";
import { portalActive, unconfirmedPortalRows } from "../pipeline/portal.js";
import type { Profile } from "../profile/schema.js";
import { resumePath } from "../profile/store.js";
import { formatSummary, type Notifier } from "./bot.js";
import { TelegramError, type Button, type TelegramClient } from "./client.js";
import type { MessageRef, TelegramState } from "./state.js";

/**
 * Tells the bound Telegram chat about jobs, and acts on what it sends back.
 *
 * - needs_input: the question, with Yes / No buttons for confirmations (D4). A reply to that
 *   message answers it through the same `answerQuestion` the web page uses.
 * - needs_user, or a failed job whose submit was unconfirmed: the hand-off (D5) with the apply
 *   link, the prepared answers, the resume file and the "Mark as done" / "Retry form once" buttons,
 *   which call the same pipeline functions as the web page.
 * - A hand-off by the portal channel (Naukri) is the same message without a resume file, with the
 *   Naukri page and the answers the tool filled in, and a "Retry portal once" button (retryPortalOnce)
 *   next to "Mark as done" when a portal submit was unconfirmed.
 * - sent / practiced / dropped / failed / expired: a short outcome, only for jobs Telegram already
 *   knows: those with a remembered message (a question, a hand-off, or the bot's own intake summary).
 *   A job with a portal result is always reported, since the extension works on it outside the chat.
 *
 * Each job gets one message per state it enters: the key of what was last sent is stored, so a
 * re-run that ends on the same question or the same hand-off sends nothing. Sending is best effort
 * (D10): a question or hand-off that fails is queued in `pendingDeliveries` for the sweep, and no
 * failure ever reaches the job. Messages never carry the job post, passwords or secrets, and logs
 * carry the error kind only.
 *
 * The sweep (D6, every 15 minutes) closes jobs nobody answered for 7 days, redelivers what failed
 * to send, and reminds once after 24 hours. Expiry needs no Telegram; messages do.
 */

export const QUESTION_CLOSED = "That question is no longer open";
export const JOB_EXPIRED = "This job expired";
const REMIND_AFTER_MS = 24 * 60 * 60 * 1000;
const EXPIRE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const REMINDER_PREFIX = "Reminder: this is still waiting for you.";
const BUTTON_STALE = "This button is no longer valid";
const NOT_A_QUESTION =
  "That message is not a question. To answer one, reply to the question; to add a job, send the post as a new message.";
const NEED_TEXT = "Type the answer as text, as a reply to the question.";
const SHUTTING_DOWN = "The app is shutting down. Try again after it restarts.";
const NOT_WAITING = "This job is not waiting for you.";
const PRACTICE_RETRY = "Turn practice mode off in Setup first: Retry form once is for a real submit.";
const NO_FORM_RETRY = "The form can't be retried: it did not end unconfirmed, or its one retry is used.";
const PRACTICE_PORTAL_RETRY = "Turn practice mode off in Setup first: Retry portal once is for a real application.";
const PORTAL_OFF_RETRY = "Turn portal applications on in Setup first: Retry portal once needs them.";
const NO_PORTAL_RETRY = "The portal application can't be retried: it did not end unconfirmed, or its one retry is used.";

// The form planner asks consent checkboxes as agreeQuestion(label) in forms/mapFields.ts.
const CONSENT_PREFIX = "Do you agree to: ";

const MAX_QUESTION_CHARS = 1500;
const MAX_ANSWER_LINES = 40;
const MAX_LABEL_CHARS = 80;
const MAX_VALUE_CHARS = 300;
const PASSWORD_LABEL = /password/i;

const CALLBACK_DATA = /^a:(\d{1,15}):(yes|no|done|retryform|retryportal):([A-Za-z0-9_-]{1,32})$/;
type Action = "yes" | "no" | "done" | "retryform" | "retryportal";

/** Why the tool handed a form over, in words; unknown codes are shown as they are. */
const HANDOFF_WHY: Record<string, string> = {
  captcha: "The site shows a CAPTCHA, which the tool never solves.",
  validation_error: "The site rejected some answers after the submit (validation errors).",
  unconfirmed_submit: "The submit got no clear answer. It may have gone through: check the site before sending again.",
  login_failed: "Signing in to the site did not work.",
  login_required: "The site needs a login.",
  register_required: "The site needs an account.",
  account_creation_disabled: "The site needs an account, and account creation is off in Setup.",
  registration_failed: "Creating an account on the site did not work.",
  registration_incomplete: "The account on the site is not finished.",
  verification_timeout: "The site's verification mail did not arrive in time.",
  verification_failed: "The site's verification step did not work.",
  form_not_found: "No application form was found on the page.",
  linkedin_only: "This job can only be applied to on LinkedIn.",
  setup_required: "Finish setup first, so the tool can sign in.",
  cross_site_redirect: "The apply link leads to another site.",
  combined_application_form: "The form mixes several steps the tool does not handle.",
  browser_unavailable: "The browser could not be started.",
  form_error: "The form failed with an error.",
};

/**
 * Why the portal channel (Naukri) handed a job over or failed, in words. No passwords, no job text.
 * A timeout or restart reads differently when the user was the one being waited for.
 */
const PORTAL_WHY: Record<string, string> = {
  portal_login_required: "Naukri wants you to log in first. The tool never types or sends your Naukri login details.",
  portal_unknown_page: "The Naukri page did not look like anything the tool knows, so it stopped without clicking.",
  portal_fill_failed: "The tool could not fill in an answer on the Naukri page, so it stopped.",
  portal_page_changed: "The Naukri page changed while the tool was working on it, so it stopped.",
  portal_company_site: "Naukri sends applicants for this job to the company site, and the tool could not follow that link.",
  portal_unconfirmed: "The tool pressed the final button on Naukri but did not see a confirmation. It may have gone through.",
  portal_file_upload: "The Naukri page asks for a file upload, which the tool does not do.",
  portal_too_many_steps: "The Naukri questions went past the tool's step limit, so it stopped.",
  portal_off: "Portal applications are switched off in Setup, so nothing was queued for Naukri.",
  portal_job_not_ready: "The extension reported on this job while it was not waiting for a portal application.",
  portal_url_rejected: "The page address is not one the extension may open (only www.naukri.com pages are).",
  portal_task_closed: "The portal task ended without finishing, usually because the browser extension was not running.",
  portal_waiting_for_other_question: "Another question for this job has to be answered first.",
  decision_error: "The tool hit an unexpected error on the Naukri page and stopped.",
  unconfirmed_submit:
    "Naukri gave no clear sign the application went through. It may have gone through: check Applied jobs on Naukri before sending again.",
  fact_check_unresolved: "The generated answers could not be checked against your profile after several tries.",
  duplicate: "This role was already applied to, so the tool did not apply again.",
  daily_cap: "Today's portal cap is reached, so this waits for the next sweep.",
};

function portalWhy(code: string, state: string): string | undefined {
  if (code === "portal_timeout") {
    return state === "needs_user"
      ? "The tool waited for you to finish on Naukri, but the time ran out. Finish the application in the Naukri tab JobAutomate opened."
      : "The browser extension did not report back in time (it may be closed).";
  }
  if (code === "portal_interrupted") {
    return state === "needs_user"
      ? "The app was restarted while the Naukri tab was waiting for you. Finish the application in the Naukri tab JobAutomate opened if it is not done."
      : "The app was restarted while the extension was working on this application, so the tool stopped.";
  }
  return PORTAL_WHY[code];
}

const PORTAL_OUTCOME_STATES: ReadonlySet<string> = new Set(["sent", "practiced", "failed"]);

/** The memo of a portal result worth an outcome message even when the chat never heard of the job. */
function portalResultOf(job: JobRow): PortalMemo | null {
  const memo = channelMemosOf(job).portal;
  return memo !== undefined && PORTAL_OUTCOME_STATES.has(memo.state) ? memo : null;
}

/**
 * The portal memo when the portal is the channel that handed the job over, by the rule "Mark as
 * done" uses to pick its channel: a needs_user job whose form is not the one waiting, or a failed
 * job with a portal submit that may have gone out (unless the form's unconfirmed submit is the cause).
 */
function portalHandoffOf(job: JobRow, applications: ApplicationRow[]): PortalMemo | null {
  const memos = channelMemosOf(job);
  const portal = memos.portal;
  if (portal === undefined) return null;
  if (job.state === "needs_user") {
    return portal.state === "needs_user" && memos.form?.state !== "needs_user" ? portal : null;
  }
  if (job.state !== "failed" || portal.state !== "failed" || unconfirmedPortalRows(applications).length === 0) return null;
  return memos.form?.state === "failed" && memos.form.reason === UNCONFIRMED_SUBMIT ? null : portal;
}

/** The base outcome summary plus the Naukri result, placed above the job page line. */
function outcomeText(job: JobRow): string {
  const lines = formatSummary(job).split("\n");
  const portal = channelMemosOf(job).portal;
  if (portal === undefined) return lines.join("\n");
  const code = portal.reason ?? "";
  const extra = [`Naukri: ${clip(portal.state, 30)}${code ? ` (${clip(code, 120)})` : ""}`];
  const why = code === "" ? undefined : portalWhy(code, portal.state);
  if (portal.state === "failed" && why !== undefined) extra.push(`Why: ${why}`);
  const pageLine = lines.findLastIndex((l) => l.startsWith("Job page:"));
  lines.splice(pageLine === -1 ? lines.length : pageLine, 0, ...extra);
  return lines.join("\n");
}

export type NotifierDeps = {
  /** The bot API client, or null while no bot token is set (the notifier then does nothing). */
  getClient(): TelegramClient | null;
  state: TelegramState;
  /** Read on every call: the bound chat can change while the app runs. */
  getSecrets(): Secrets | null;
  pipeline: PipelineDeps;
};

export type TelegramNotifier = Notifier & {
  /** Called with the stored row after every pipeline run (PipelineDeps.onStateChange). Never throws. */
  onStateChange(job: JobRow): Promise<void>;
  /**
   * Periodic work, given the current time: expires jobs that waited 7 days, redelivers questions and
   * hand-offs that failed to send, and sends one reminder per job that waited 24 hours. Works with
   * no Telegram set up (jobs still expire; nothing is sent). Never throws.
   */
  sweep(now: Date): Promise<void>;
};

type Plan =
  | { kind: "question"; key: string }
  | { kind: "handoff"; key: string; retryForm: boolean; retryPortal: boolean }
  | { kind: "outcome"; key: string }
  | { kind: "expired"; key: string }
  | { kind: "none" };

type Target = { client: TelegramClient; chatId: number };

const FillsPayloadSchema = z.looseObject({
  fills: z.array(z.looseObject({ label: z.string(), value: z.string() })),
});

function clip(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function readTriage(job: JobRow): Triage | null {
  if (job.triageJson === null) return null;
  try {
    const parsed = TriageSchema.safeParse(JSON.parse(job.triageJson));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function jobTitle(job: JobRow, triage: Triage | null): string {
  const company = triage ? clip(triage.company, 100) : "";
  const role = triage ? clip(triage.role, 100) : "";
  const name = company && role ? `${company} - ${role}` : company || role || "a job";
  return `${name} (job ${job.id})`;
}

/** Which question kind a parked job asks: the confirmations get Yes / No buttons. */
function askKindOf(job: JobRow): "fact_check" | "recipient_confirm" | "consent" | "question" {
  const kind = pendingKindOf(job);
  if (kind !== null) return kind;
  return job.pendingQuestion?.startsWith(CONSENT_PREFIX) ? "consent" : "question";
}

/** Identifies the question a job is parked on, so a late reply or button can be matched to it. */
function questionHash(job: JobRow): string {
  const text = `${pendingKindOf(job) ?? "question"}\n${job.pendingQuestion ?? ""}`;
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function questionOpen(job: JobRow, ref: MessageRef): job is JobRow & { pendingQuestion: string } {
  return (
    job.state === "needs_input" &&
    job.pendingQuestion !== null &&
    ref.questionHash !== undefined &&
    ref.questionHash === questionHash(job)
  );
}

function newNonce(): string {
  return crypto.randomBytes(8).toString("base64url");
}

function sameNonce(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function callbackData(jobId: number, action: Action, nonce: string): string {
  return `a:${jobId}:${action}:${nonce}`;
}

/** Error kind only: messages can quote the user's text, a URL or (for network errors) worse. */
function describeError(err: unknown): string {
  if (err instanceof TelegramError) return `TelegramError/${err.code}`;
  return err instanceof Error ? err.name : typeof err;
}

function logFailure(what: string, err: unknown): void {
  console.error(`${what} (${describeError(err)}).`);
}

function expiredText(job: JobRow, triage: Triage | null): string {
  return [
    `Expired: ${jobTitle(job, triage)}`,
    "Nobody answered for 7 days, so the tool stopped waiting.",
    "If you still want to apply, send the job post again.",
    `Job page: /jobs/${job.id}`,
  ].join("\n");
}

function questionText(job: JobRow, triage: Triage | null, reminder: boolean): string {
  const kind = askKindOf(job);
  const question = clip(job.pendingQuestion ?? "", MAX_QUESTION_CHARS);
  const hint =
    kind === "fact_check"
      ? "Tap Yes if these claims are true. Tap No, or reply with what is true (for example: no, 3 years), to reject them."
      : kind === "recipient_confirm"
        ? "Tap Yes only if each address matches the screenshot exactly. No stops this job and nothing is sent."
        : kind === "consent"
          ? "Tap Yes to agree or No to decline."
          : job.pendingQuestion === NO_RESUME_QUESTION
            ? "Upload a resume on the setup page, then reply to this message (any text) to continue."
            : "Reply to this message with your answer.";
  const text = `Question about ${jobTitle(job, triage)}:\n\n${question}\n\n${hint}`;
  return reminder ? `${REMINDER_PREFIX}\n\n${text}` : text;
}

export function createNotifier(deps: NotifierDeps): TelegramNotifier {
  const { state, pipeline } = deps;
  const { repo, paths } = pipeline;

  function target(): Target | null {
    const client = deps.getClient();
    const chatId = deps.getSecrets()?.telegramChatId;
    return client === null || chatId === undefined ? null : { client, chatId };
  }

  function planFor(job: JobRow): Plan {
    if (job.state === "needs_input" && job.pendingQuestion !== null) {
      return { kind: "question", key: `q:${questionHash(job)}` };
    }
    const applications = repo.applicationsFor(job.id);
    if (job.state === "needs_user" || (job.state === "failed" && canMarkDone(job, applications))) {
      const practiceMode = pipeline.getSettings().practiceMode;
      const retryForm = canRetryFormOnce(job, applications, practiceMode);
      const retryPortal = canRetryPortalOnce(job, applications, practiceMode);
      return {
        kind: "handoff",
        key: `h:${job.state}:${job.reason ?? ""}:${retryForm ? 1 : 0}${retryPortal ? ":p" : ""}`,
        retryForm,
        retryPortal,
      };
    }
    if (job.state === "expired") return { kind: "expired", key: "x:expired" };
    if (job.state === "sent" || job.state === "practiced" || job.state === "dropped" || job.state === "failed") {
      return { kind: "outcome", key: `o:${job.state}:${job.reason ?? ""}` };
    }
    return { kind: "none" };
  }

  /** The chosen resume's file, only when it is a real file inside the resumes folder. */
  function resumeFile(resume: Profile["resumes"][number]): string | null {
    try {
      const root = fs.realpathSync(paths.resumesDir);
      const file = fs.realpathSync(resumePath(paths, resume.id));
      const rel = path.relative(root, file);
      if (rel === "" || rel.split(path.sep)[0] === ".." || path.isAbsolute(rel)) return null;
      return fs.statSync(file).isFile() ? file : null;
    } catch {
      return null;
    }
  }

  /**
   * Labels and values of the latest attempt of `channel` that has any; password fields are left out.
   * The form stops at its latest attempt; a portal retry that filled nothing must not hide earlier answers.
   */
  function preparedAnswers(jobId: number, channel: "form" | "portal" = "form"): { label: string; value: string }[] {
    const attempts = repo
      .applicationsFor(jobId)
      .filter((a) => a.channel === channel)
      .sort((a, b) => b.id - a.id);
    for (const app of attempts) {
      let payload: unknown;
      try {
        payload = JSON.parse(app.payloadJson);
      } catch {
        continue;
      }
      const parsed = FillsPayloadSchema.safeParse(payload);
      if (!parsed.success) continue;
      if (channel === "portal" && parsed.data.fills.length === 0) continue;
      return parsed.data.fills.filter((f) => !PASSWORD_LABEL.test(f.label));
    }
    return [];
  }

  /** The portal page of a hand-off: the memo keeps it; older rows fall back to the application's own url. */
  function portalPageOf(job: JobRow, memo: PortalMemo): string | null {
    if (memo.url !== "") return memo.url;
    for (const app of repo.applicationsFor(job.id).filter((a) => a.channel === "portal").reverse()) {
      try {
        const url = (JSON.parse(app.payloadJson) as { url?: unknown }).url;
        if (typeof url === "string" && url !== "") return url;
      } catch {
        continue;
      }
    }
    return null;
  }

  function portalHandoffText(
    job: JobRow,
    triage: Triage | null,
    memo: PortalMemo,
    flags: { retryForm: boolean; retryPortal: boolean; reminder: boolean },
  ): string {
    const code = memo.reason ?? "";
    const why =
      (code === "" ? undefined : portalWhy(code, job.state)) ??
      (code ? `The tool stopped on the Naukri page (${clip(code, 120)}).` : "The tool needs you to finish this one on Naukri.");
    const lines = [
      ...(flags.reminder ? [REMINDER_PREFIX, ""] : []),
      `Over to you: ${jobTitle(job, triage)}`,
      `Why: ${why}`,
      `Naukri page: ${portalPageOf(job, memo) ?? "no page link was kept"}`,
      `Job page: /jobs/${job.id}`,
      "",
    ];
    const answers = preparedAnswers(job.id, "portal");
    if (answers.length === 0) {
      lines.push("No prepared answers yet.");
    } else {
      lines.push("Prepared answers:");
      for (const a of answers.slice(0, MAX_ANSWER_LINES)) {
        lines.push(`- ${clip(a.label, MAX_LABEL_CHARS)}: ${clip(a.value, MAX_VALUE_CHARS)}`);
      }
      if (answers.length > MAX_ANSWER_LINES) lines.push(`(${answers.length - MAX_ANSWER_LINES} more on the job page)`);
    }
    lines.push("", "After you finish on Naukri, tap Mark as done.");
    if (flags.retryPortal) {
      lines.push("Retry portal once queues the application one more time. Use it only if Applied jobs on Naukri does not list it.");
    }
    if (flags.retryForm) lines.push("Retry form once submits the form one more time. Use it only if the first submit did not go through.");
    return lines.join("\n");
  }

  function handoffText(
    job: JobRow,
    triage: Triage | null,
    resume: { label: string; file: "attached" | "missing" | "sent_before" } | null,
    retryForm: boolean,
    retryPortal: boolean,
    reminder: boolean,
  ): string {
    const reason = channelMemosOf(job).form?.reason ?? job.reason ?? "";
    const why = HANDOFF_WHY[reason] ?? (reason ? `The tool stopped here (${clip(reason, 120)}).` : "The tool needs you to finish this one.");
    const link = triage ? pickApplyUrl(triage.applyUrls) : null;
    const lines = [
      ...(reminder ? [REMINDER_PREFIX, ""] : []),
      `Over to you: ${jobTitle(job, triage)}`,
      `Why: ${why}`,
      `Apply here: ${link ? link.href : "no apply link was found"}`,
      `Job page: /jobs/${job.id}`,
      "",
    ];

    const answers = preparedAnswers(job.id);
    if (answers.length === 0) {
      lines.push("No prepared answers yet.");
    } else {
      lines.push("Prepared answers:");
      for (const a of answers.slice(0, MAX_ANSWER_LINES)) {
        lines.push(`- ${clip(a.label, MAX_LABEL_CHARS)}: ${clip(a.value, MAX_VALUE_CHARS)}`);
      }
      if (answers.length > MAX_ANSWER_LINES) lines.push(`(${answers.length - MAX_ANSWER_LINES} more on the job page)`);
    }

    lines.push("");
    if (resume === null) lines.push("Resume: none uploaded yet.");
    else if (resume.file === "attached") lines.push(`Resume: ${clip(resume.label, 100)} (sent above).`);
    else if (resume.file === "sent_before") lines.push(`Resume: ${clip(resume.label, 100)} (sent with the first message).`);
    else lines.push(`Resume: ${clip(resume.label, 100)} (the file could not be attached; it is on the setup page).`);
    lines.push("After you apply, tap Mark as done.");
    if (retryForm) lines.push("Retry form once submits the form one more time. Use it only if the first submit did not go through.");
    if (retryPortal) {
      lines.push("Retry portal once queues the Naukri application one more time. Use it only if Applied jobs on Naukri does not list it.");
    }
    return lines.join("\n");
  }

  async function sendQuestion({ client, chatId }: Target, job: JobRow, reminder = false): Promise<void> {
    const yesNo = askKindOf(job) !== "question";
    const nonce = yesNo ? newNonce() : undefined;
    const text = questionText(job, readTriage(job), reminder);
    const sent =
      nonce === undefined
        ? await client.sendMessage(chatId, text)
        : await client.sendMessage(chatId, text, {
            buttons: [
              [
                { text: "Yes", data: callbackData(job.id, "yes", nonce) },
                { text: "No", data: callbackData(job.id, "no", nonce) },
              ],
            ],
          });
    state.rememberMessage(sent.messageId, {
      jobId: job.id,
      kind: "question",
      questionHash: questionHash(job),
      ...(nonce === undefined ? {} : { nonce }),
    });
  }

  async function sendHandoff(
    { client, chatId }: Target,
    job: JobRow,
    flags: { retryForm: boolean; retryPortal: boolean },
    reminder = false,
  ): Promise<void> {
    const { retryForm, retryPortal } = flags;
    const triage = readTriage(job);
    const portal = portalHandoffOf(job, repo.applicationsFor(job.id));
    if (portal !== null) {
      // Nothing to attach: the application is on Naukri, with the resume the user keeps there.
      const nonce = newNonce();
      const buttons: Button[][] = [[{ text: "Mark as done", data: callbackData(job.id, "done", nonce) }]];
      if (retryPortal) buttons.push([{ text: "Retry portal once", data: callbackData(job.id, "retryportal", nonce) }]);
      if (retryForm) buttons.push([{ text: "Retry form once", data: callbackData(job.id, "retryform", nonce) }]);
      const text = portalHandoffText(job, triage, portal, { retryForm, retryPortal, reminder });
      const sent = await client.sendMessage(chatId, text, { buttons });
      state.rememberMessage(sent.messageId, { jobId: job.id, kind: "handoff", nonce });
      return;
    }
    const profile = pipeline.getProfile();
    const resume = triage ? chooseResume(profile, triage) : (profile.resumes[0] ?? null);
    const file = resume ? resumeFile(resume) : null;
    // A reminder does not upload the file a second time.
    if (!reminder && resume && file !== null) {
      await client.sendDocument(chatId, file, resume.fileName, `Resume for ${jobTitle(job, triage)}`);
    }

    const nonce = newNonce();
    const buttons: Button[][] = [[{ text: "Mark as done", data: callbackData(job.id, "done", nonce) }]];
    if (retryForm) buttons.push([{ text: "Retry form once", data: callbackData(job.id, "retryform", nonce) }]);
    if (retryPortal) buttons.push([{ text: "Retry portal once", data: callbackData(job.id, "retryportal", nonce) }]);
    const resumeInfo = resume
      ? { label: resume.label, file: file === null ? ("missing" as const) : reminder ? ("sent_before" as const) : ("attached" as const) }
      : null;
    const text = handoffText(job, triage, resumeInfo, retryForm, retryPortal, reminder);
    const sent = await client.sendMessage(chatId, text, { buttons });
    state.rememberMessage(sent.messageId, { jobId: job.id, kind: "handoff", nonce });
  }

  async function notify(to: Target, job: JobRow): Promise<void> {
    const plan = planFor(job);
    const previous = state.getNotified(job.id);
    if (plan.kind === "none") {
      // Not waiting on anyone: a later question or hand-off is a new one, and nothing needs redelivery.
      if (previous !== undefined) state.setNotified(job.id, null);
      state.removePendingDelivery(job.id);
      return;
    }
    if (plan.key === previous) {
      state.removePendingDelivery(job.id);
      return;
    }

    if (plan.kind === "outcome" || plan.kind === "expired") {
      state.removePendingDelivery(job.id);
      // Only jobs the chat has heard about: a question, a hand-off, or the bot's own intake summary
      // (which the bot records for every job that came from Telegram) gives the job a message.
      // A portal job is the exception: the extension works on it outside the chat, so its result is always reported.
      if (!state.jobHasMessages(job.id) && !(plan.kind === "outcome" && portalResultOf(job) !== null)) {
        if (previous !== undefined) state.setNotified(job.id, null);
        return;
      }
      try {
        const text = plan.kind === "expired" ? expiredText(job, readTriage(job)) : outcomeText(job);
        const sent = await to.client.sendMessage(to.chatId, text);
        state.rememberMessage(sent.messageId, { jobId: job.id, kind: "summary" });
      } catch (err) {
        // Outcomes are not redelivered (D10 covers questions and hand-offs only).
        logFailure(`The Telegram ${plan.kind === "expired" ? "expiry" : "outcome"} message for job ${job.id} was not sent`, err);
      }
      state.setNotified(job.id, plan.key);
      return;
    }

    try {
      if (plan.kind === "question") await sendQuestion(to, job);
      else await sendHandoff(to, job, plan);
    } catch (err) {
      logFailure(`The Telegram ${plan.kind} for job ${job.id} was not sent; queued for the next sweep`, err);
      state.addPendingDelivery(job.id);
      return;
    }
    state.setNotified(job.id, plan.key);
    state.removePendingDelivery(job.id);
  }

  /**
   * No client or no bound chat right now (the bot is restarting or shutting down, or nobody is paired
   * yet) while a bot token is set: a question or hand-off that appears now would otherwise wait for
   * the 24-hour reminder. Queue it so the next sweep sends it. Pairing clears the queue, since it
   * belongs to the chat that was just replaced. Without a bot token Telegram is not in use, so
   * nothing is queued.
   */
  function queueIfTelegramIsSetUp(job: JobRow): void {
    if (deps.getSecrets()?.telegramBotToken === undefined) return;
    try {
      const kind = planFor(job).kind;
      if (kind === "question" || kind === "handoff") state.addPendingDelivery(job.id);
    } catch (err) {
      logFailure(`Telegram notification for job ${job.id} could not be queued`, err);
    }
  }

  // One notification at a time, so two runs finishing close together cannot both send the same message.
  let tail: Promise<void> = Promise.resolve();

  function serial(run: () => Promise<void>): Promise<void> {
    const result = tail.then(run, run);
    tail = result.catch(() => undefined);
    return result;
  }

  function onStateChange(job: JobRow): Promise<void> {
    return serial(async () => {
      const to = target();
      if (to === null) {
        queueIfTelegramIsSetUp(repo.get(job.id) ?? job);
        return;
      }
      try {
        await notify(to, repo.get(job.id) ?? job);
      } catch (err) {
        logFailure(`Telegram notification for job ${job.id} failed`, err);
      }
    });
  }

  const isWaiting = (job: JobRow): boolean => job.state === "needs_input" || job.state === "needs_user";

  /**
   * Sends the one reminder of a job that has waited since `remindBefore` or longer, and records it.
   * The job is read again here, in line with the other notifications, so a job answered meanwhile
   * is left alone. A send that fails records nothing: the next sweep tries again.
   */
  async function remind(to: Target, jobId: number, remindBefore: string, now: Date): Promise<void> {
    const job = repo.get(jobId);
    if (!job || !isWaiting(job) || job.remindedAt !== null || waitingSince(job) > remindBefore) return;
    const plan = planFor(job);
    try {
      if (plan.kind === "question") await sendQuestion(to, job, true);
      else if (plan.kind === "handoff") await sendHandoff(to, job, plan, true);
      else return;
    } catch (err) {
      logFailure(`The Telegram reminder for job ${job.id} was not sent; it will be retried on the next sweep`, err);
      return;
    }
    // A reminder is the whole question or hand-off, so a job the chat was never told about (or whose
    // first message was queued for redelivery) counts as told now: it must not be sent again.
    if (state.listPendingDeliveries().includes(job.id) || state.getNotified(job.id) === undefined) {
      state.setNotified(job.id, plan.key);
      state.removePendingDelivery(job.id);
    }
    repo.update(job.id, { remindedAt: now.toISOString() });
  }

  async function sweep(now: Date): Promise<void> {
    const staleBefore = new Date(now.getTime() - EXPIRE_AFTER_MS);
    const remindBefore = new Date(now.getTime() - REMIND_AFTER_MS).toISOString();

    try {
      // Expiry first, and without Telegram: an expired job is neither redelivered nor reminded.
      for (const job of repo.listWaiting()) {
        if (waitingSince(job) > staleBefore.toISOString()) continue;
        try {
          // Checked again in the pipeline queue, where an answer that came first wins.
          await expireJob(job.id, pipeline, { staleBefore });
        } catch (err) {
          logFailure(`Expiring job ${job.id} failed`, err);
        }
      }

      const to = target();
      if (to === null) return;

      // Questions and hand-offs that failed to send (D10) go out again; `notify` decides what is due.
      const redelivered = new Set<number>();
      for (const id of state.listPendingDeliveries()) {
        const job = repo.get(id);
        if (!job) {
          state.removePendingDelivery(id);
          continue;
        }
        const before = state.getNotified(id);
        await onStateChange(job);
        if (!state.listPendingDeliveries().includes(id) && state.getNotified(id) !== before) redelivered.add(id);
      }

      for (const job of repo.listWaiting()) {
        if (job.remindedAt !== null || waitingSince(job) > remindBefore) continue;
        if (redelivered.has(job.id)) {
          // It was just told, so the reminder would only repeat the message.
          repo.update(job.id, { remindedAt: now.toISOString() });
          continue;
        }
        await serial(async () => {
          try {
            await remind(to, job.id, remindBefore, now);
          } catch (err) {
            logFailure(`The reminder for job ${job.id} failed`, err);
          }
        });
      }
    } catch (err) {
      logFailure("The Telegram sweep failed", err);
    }
  }

  /**
   * Forgets that the answered question was sent, so a run that comes back to it asks it again. Only
   * when the stored key is still that question's: while a button press was being closed, the job may
   * already have moved on and been told about a newer question, whose key must stay.
   */
  function reopenNotification(jobId: number, ref: MessageRef): void {
    if (ref.questionHash !== undefined && state.getNotified(jobId) === `q:${ref.questionHash}`) {
      state.setNotified(jobId, null);
    }
  }

  /** Runs a pipeline step for a Telegram answer or button; refusals and races become a chat message. */
  async function runStep(to: Target, jobId: number, ref: MessageRef, step: () => Promise<unknown>): Promise<void> {
    try {
      await step();
    } catch (err) {
      let text: string;
      if (err instanceof PipelineClosedError) text = SHUTTING_DOWN;
      else if (err instanceof RetryError) text = err.message;
      else if (err instanceof StaleAnswerError) {
        // The queued run found the job on another question than the one this message asked.
        text = repo.get(jobId)?.state === "expired" ? JOB_EXPIRED : QUESTION_CLOSED;
      } else {
        // answerQuestion throws a plain error when the job moved on meanwhile (a web answer, a sweep).
        const now = repo.get(jobId);
        if (ref.kind !== "question" || (now && questionOpen(now, ref))) throw err;
        text = now?.state === "expired" ? JOB_EXPIRED : QUESTION_CLOSED;
      }
      await to.client.sendMessage(to.chatId, text);
    }
  }

  const handleReply: Notifier["handleReply"] = async (reply) => {
    const to = target();
    if (to === null || reply.chatId !== to.chatId) return;
    const say = (text: string) => to.client.sendMessage(to.chatId, text, { replyTo: reply.messageId });

    if (reply.ref.kind !== "question") {
      await say(NOT_A_QUESTION);
      return;
    }
    const job = repo.get(reply.ref.jobId);
    if (job?.state === "expired") {
      await say(JOB_EXPIRED);
      return;
    }
    if (!job || !questionOpen(job, reply.ref)) {
      await say(QUESTION_CLOSED);
      return;
    }
    const answer = reply.text.trim();
    if (answer === "" && job.pendingQuestion !== NO_RESUME_QUESTION) {
      await say(NEED_TEXT);
      return;
    }
    // The user answered here, so if the run comes back to the same question it is asked again.
    reopenNotification(job.id, reply.ref);
    // The question is re-checked inside the pipeline queue, where this answer may have waited behind other runs.
    const expectedQuestion = job.pendingQuestion;
    await runStep(to, job.id, reply.ref, () => answerQuestion(job.id, answer, pipeline, { expectedQuestion }));
  };

  const handleCallback: Notifier["handleCallback"] = async (query) => {
    const to = target();
    // Only the bound chat may press buttons; anything else gets no answer at all.
    if (to === null || query.chatId !== to.chatId) return;

    const answer = async (text?: string): Promise<void> => {
      try {
        await to.client.answerCallbackQuery(query.id, text);
      } catch (err) {
        logFailure("Answering a Telegram button press failed", err);
      }
    };

    const match = CALLBACK_DATA.exec(query.data);
    const ref = state.lookupMessage(query.messageId);
    const action = match?.[2] as Action | undefined;
    const valid =
      match !== null &&
      action !== undefined &&
      ref !== undefined &&
      ref.nonce !== undefined &&
      ref.jobId === Number(match[1]) &&
      sameNonce(ref.nonce, match[3] ?? "") &&
      ref.kind === (action === "yes" || action === "no" ? "question" : "handoff");
    if (!valid || ref === undefined || action === undefined) {
      await answer(BUTTON_STALE);
      return;
    }

    /** The press is accepted or final: the buttons go (and their nonce with them), then the press is answered. */
    const close = async (text?: string): Promise<void> => {
      const { nonce: _used, ...rest } = ref;
      state.rememberMessage(query.messageId, rest);
      try {
        await to.client.editMessageReplyMarkup(to.chatId, query.messageId, null);
      } catch (err) {
        logFailure("Removing Telegram buttons failed", err);
      }
      await answer(text);
    };

    const job = repo.get(ref.jobId);
    if (!job) {
      await close(BUTTON_STALE);
      return;
    }
    if (job.state === "expired") {
      await close(JOB_EXPIRED);
      return;
    }

    // The press is answered before the run: a form run can take minutes, longer than Telegram waits.
    switch (action) {
      case "yes":
      case "no": {
        if (!questionOpen(job, ref)) {
          await close(QUESTION_CLOSED);
          return;
        }
        // The text this press was validated against: the queue re-checks it before anything is saved.
        const expectedQuestion = job.pendingQuestion;
        await close();
        reopenNotification(job.id, ref);
        await runStep(to, job.id, ref, () => answerQuestion(job.id, action, pipeline, { expectedQuestion }));
        return;
      }
      case "done": {
        if (!canMarkDone(job, repo.applicationsFor(job.id))) {
          await close(NOT_WAITING);
          return;
        }
        await close("Marked as done");
        await runStep(to, job.id, ref, () => markFormDone(job.id, pipeline));
        return;
      }
      case "retryform": {
        if (pipeline.getSettings().practiceMode) {
          // The button stays: it works once practice mode is off.
          await answer(PRACTICE_RETRY);
          return;
        }
        if (!canRetryFormOnce(job, repo.applicationsFor(job.id), false)) {
          await close(NO_FORM_RETRY);
          return;
        }
        await close("Retrying the form once");
        await runStep(to, job.id, ref, () => retryFormOnce(job.id, pipeline));
        return;
      }
      case "retryportal": {
        if (pipeline.getSettings().practiceMode) {
          // The button stays: it works once practice mode is off.
          await answer(PRACTICE_PORTAL_RETRY);
          return;
        }
        if (!portalActive(pipeline)) {
          // The button stays: it works once portal applications are on again.
          await answer(PORTAL_OFF_RETRY);
          return;
        }
        if (!canRetryPortalOnce(job, repo.applicationsFor(job.id), false)) {
          await close(NO_PORTAL_RETRY);
          return;
        }
        await close("Retrying the portal application once");
        await runStep(to, job.id, ref, () => retryPortalOnce(job.id, pipeline));
        return;
      }
    }
  };

  return {
    onStateChange,
    handleReply,
    handleCallback,
    sweep,
  };
}
