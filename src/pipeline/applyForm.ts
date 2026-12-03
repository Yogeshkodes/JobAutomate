import path from "node:path";
import type { Page, Route } from "playwright";
import { ensureSignedIn } from "../accounts/siteAccount.js";
import type { Triage } from "../ai/types.js";
import type { ApplicationRow, JobRow } from "../db/jobs.js";
import { findApplicationForm, isBlocker } from "../forms/discover.js";
import { extractFields } from "../forms/fields.js";
import { fillAndSubmit } from "../forms/fillForm.js";
import { planFields, type FieldPlan } from "../forms/mapFields.js";
import type { Blocker, FormHandle, FormOutcome } from "../forms/types.js";
import { isLinkedIn } from "../intake/intake.js";
import type { Profile } from "../profile/schema.js";
import { resumePath } from "../profile/store.js";
import {
  FACT_CHECK_UNRESOLVED,
  MAX_FACT_CHECK_ROUNDS,
  NO_RESUME_QUESTION,
  chooseResume,
  dedupKeyFor,
  type PipelineDeps,
} from "./processJob.js";

/** Reason for a submit that got no clear answer from the site. It may have gone through. */
export const UNCONFIRMED_SUBMIT = "unconfirmed_submit";

/** How one channel (email or form) ended for a job. */
export type ChannelResult = {
  state: "sent" | "practiced" | "needs_input" | "needs_user" | "failed" | "skipped" | "ready";
  reason: string | null;
  /** Set with `needs_input`: the question for the user. */
  question?: string;
  /** Set when `question` is the fact-check confirmation: the flagged values. */
  factCheckItems?: string[];
};

export type FormChannelOptions = {
  /**
   * True only for the user's "Retry form once" (retryFormOnce). Without it the channel never touches
   * a form whose submit was unconfirmed, because the application may already have gone through.
   */
  allowUnconfirmedRetry?: boolean;
};

type Resume = Profile["resumes"][number];

/** D5: the apply address without query or hash, lowercased. */
export function formTarget(url: URL): string {
  return `${url.origin}${url.pathname}`.toLowerCase();
}

/** The first apply link the browser may open: http(s) and not LinkedIn. */
export function pickApplyUrl(urls: string[]): URL | null {
  for (const raw of urls) {
    let url: URL;
    try {
      url = new URL(raw.trim());
    } catch {
      continue;
    }
    if ((url.protocol === "http:" || url.protocol === "https:") && !isLinkedIn(url)) return url;
  }
  return null;
}

function outcomeOf(app: ApplicationRow): string | null {
  try {
    const payload: unknown = JSON.parse(app.payloadJson);
    if (payload && typeof payload === "object" && "outcome" in payload && typeof payload.outcome === "string") {
      return payload.outcome;
    }
  } catch {
    // A payload that is not JSON has no outcome to report.
  }
  return null;
}

/**
 * How many form attempts this job made after its first unconfirmed submit, or null when no submit
 * of it was ever unconfirmed. The applications table is append-only, so this count cannot be lost
 * the way a field rewritten on every state change could.
 */
export function formRetriesAfterUnconfirmed(apps: ApplicationRow[]): number | null {
  const form = apps.filter((a) => a.channel === "form");
  // A row still "submitting" never got its outcome (the process stopped): it may have gone out.
  const first = form.findIndex(
    (a) => a.status === "submitting" || (a.status === "failed" && outcomeOf(a) === "unconfirmed"),
  );
  if (first === -1) return null;
  // A practice run sends nothing, so it is not an attempt (M1).
  return form.slice(first + 1).filter((a) => a.status !== "practiced").length;
}

const errorName = (err: unknown): string => (err instanceof Error ? err.name : typeof err);

/**
 * The career-form channel for one job: picks the apply link, checks dedup and the daily cap, opens
 * the page, signs in when a login or registration page is in the way, plans every field, and fills
 * (and outside practice mode submits) the form. Every attempt that reaches the filler is recorded
 * as a `form` application; in real mode that row is written (as `submitting`) before the first
 * click that may send anything, and finished afterwards. The page is always closed.
 *
 * Practice mode never submits, logs in or registers (the filler and `ensureSignedIn` refuse), and
 * on top of that every request that is not a GET or HEAD is aborted from the moment the page opens
 * until it is closed, so nothing a page script does after filling can send the typed data.
 */
export async function applyViaForm(
  job: JobRow,
  triage: Triage,
  deps: PipelineDeps,
  opts: FormChannelOptions = {},
): Promise<ChannelResult> {
  const settings = deps.getSettings();
  const url = pickApplyUrl(triage.applyUrls);
  if (!url) return { state: "skipped", reason: "no_form_url" };
  const target = formTarget(url);
  const dedupKey = job.dedupKey ?? dedupKeyFor(triage, job.sourceText);

  // Dedup is company + role only (I3): the same role behind another apply link is the same
  // application. An unconfirmed or unfinished submit from another job counts like a sent one: it
  // may well have gone through. `target` is still stored, for the job page.
  if (
    deps.repo.hasFormApplication(dedupKey, settings.practiceMode) ||
    deps.repo.unconfirmedFormElsewhere(dedupKey, job.id)
  ) {
    const own = deps.repo.applicationsFor(job.id).filter((a) => a.channel === "form");
    if (own.some((a) => a.status === "sent")) return { state: "sent", reason: null };
    if (settings.practiceMode && own.some((a) => a.status === "practiced")) return { state: "practiced", reason: null };
    return { state: "skipped", reason: "duplicate" };
  }

  // D4: an unconfirmed submit is never retried by the tool, and by hand only once.
  const retries = formRetriesAfterUnconfirmed(deps.repo.applicationsFor(job.id));
  if (retries !== null && (retries > 0 || !opts.allowUnconfirmedRetry)) {
    return { state: "failed", reason: UNCONFIRMED_SUBMIT };
  }

  if (!settings.practiceMode && deps.repo.countSentToday("form", deps.now()) >= settings.dailyCaps.form) {
    return { state: "ready", reason: "daily_cap" };
  }

  // The email channel may have used up fact-check rounds in this same run.
  const rounds = deps.repo.get(job.id)?.factCheckRounds ?? job.factCheckRounds;
  if (rounds >= MAX_FACT_CHECK_ROUNDS) return { state: "failed", reason: FACT_CHECK_UNRESOLVED };

  const profile = deps.getProfile();
  const resume = chooseResume(profile, triage);
  if (!resume) return { state: "needs_input", reason: null, question: NO_RESUME_QUESTION };

  let opened: { page: Page; close(): Promise<void> };
  try {
    opened = await deps.openPage();
  } catch (err) {
    // Browser messages can quote local paths or page text; only the kind is logged.
    console.error(`The browser could not open a page (${errorName(err)}).`);
    return { state: "failed", reason: "browser_unavailable" };
  }

  let removeGuard: (() => Promise<void>) | null = null;
  try {
    if (settings.practiceMode) removeGuard = await installPracticeGuard(opened.page);
    return await runOnPage(opened.page, { job, triage, deps, url, target, profile, resume, rounds });
  } finally {
    try {
      await opened.close();
    } finally {
      // Removed only after the page is gone, so nothing can post in between.
      await removeGuard?.();
    }
  }
}

type RunCtx = {
  job: JobRow;
  triage: Triage;
  deps: PipelineDeps;
  url: URL;
  target: string;
  profile: Profile;
  resume: Resume;
  rounds: number;
};

async function runOnPage(page: Page, ctx: RunCtx): Promise<ChannelResult> {
  const { deps, triage, url, profile } = ctx;
  let found = await findApplicationForm(page, url.href);

  if (isBlocker(found) && (found.kind === "login" || found.kind === "register")) {
    const stopped = await signIn(page, found, ctx);
    if (stopped) return stopped;
    // The session now lives in the browser's cookies: go back to the apply link for the form.
    found = await findApplicationForm(page, url.href);
    if (isBlocker(found) && (found.kind === "login" || found.kind === "register")) {
      return { state: "needs_user", reason: "login_failed" };
    }
  }
  if (isBlocker(found)) return { state: "needs_user", reason: blockerReason(found) };

  const fields = await extractFields(found);
  const plan = await planFields(fields, triage, profile, deps.ai);

  if (plan.unsupported.length > 0) {
    const rounds = ctx.rounds + 1;
    deps.repo.update(ctx.job.id, { factCheckRounds: rounds });
    if (rounds >= MAX_FACT_CHECK_ROUNDS) return { state: "failed", reason: FACT_CHECK_UNRESOLVED };
    return {
      state: "needs_input",
      reason: null,
      question: plan.question ?? "",
      factCheckItems: plan.unsupported,
    };
  }
  if (plan.question !== null) return { state: "needs_input", reason: null, question: plan.question };

  const labels = new Map(fields.map((f) => [f.id, f.label]));
  return fill(found, plan, labels, ctx);
}

async function fill(
  handle: FormHandle,
  plan: FieldPlan,
  labels: Map<string, string>,
  ctx: RunCtx,
): Promise<ChannelResult> {
  const { deps, job, resume } = ctx;
  const settings = deps.getSettings();
  const screenshotPath = nextScreenshotPath(ctx);
  // Values come from the profile, saved answers and checked AI text; passwords never reach a plan.
  const fills = plan.fills.map((f) => ({ label: labels.get(f.id) ?? f.id, value: f.value }));
  const draft = { url: ctx.url.href, fills, resumeLabel: resume.label, screenshotPath };

  // I1: the row exists before the first real click, so a crash after it leaves a record that
  // every dedup path respects (startup turns it into an unconfirmed submit).
  const pending: { id: number | null } = { id: null };
  const writeAhead = (): void => {
    pending.id = deps.repo.recordApplication({
      jobId: job.id,
      channel: "form",
      target: ctx.target,
      status: "submitting",
      payloadJson: JSON.stringify(draft),
      error: null,
    }).id;
  };

  const outcome = await fillAndSubmit(
    handle,
    plan,
    { path: resumePath(deps.paths, resume.id), filename: resume.fileName },
    {
      practiceMode: settings.practiceMode,
      screenshotPath,
      ...(settings.practiceMode ? {} : { beforeRealClick: writeAhead }),
      ...(deps.formTimings?.settleTimeoutMs !== undefined ? { settleTimeoutMs: deps.formTimings.settleTimeoutMs } : {}),
    },
  );

  const status = outcome.kind === "submitted" ? "sent" : outcome.kind === "practiced" ? "practiced" : "failed";
  const final = {
    status,
    payloadJson: JSON.stringify({
      ...draft,
      screenshotPath: outcome.screenshotPath,
      outcome: outcome.kind,
      detail: outcome.detail,
    }),
    error: status === "failed" ? outcome.detail : null,
  } as const;
  if (pending.id !== null) deps.repo.updateApplication(pending.id, final);
  else deps.repo.recordApplication({ jobId: job.id, channel: "form", target: ctx.target, ...final });
  return resultOf(outcome);
}

function resultOf(outcome: FormOutcome): ChannelResult {
  switch (outcome.kind) {
    case "submitted":
      return { state: "sent", reason: null };
    case "practiced":
      return { state: "practiced", reason: null };
    case "validation_error":
      return { state: "needs_user", reason: "validation_error" };
    case "unconfirmed":
      return { state: "failed", reason: UNCONFIRMED_SUBMIT };
    case "error":
      return { state: "failed", reason: "form_error" };
  }
}

function nextScreenshotPath(ctx: RunCtx): string {
  const n = ctx.deps.repo.applicationsFor(ctx.job.id).filter((a) => a.channel === "form").length + 1;
  return path.join(ctx.deps.paths.screenshotsDir, `${ctx.job.id}-${n}.png`);
}

function blockerReason(blocker: Blocker): string {
  switch (blocker.kind) {
    case "captcha":
      return "captcha";
    case "linkedin":
      return "linkedin_only";
    case "not_found":
      return "form_not_found";
    case "login":
    case "register":
      return "login_failed";
  }
}

/** Gets past a login or registration page. Returns the channel result when the run stops here. */
async function signIn(page: Page, blocker: Blocker, ctx: RunCtx): Promise<ChannelResult | null> {
  const { deps } = ctx;
  const settings = deps.getSettings();
  const secrets = deps.getSecrets();
  if (!secrets) return { state: "needs_user", reason: "setup_required" };

  const result = await ensureSignedIn(page, blocker, {
    vault: deps.vault,
    mail: deps.mail,
    profile: ctx.profile,
    secrets,
    settings,
    ai: deps.ai,
    job: ctx.triage,
    ...(deps.formTimings?.verification ? { verification: deps.formTimings.verification } : {}),
  });
  if (result.ok) return null;
  if (result.reason !== "practice_mode") return { state: "needs_user", reason: result.reason };

  // D2: practice mode stops at the wall and says what a real run would do.
  const host = hostOf(page.url()) ?? ctx.url.hostname;
  const note = blocker.kind === "register" ? `would register at ${host}` : `would log in at ${host}`;
  const screenshotPath = nextScreenshotPath(ctx);
  const saved = await page.screenshot({ path: screenshotPath, fullPage: true }).then(
    () => true,
    (err: unknown) => {
      console.error(`The practice screenshot could not be saved (${errorName(err)}).`);
      return false;
    },
  );
  deps.repo.recordApplication({
    jobId: ctx.job.id,
    channel: "form",
    target: ctx.target,
    status: "practiced",
    payloadJson: JSON.stringify({
      url: ctx.url.href,
      fills: [],
      resumeLabel: ctx.resume.label,
      screenshotPath: saved ? screenshotPath : null,
      outcome: "practiced",
      detail: `Practice mode: the tool ${note} and then fill the form.`,
    }),
    error: null,
  });
  return { state: "practiced", reason: note };
}

function hostOf(raw: string): string | null {
  try {
    return new URL(raw).hostname || null;
  } catch {
    return null;
  }
}

/**
 * Aborts every request that is not a GET or HEAD until the returned function runs. Installed on
 * the page and its context (popups do not inherit page routes). The filler and the discovery step
 * add their own routes on top; they fall back to this one for everything they let through.
 */
async function installPracticeGuard(page: Page): Promise<() => Promise<void>> {
  const handler = async (route: Route): Promise<void> => {
    const method = route.request().method().toUpperCase();
    if (method === "GET" || method === "HEAD") {
      await route.fallback().catch(ignoreClosedPage);
      return;
    }
    await route.abort("blockedbyclient").catch(ignoreClosedPage);
  };
  const context = page.context();
  await page.route("**/*", handler);
  try {
    await context.route("**/*", handler);
  } catch (err) {
    await page.unroute("**/*", handler).catch(ignoreClosedPage);
    throw err;
  }
  return async () => {
    await page.unroute("**/*", handler).catch(ignoreClosedPage);
    await context.unroute("**/*", handler).catch(ignoreClosedPage);
  };
}

/** Routing calls fail once the page or context is gone; there is nothing left to guard then. */
function ignoreClosedPage(): void {}
