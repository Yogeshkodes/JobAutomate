/**
 * The portal channel of the pipeline (Phase 4). A job whose post lives on an allowlisted portal
 * (Naukri) gets one portal task for the browser extension; the job then waits as `ready` /
 * `portal_queued` while the extension works through it, and `decide` records the outcome. This
 * module creates those tasks, and settles a job whose task ended without a decision (timed out,
 * refused, or cut off by an app restart). It never acts on a page itself.
 *
 * Retry rules mirror the career-form channel: a portal submit that may have gone through
 * (unconfirmed) is never run again by the tool, and by hand only once ("Retry portal once").
 */
import type { Triage } from "../ai/types.js";
import type { ApplicationRow, JobRow } from "../db/jobs.js";
import { closeOpenSubmit, openSubmitOf } from "../portal/decide.js";
import { isAllowedPortalUrl, type PortalTaskRepo, type PortalTaskRow } from "../portal/tasks.js";
import { UNCONFIRMED_SUBMIT, type ChannelResult } from "./applyForm.js";
import {
  FACT_CHECK_UNRESOLVED,
  MAX_FACT_CHECK_ROUNDS,
  channelMemosOf,
  dedupKeyFor,
  exclusive,
  recordPortalOutcome,
  tellStateChange,
  type PipelineDeps,
} from "./processJob.js";

/** The reason a job waits with (state `ready`) while its portal task is queued or running. */
export const PORTAL_QUEUED = "portal_queued";
/** A task that passed its deadline (D4). Never re-run by the tool. */
export const PORTAL_TIMEOUT = "portal_timeout";
/** A task the portal API closed without a decision (switched off, a decision that failed or was invalid). */
export const PORTAL_TASK_CLOSED = "portal_task_closed";
/** A task that was handed out when the app stopped (its lease was lost). Never re-run by the tool. */
export const PORTAL_INTERRUPTED = "portal_interrupted";
/** The portal memo of a job whose portal page sent applicants to the company's own site. */
export const PORTAL_HANDED_TO_FORM = "company_site";

/** Every Naukri host: these pages belong to the extension, never to the career-form browser. */
const PORTAL_HOST_RE = /(^|\.)naukri\.com$/i;

/** True for an http(s) link on any Naukri host (not only the one the extension may act on). */
export function isPortalSiteUrl(raw: string): boolean {
  try {
    const url = new URL(raw.trim());
    return (url.protocol === "http:" || url.protocol === "https:") && PORTAL_HOST_RE.test(url.hostname.replace(/\.+$/, ""));
  } catch {
    return false;
  }
}

/**
 * The portal page a task is made for: the job's source URL when it is on the allowlist, otherwise
 * the first allowlisted apply link of the post, otherwise null (not a portal job).
 */
export function portalUrlOf(job: Pick<JobRow, "sourceUrl">, triage: Pick<Triage, "applyUrls">): string | null {
  const candidates = [job.sourceUrl, ...triage.applyUrls].filter((u): u is string => u !== null);
  return candidates.map((u) => u.trim()).find((u) => isAllowedPortalUrl(u)) ?? null;
}

/** The portal channel runs only when the app has a task queue for the extension and portal apply is not off. */
export function portalActive(deps: Pick<PipelineDeps, "portalTasks" | "getSettings">): boolean {
  return deps.portalTasks !== undefined && deps.getSettings().portalApplyMode !== "off";
}

export type PortalChannelOptions = {
  /**
   * True only for the user's "Retry portal once". Without it the channel never queues a task for a
   * job whose portal submit may have gone through.
   */
  allowUnconfirmedRetry?: boolean;
};

const payloadOf = (row: ApplicationRow): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(row.payloadJson);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/** A portal row that may have sent the application: still submitting, or failed unconfirmed. */
function mayHaveGoneOut(row: ApplicationRow): boolean {
  return row.status === "submitting" || (row.status === "failed" && payloadOf(row)["outcome"] === "unconfirmed");
}

/** The job's portal rows that may have sent an application (including ones a retry took over). */
export function unconfirmedPortalRows(apps: ApplicationRow[]): ApplicationRow[] {
  return apps.filter((a) => a.channel === "portal" && mayHaveGoneOut(a));
}

/** True once "Retry portal once" was used for this job: one of its unconfirmed rows names the retry task. */
export function portalRetryUsed(apps: ApplicationRow[]): boolean {
  return apps.some((a) => a.channel === "portal" && payloadOf(a)["retryTaskId"] !== undefined);
}

/**
 * The portal channel for one job: checks dedup, the daily portal cap and the fact-check limit, and
 * queues one task for the extension. The job then waits as `ready` / `portal_queued`; what happens
 * on the page is decided by `decide` when the extension reports.
 */
export async function portalChannel(
  job: JobRow,
  triage: Triage,
  deps: PipelineDeps,
  url: string,
  opts: PortalChannelOptions = {},
): Promise<ChannelResult> {
  const tasks = deps.portalTasks;
  const settings = deps.getSettings();
  if (tasks === undefined || settings.portalApplyMode === "off") return { state: "skipped", reason: "portal_off" };
  // A task of this job is still queued or running (an answer to another channel's question): it carries on.
  if (tasks.hasOpen(job.id)) return { state: "ready", reason: PORTAL_QUEUED };

  const dedupKey = job.dedupKey ?? dedupKeyFor(triage, job.sourceText);
  const own = deps.repo.applicationsFor(job.id).filter((a) => a.channel === "portal");
  const retry = opts.allowUnconfirmedRetry === true;
  // The retry may pass this job's own unconfirmed rows (the user checked them); nothing else.
  const blocked = retry
    ? own.some((a) => a.status === "sent") || deps.repo.hasPortalApplication(dedupKey, false, job.id)
    : deps.repo.hasPortalApplication(dedupKey, settings.practiceMode);
  if (blocked) {
    if (own.some((a) => a.status === "sent")) return { state: "sent", reason: null };
    if (settings.practiceMode && own.some((a) => a.status === "practiced")) return { state: "practiced", reason: null };
    if (!retry && own.some(mayHaveGoneOut)) return { state: "failed", reason: UNCONFIRMED_SUBMIT };
    return { state: "skipped", reason: "duplicate" };
  }

  if (!settings.practiceMode && deps.repo.countSentToday("portal", deps.now()) >= settings.dailyCaps.portal) {
    return { state: "ready", reason: "daily_cap" };
  }
  // The email channel may have used up fact-check rounds in this same run.
  const rounds = deps.repo.get(job.id)?.factCheckRounds ?? job.factCheckRounds;
  if (rounds >= MAX_FACT_CHECK_ROUNDS) return { state: "failed", reason: FACT_CHECK_UNRESOLVED };

  const mode = settings.practiceMode ? "practice" : settings.portalApplyMode === "auto" ? "auto" : "assisted";
  const task = tasks.create({ jobId: job.id, url, mode }, deps.now());
  if (retry) {
    // The rows stay in the history; the mark lets this one retry past them and uses the retry up.
    for (const row of own.filter((a) => a.status === "failed" && mayHaveGoneOut(a))) {
      deps.repo.updateApplication(row.id, { payloadJson: JSON.stringify({ ...payloadOf(row), retryTaskId: task.id }) });
    }
  }
  return { state: "ready", reason: PORTAL_QUEUED };
}

type EndedOutcome = { state: "failed" | "needs_user"; reason: string };

/** A task that waited on the user in the tab may have been finished there: the user checks it. */
function endedOutcome(task: PortalTaskRow, reason: string): EndedOutcome {
  return { state: task.step === "waiting_for_user" ? "needs_user" : "failed", reason };
}

/**
 * Records how a task ended without a decision on its job, unless the job has moved on: a newer task
 * is open, the portal outcome was already recorded, or a click of this task may have gone out (that
 * is an unconfirmed submit, settled on its own). Returns the stored job, or null when nothing changed.
 */
function settleEndedTask(
  deps: Pick<PipelineDeps, "repo">,
  tasks: PortalTaskRepo,
  task: PortalTaskRow,
  outcome: EndedOutcome,
): JobRow | null {
  const job = deps.repo.get(task.jobId);
  if (job === null || tasks.hasOpen(job.id)) return null;
  const memo = channelMemosOf(job).portal;
  if (memo?.state !== "ready" || memo.reason !== PORTAL_QUEUED) return null;
  const ownRows = deps.repo
    .applicationsFor(job.id)
    .filter((a) => a.channel === "portal" && payloadOf(a)["taskId"] === task.id);
  if (ownRows.some(mayHaveGoneOut)) return null;
  return recordPortalOutcome(deps, job, { ...outcome, url: task.url });
}

/**
 * For startup, after `recoverInterruptedSubmits`: every task that was handed out before the app
 * stopped is failed (leases live in memory, so nobody drives it any more) and never re-run by the
 * tool. Its job fails as `portal_interrupted`, or waits on the user when the task was waiting for
 * them in the tab. Queued tasks stay in the queue. Returns how many tasks were failed.
 */
export function recoverInterruptedPortalTasks(deps: Pick<PipelineDeps, "repo" | "now" | "portalTasks">): number {
  const tasks = deps.portalTasks;
  if (tasks === undefined) return 0;
  const failed = tasks.failHandedOut(deps.now());
  for (const task of failed) settleEndedTask(deps, tasks, task, endedOutcome(task, PORTAL_INTERRUPTED));
  return failed.length;
}

/**
 * For tasks that timed out (closed by `expireStale`) and had no open submit: the job fails as
 * `portal_timeout`, or waits on the user when the task was waiting for them (D6). Each job is
 * settled in the pipeline queue and the state-change hook is told afterwards. Pass this as the
 * portal API's `onExpired`.
 */
export async function onPortalTasksExpired(expired: PortalTaskRow[], deps: PipelineDeps): Promise<void> {
  for (const task of expired) await settleTask(task, endedOutcome(task, PORTAL_TIMEOUT), deps);
}

/** For a task the app refused to hand out (the portal API's `onRejected`): its job fails with `reason`. */
export async function failPortalTask(task: PortalTaskRow, reason: string, deps: PipelineDeps): Promise<void> {
  await settleTask(task, { state: "failed", reason }, deps);
}

async function settleTask(task: PortalTaskRow, outcome: EndedOutcome, deps: PipelineDeps): Promise<void> {
  const tasks = deps.portalTasks;
  if (tasks === undefined) return;
  const job = await exclusive(async () => settleEndedTask(deps, tasks, task, outcome));
  if (job !== null) await tellStateChange(deps, job);
}

/**
 * Settles jobs that wait as `ready` / `portal_queued` although no task of theirs is queued or
 * running: the portal API closed the task without a decision (portal apply switched off while it was
 * handed out, a decision that threw or broke the schema), so nothing would ever move the job. Such a
 * job fails as `portal: portal_task_closed` and the general Retry may queue the portal again.
 * A job with an open submit row is left alone: that is an unconfirmed submit, settled on its own.
 * Each job is settled in the pipeline queue, and the state-change hook is told afterwards. Returns
 * how many jobs were settled.
 */
export async function settleOrphanedPortalJobs(deps: PipelineDeps): Promise<number> {
  const tasks = deps.portalTasks;
  if (tasks === undefined) return 0;
  const candidates = deps.repo.list(1000).filter((j) => j.state === "ready" && j.reason?.includes(PORTAL_QUEUED) === true);
  let settled = 0;
  for (const candidate of candidates) {
    // Read again inside the queue: a run or a decision that came first may have moved the job on.
    const job = await exclusive(async (): Promise<JobRow | null> => {
      const current = deps.repo.get(candidate.id);
      if (current === null || current.state !== "ready" || current.reason?.includes(PORTAL_QUEUED) !== true) return null;
      const memo = channelMemosOf(current).portal;
      if (memo?.state !== "ready" || memo.reason !== PORTAL_QUEUED) return null;
      if (tasks.hasOpen(current.id)) return null;
      if (deps.repo.applicationsFor(current.id).some((a) => a.channel === "portal" && a.status === "submitting")) return null;
      return recordPortalOutcome(deps, current, { state: "failed", reason: PORTAL_TASK_CLOSED, url: memo.url });
    });
    if (job === null) continue;
    settled += 1;
    await tellStateChange(deps, job);
  }
  return settled;
}

/**
 * For the app's periodic sweep: times out stale tasks even when the extension never asks for work.
 * A task with an open submit becomes an unconfirmed submit; the others go through
 * `onPortalTasksExpired`. Then jobs whose task was closed without a decision are settled
 * (`settleOrphanedPortalJobs`). Returns how many tasks timed out.
 */
export async function sweepPortalTasks(deps: PipelineDeps): Promise<number> {
  const tasks = deps.portalTasks;
  if (tasks === undefined) return 0;
  const expired = tasks.expireStale(deps.now());
  const rest: PortalTaskRow[] = [];
  for (const task of expired) {
    if (openSubmitOf(deps, task) !== null) await closeOpenSubmit(task, PORTAL_TIMEOUT, deps);
    else rest.push(task);
  }
  await onPortalTasksExpired(rest, deps);
  await settleOrphanedPortalJobs(deps);
  return expired.length;
}
