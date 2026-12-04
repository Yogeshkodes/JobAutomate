/**
 * The app's one decision maker for portal tasks (D3, D5-D8). The browser extension reports what the
 * portal page shows; this module answers with the single next action and records what happened on
 * the job. The safety rules live here:
 *
 * - `practice` (practice mode on, or a task created in practice): read only. It records the page
 *   (and the screening questions it shows) as a `practiced` application and finishes. It never
 *   clicks Apply, never answers, never submits.
 * - `assisted`: never clicks Apply or submits. It fills the screening answers it can (planned and
 *   claim-checked) with `awaitUser`, and waits for the user to finish in the tab.
 * - `auto`: clicks Apply and submits only when dedup, the daily portal cap and the fact-check limit
 *   allow it, and only after the `submitting` application row is written (record before the click).
 * - Anything unknown stops the task: a question nobody can answer → `needs_input`, a page the app
 *   does not recognise or a failed fill → `needs_user`. Nothing is submitted after such a report.
 *
 * One submit per task. A task has at most one write-ahead (`submitting`) row, and it is never
 * re-armed. Two actions touch it:
 *   - `click_apply` writes it (record before the click), without a `submitted` mark. Naukri may treat
 *     the click as a direct apply, so the next report may be the confirmation, or the questions.
 *   - the first `submit` marks it `submitted` (writing it first when the questions showed before any
 *     click). From then on the confirmation (or the "Applied" button, which Naukri may show
 *     instead) is the only report that can lead anywhere but a stop: the same questions again (a
 *     validation error), different questions, the Apply button, an unknown page, a login page, all
 *     end the task as an unconfirmed submit (`portal: unconfirmed_submit`) and never a second submit.
 * The mark is stored on the row itself, so a restart in between keeps it.
 *
 * Pacing between two portal applications is enforced where tasks are handed out
 * (`PortalTaskRepo.nextOpen`, one task at a time), so a decision never starts a second application
 * while another one runs.
 *
 * Every decision runs inside the pipeline's exclusive queue, so its dedup check and its write-ahead
 * row cannot interleave with another decision or a pipeline run.
 */
import { TriageSchema, type Triage } from "../ai/types.js";
import type { ApplicationRow, JobRow, JobState } from "../db/jobs.js";
import type { FieldDescriptor } from "../forms/fields.js";
import { planFields } from "../forms/mapFields.js";
import { isLinkedIn } from "../intake/intake.js";
import { UNCONFIRMED_SUBMIT, formTarget } from "../pipeline/applyForm.js";
import {
  FACT_CHECK_UNRESOLVED,
  MAX_FACT_CHECK_ROUNDS,
  PORTAL_WAITING_FOR_OTHER_QUESTION,
  channelMemosOf,
  dedupKeyFor,
  exclusive,
  failureReason,
  otherChannelQuestionOpen,
  recordPortalOutcome,
  runFormChannel,
  tellStateChange,
  type PipelineDeps,
} from "../pipeline/processJob.js";
import { normaliseLabel } from "../profile/store.js";
import { TASK_CLOSED_ACTION, type PortalAction, type PortalObservation, type PortalTaskMode } from "./protocol.js";
import type { PortalTaskRepo, PortalTaskRow } from "./tasks.js";

/** A task that needs more automatic actions than this is stuck in a loop on the page. */
export const MAX_AUTO_ACTIONS = 60;

/** Hosts of the portals the extension works on (D1); a "company site" link back to one is no hand-off. */
const PORTAL_HOST_RE = /(^|\.)naukri\.com$/i;

/**
 * `unknown` notes that name what went wrong, and the reason the job is handed over with. A note not
 * listed here (an unrecognised or unreadable page, or anything new) is shown as `portal_unknown_page`.
 * The runner's own failures (extension switched off, page load or task timeout, tab moved to another
 * origin, no contact with the app, unexpected error) are not about the page, so they share one reason.
 */
const UNKNOWN_NOTE_REASONS: Record<string, string> = {
  fill_failed: "portal_fill_failed",
  page_changed: "portal_page_changed",
  runner_disabled: "portal_runner_error",
  page_load_timeout: "portal_runner_error",
  origin_changed: "portal_runner_error",
  report_failed: "portal_runner_error",
  task_timeout: "portal_runner_error",
  unexpected_error: "portal_runner_error",
};

function unknownReasonFor(note: string | undefined): string {
  return note !== undefined && Object.hasOwn(UNKNOWN_NOTE_REASONS, note)
    ? (UNKNOWN_NOTE_REASONS[note] ?? "portal_unknown_page")
    : "portal_unknown_page";
}

/**
 * What a decision remembers about a task between two reports, in this process only. Losing it (an
 * app restart) is safe: auto mode then answers the shown questions again before it submits, and
 * assisted mode fills the shown questions once more.
 */
type TaskNotes = {
  /** Auto: the questions last answered and not yet submitted, or null. */
  answered: string | null;
  /** Assisted: the questions already filled in this task. */
  filled: Set<string>;
  /** Auto: click, answer and submit actions handed out so far. */
  autoActions: number;
};

export class PortalMemory {
  private readonly notes = new Map<number, TaskNotes>();

  of(taskId: number): TaskNotes {
    let notes = this.notes.get(taskId);
    if (notes === undefined) {
      notes = { answered: null, filled: new Set(), autoActions: 0 };
      this.notes.set(taskId, notes);
    }
    return notes;
  }

  forget(taskId: number): void {
    this.notes.delete(taskId);
  }
}

const sharedMemory = new PortalMemory();

export type PortalDecideDeps = PipelineDeps & {
  tasks: PortalTaskRepo;
  /** Notes kept between reports. Defaults to one store shared by the process. */
  memory?: PortalMemory;
  /**
   * Starts the career-form channel for a job whose portal page sends applicants to the company's
   * own site. Called after the decision has left the pipeline queue, never awaited. Defaults to
   * `runFormChannel`.
   */
  startFormChannel?: (jobId: number) => Promise<unknown>;
};

/** How the portal channel last ended for a job (stored with its pending data), or null. */
export function portalMemoOf(job: JobRow): { state: string; reason: string | null; url: string } | null {
  return channelMemosOf(job).portal ?? null;
}

type Mode = "off" | "practice" | "assisted" | "auto";

/** The strictest of the task's mode and the current settings: a setting changed mid-task only ever narrows it. */
function effectiveMode(taskMode: PortalTaskMode, settings: ReturnType<PipelineDeps["getSettings"]>): Mode {
  if (settings.portalApplyMode === "off") return "off";
  if (settings.practiceMode || taskMode === "practice") return "practice";
  return taskMode === "assisted" || settings.portalApplyMode === "assisted" ? "assisted" : "auto";
}

type Decision = {
  action: PortalAction;
  /** The job row after a write, so the state-change hook can be told once the queue moved on. */
  job?: JobRow;
  /** A job whose form channel should run after this decision. */
  handOff?: number;
};

type Ctx = {
  deps: PortalDecideDeps;
  task: PortalTaskRow;
  job: JobRow;
  triage: Triage;
  dedupKey: string;
  mode: Exclude<Mode, "off">;
  notes: TaskNotes;
  target: string;
  /** This task's write-ahead row while it is still `submitting`, or null. */
  ownRow: ApplicationRow | null;
};

const errorName = (err: unknown): string => (err instanceof Error ? err.name : typeof err);

/**
 * Decides the next action for an open portal task from what the extension observed, and records
 * the outcome on the job. Never returns `click_apply`, `answer` or `submit` in practice mode or
 * when portal apply is off, and never `click_apply` or `submit` in assisted mode.
 */
export async function decidePortalAction(
  task: PortalTaskRow,
  observation: PortalObservation,
  deps: PortalDecideDeps,
): Promise<PortalAction> {
  const decision = await exclusive(() => decideInQueue(task.id, observation, deps));
  if (decision.job) await tellStateChange(deps, decision.job);
  if (decision.handOff !== undefined) startHandOff(deps, decision.handOff);
  return decision.action;
}

function startHandOff(deps: PortalDecideDeps, jobId: number): void {
  const start = deps.startFormChannel ?? ((id: number) => runFormChannel(id, deps));
  start(jobId).catch((err: unknown) => {
    // The class only: a message could quote page text or a URL.
    console.error(`The company-site hand-off failed (${errorName(err)}).`);
  });
}

async function decideInQueue(taskId: number, observation: PortalObservation, deps: PortalDecideDeps): Promise<Decision> {
  const memory = deps.memory ?? sharedMemory;
  // Read again inside the queue: the task may have timed out while this report waited.
  const task = deps.tasks.get(taskId);
  if (task === null || task.status !== "open") {
    memory.forget(taskId);
    return { action: TASK_CLOSED_ACTION };
  }
  const decision = await decideForTask(task, observation, deps, memory.of(task.id));
  if (decision.action.type === "stop" || decision.action.type === "done") memory.forget(task.id);
  return decision;
}

async function decideForTask(
  task: PortalTaskRow,
  observation: PortalObservation,
  deps: PortalDecideDeps,
  notes: TaskNotes,
): Promise<Decision> {
  const mode = effectiveMode(task.mode, deps.getSettings());
  const job = deps.repo.get(task.jobId);
  if (job === null) return { action: { type: "stop", reason: "job_missing" } };
  const ownRow = ownSubmittingRow(deps, job.id, task.id);
  // The submit has gone out: only the confirmation may go on, everything else is an unconfirmed submit.
  if (ownRow !== null && isSubmitted(ownRow) && !confirmsApplication(observation)) {
    return unconfirmedSubmit(deps, job, task, ownRow, "no_confirmation_after_submit");
  }
  const target = targetOf(task.url);
  const triage = parseTriage(job);
  if (mode === "off" || triage === null) {
    const reason = mode === "off" ? "portal_off" : "portal_job_not_ready";
    // Nothing of ours is in flight: just stop. Otherwise the click needs the user's eye.
    if (ownRow === null && mode === "off") return { action: { type: "stop", reason } };
    closeOwnRow(deps, ownRow, observation, reason);
    return toUser(deps, job, task, reason);
  }

  const ctx: Ctx = {
    deps,
    task,
    job,
    triage,
    dedupKey: job.dedupKey ?? dedupKeyFor(triage, job.sourceText),
    mode,
    notes,
    target,
    ownRow,
  };
  try {
    return await decideObserved(ctx, observation);
  } catch (err) {
    // A failed AI call or planner bug: nothing more is done on the page.
    const reason = failureReason(err);
    closeOwnRow(deps, ctx.ownRow, observation, "decision_error");
    return { action: { type: "stop", reason: "decision_error" }, job: settle(ctx, { state: "failed", reason }) };
  }
}

async function decideObserved(ctx: Ctx, observation: PortalObservation): Promise<Decision> {
  switch (observation.kind) {
    case "login":
      return stopForUser(ctx, observation, "portal_login_required");
    case "unknown":
      return stopForUser(ctx, observation, unknownReasonFor(observation.note));
    case "confirmation":
      return recordSent(ctx, observation.byUser === true);
    case "questions":
      return onQuestions(ctx, observation.questions);
    case "apply_button":
      switch (observation.button) {
        case "applied":
          return recordSent(ctx, false);
        case "company_site":
          return onCompanySite(ctx, observation, observation.companyUrl);
        case "apply":
          return onApplyButton(ctx, observation);
      }
  }
}

// ---------------------------------------------------------------------------------------------
// Page states
// ---------------------------------------------------------------------------------------------

async function onApplyButton(ctx: Ctx, observation: PortalObservation): Promise<Decision> {
  if (ctx.mode === "practice") return practise(ctx, observation, []);
  // The Apply button is still there after our click: it may or may not have gone through.
  if (ctx.ownRow !== null) return stopForUser(ctx, observation, "portal_unconfirmed");
  // Assisted, after the first report: the user has not clicked Apply yet.
  if (ctx.task.step === "waiting_for_user") return { action: waitForUser([]) };

  const blocked = startGate(ctx, observation);
  if (blocked) return blocked;
  if (ctx.mode === "assisted") return { action: waitForUser([]) };

  const tooMany = countAutoAction(ctx, observation);
  if (tooMany) return tooMany;
  writeAhead(ctx);
  return { action: { type: "click_apply" } };
}

async function onQuestions(ctx: Ctx, shown: FieldDescriptor[]): Promise<Decision> {
  const observation: PortalObservation = { kind: "questions", questions: shown };
  if (ctx.mode === "practice") return practise(ctx, observation, shown);

  // The first report of a task, with the questionnaire already open: check before helping at all.
  if (ctx.task.step === "start" && ctx.ownRow === null) {
    const blocked = startGate(ctx, observation);
    if (blocked) return blocked;
  }
  return ctx.mode === "assisted" ? assistedQuestions(ctx, shown) : autoQuestions(ctx, shown);
}

async function autoQuestions(ctx: Ctx, shown: FieldDescriptor[]): Promise<Decision> {
  const observation: PortalObservation = { kind: "questions", questions: shown };
  const tooMany = countAutoAction(ctx, observation);
  if (tooMany) return tooMany;

  const fingerprint = fingerprintOf(shown);
  if (ctx.task.step === "questions" && ctx.notes.answered !== null) {
    // The answers went into exactly these questions: send them. Anything else is not what was filled.
    if (ctx.notes.answered !== fingerprint) return stopForUser(ctx, observation, "portal_page_changed");
    if (ctx.ownRow === null) {
      const blocked = startGate(ctx, observation);
      if (blocked) return blocked;
      writeAhead(ctx);
    }
    markSubmitted(ctx);
    ctx.notes.answered = null;
    return { action: { type: "submit" } };
  }

  // Still loading: wait for the questions rather than submitting an empty round.
  if (shown.length === 0) {
    ctx.notes.answered = null;
    return { action: { type: "answer", fields: [] } };
  }

  const planned = await plan(ctx, observation, shown);
  if ("decision" in planned) return planned.decision;
  ctx.notes.answered = fingerprint;
  noteFills(ctx, shown, planned.fills);
  return { action: { type: "answer", fields: planned.fills } };
}

async function assistedQuestions(ctx: Ctx, shown: FieldDescriptor[]): Promise<Decision> {
  // Only questions not filled before in this task: a second fill would overwrite what the user typed.
  const fresh = shown.filter((field) => !ctx.notes.filled.has(questionKey(field)));
  if (fresh.length === 0) return { action: waitForUser([]) };

  const planned = await plan(ctx, { kind: "questions", questions: shown }, fresh);
  if ("decision" in planned) return planned.decision;
  for (const field of fresh) ctx.notes.filled.add(questionKey(field));
  return { action: waitForUser(planned.fills) };
}

function onCompanySite(ctx: Ctx, observation: PortalObservation, companyUrl: string | undefined): Decision {
  const url = companyUrl === undefined ? null : safeUrl(companyUrl);
  // No readable link, or one the form channel must not open: the user takes it from the job page.
  if (url === null || isLinkedIn(url) || PORTAL_HOST_RE.test(url.hostname.replace(/\.+$/, ""))) {
    return stopForUser(ctx, observation, "portal_company_site");
  }
  if (ctx.ownRow !== null) return stopForUser(ctx, observation, "portal_unconfirmed");

  // The form channel takes the first usable apply link, so the company's own page goes first.
  const applyUrls = [url.href, ...ctx.triage.applyUrls.filter((u) => u !== url.href)];
  const job = ctx.deps.repo.update(ctx.job.id, { triageJson: JSON.stringify({ ...ctx.triage, applyUrls }) });
  return { action: { type: "done" }, job, handOff: job.id };
}

/** The portal shows the application as made (confirmation, or the "Applied" button). */
function recordSent(ctx: Ctx, byUser: boolean): Decision {
  const { deps } = ctx;
  if (ctx.ownRow !== null) {
    deps.repo.updateApplication(ctx.ownRow.id, {
      status: "sent",
      payloadJson: JSON.stringify({ ...payloadOf(ctx.ownRow), outcome: "sent" }),
      error: null,
    });
  } else {
    // Our own clicks always leave a row. Without one, the user finished it (assisted) or it was
    // applied before; either way it is recorded so the role is never applied to again.
    const waited = ctx.task.step === "waiting_for_user";
    deps.repo.recordApplication({
      jobId: ctx.job.id,
      channel: "portal",
      target: ctx.target,
      status: "sent",
      payloadJson: JSON.stringify({
        taskId: ctx.task.id,
        url: ctx.task.url,
        mode: ctx.mode,
        outcome: "sent",
        ...(waited || byUser ? { byUser: true } : { alreadyApplied: true }),
      }),
      error: null,
    });
  }
  return { action: { type: "done" }, job: settle(ctx, { state: "sent", reason: null }) };
}

/** D3: practice reads the page and records it, nothing else. */
function practise(ctx: Ctx, observation: PortalObservation, shown: FieldDescriptor[]): Decision {
  const { deps } = ctx;
  if (ctx.ownRow !== null) return stopForUser(ctx, observation, "portal_unconfirmed");

  if (deps.repo.hasPortalApplication(ctx.dedupKey, true)) return duplicate(ctx, observation, true);

  deps.repo.recordApplication({
    jobId: ctx.job.id,
    channel: "portal",
    target: ctx.target,
    status: "practiced",
    payloadJson: JSON.stringify({
      taskId: ctx.task.id,
      url: ctx.task.url,
      mode: "practice",
      observed: observation.kind,
      ...(observation.kind === "apply_button" ? { button: observation.button } : {}),
      questions: shown.map((f) => ({ label: f.label, kind: f.kind, required: f.required, options: f.options })),
      outcome: "practiced",
    }),
    error: null,
  });
  return { action: { type: "done" }, job: settle(ctx, { state: "practiced", reason: null }) };
}

// ---------------------------------------------------------------------------------------------
// Checks and records
// ---------------------------------------------------------------------------------------------

/**
 * D7/D8, before the first step that could lead to an application: the role was not applied to
 * through the portal yet (sent, submitting, or unconfirmed anywhere), today's portal cap is not
 * reached, and the job has fact-check rounds left. Returns the stop decision, or null to go on.
 */
function startGate(ctx: Ctx, observation: PortalObservation): Decision | null {
  const { deps } = ctx;
  const settings = deps.getSettings();
  // Practice never gets here, so practised rows do not block a real application.
  if (deps.repo.hasPortalApplication(ctx.dedupKey, false)) return duplicate(ctx, observation, false);
  if (deps.repo.countSentToday("portal", deps.now()) >= settings.dailyCaps.portal) {
    return { action: { type: "stop", reason: "daily_cap" }, job: settle(ctx, { state: "ready", reason: "daily_cap" }) };
  }
  if (ctx.job.factCheckRounds >= MAX_FACT_CHECK_ROUNDS) {
    return {
      action: { type: "stop", reason: FACT_CHECK_UNRESOLVED },
      job: settle(ctx, { state: "failed", reason: FACT_CHECK_UNRESOLVED }),
    };
  }
  return null;
}

function duplicate(ctx: Ctx, observation: PortalObservation, includePracticed: boolean): Decision {
  const own = ctx.deps.repo.applicationsFor(ctx.job.id).filter((a) => a.channel === "portal");
  if (own.some((a) => a.status === "sent")) {
    return { action: { type: "done" }, job: settle(ctx, { state: "sent", reason: null }) };
  }
  if (includePracticed && own.some((a) => a.status === "practiced")) {
    return { action: { type: "done" }, job: settle(ctx, { state: "practiced", reason: null }) };
  }
  // This job's own earlier click may have gone through: the user checks, the tool never clicks again.
  if (own.some((a) => a.status === "submitting" || (a.status === "failed" && payloadOf(a)["outcome"] === "unconfirmed"))) {
    return stopForUser(ctx, observation, "portal_unconfirmed");
  }
  return { action: { type: "stop", reason: "duplicate" }, job: settle(ctx, { state: "dropped", reason: "duplicate" }) };
}

function countAutoAction(ctx: Ctx, observation: PortalObservation): Decision | null {
  ctx.notes.autoActions += 1;
  return ctx.notes.autoActions > MAX_AUTO_ACTIONS ? stopForUser(ctx, observation, "portal_too_many_steps") : null;
}

/** I1: the row exists before the first click that may send the application. */
function writeAhead(ctx: Ctx): void {
  ctx.ownRow = ctx.deps.repo.recordApplication({
    jobId: ctx.job.id,
    channel: "portal",
    target: ctx.target,
    status: "submitting",
    payloadJson: JSON.stringify({ taskId: ctx.task.id, url: ctx.task.url, mode: ctx.mode, fills: [] }),
    error: null,
  });
}

/** After a submit, the confirmation or the "Applied" button both say the application went through. */
function confirmsApplication(observation: PortalObservation): boolean {
  return observation.kind === "confirmation" || (observation.kind === "apply_button" && observation.button === "applied");
}

/** The row of a task whose `submit` action has been handed out: the page may have sent the application. */
function isSubmitted(row: ApplicationRow): boolean {
  return payloadOf(row)["submitted"] === true;
}

/** Marks the write-ahead row before `submit` is returned; the mark is never removed. */
function markSubmitted(ctx: Ctx): void {
  if (ctx.ownRow === null) throw new Error("A submit needs its write-ahead row.");
  ctx.ownRow = ctx.deps.repo.updateApplication(ctx.ownRow.id, {
    payloadJson: JSON.stringify({ ...payloadOf(ctx.ownRow), submitted: true }),
  });
}

/** Keeps the answers given on the write-ahead row, so the job page shows what was sent. */
function noteFills(ctx: Ctx, shown: FieldDescriptor[], fills: { id: string; value: string }[]): void {
  if (ctx.ownRow === null || fills.length === 0) return;
  const labels = new Map(shown.map((f) => [f.id, f.label]));
  const payload = payloadOf(ctx.ownRow);
  const earlier = Array.isArray(payload["fills"]) ? (payload["fills"] as unknown[]) : [];
  const added = fills.map((f) => ({ label: labels.get(f.id) ?? f.id, value: f.value }));
  ctx.ownRow = ctx.deps.repo.updateApplication(ctx.ownRow.id, {
    payloadJson: JSON.stringify({ ...payload, fills: [...earlier, ...added] }),
  });
}

/**
 * Ends this task's write-ahead row when the task stops before a confirmation. With the
 * questionnaire still open and no submit handed out, nothing has gone out yet, so the row is just
 * stopped. After a submit, or after any other page (a click with no clear result, a failed fill),
 * it may have gone through: unconfirmed, which blocks the role from being applied to again until
 * the user looks.
 */
function closeOwnRow(
  deps: PortalDecideDeps,
  row: ApplicationRow | null,
  observation: PortalObservation,
  reason: string,
): void {
  if (row === null) return;
  const open = observation.kind === "questions" && !isSubmitted(row);
  deps.repo.updateApplication(row.id, {
    status: "failed",
    payloadJson: JSON.stringify({ ...payloadOf(row), outcome: open ? "stopped" : "unconfirmed", detail: reason }),
    error: open ? reason : UNCONFIRMED_SUBMIT,
  });
}

/** Closes `row` as an unconfirmed submit and fails its job. Used by the decision and by the API's stops. */
function unconfirmedSubmit(
  deps: PipelineDeps,
  job: JobRow,
  task: PortalTaskRow,
  row: ApplicationRow,
  detail: string,
): Decision {
  deps.repo.updateApplication(row.id, {
    status: "failed",
    payloadJson: JSON.stringify({ ...payloadOf(row), outcome: "unconfirmed", detail }),
    error: UNCONFIRMED_SUBMIT,
  });
  return {
    action: { type: "stop", reason: "portal_unconfirmed" },
    job: writeOutcome(deps, job, task, { state: "failed", reason: UNCONFIRMED_SUBMIT }),
  };
}

/** The task's open write-ahead row, or null. */
export function openSubmitOf(deps: Pick<PipelineDeps, "repo">, task: PortalTaskRow): ApplicationRow | null {
  return ownSubmittingRow(deps, task.jobId, task.id);
}

/**
 * For a task that ends without a decision (portal apply switched off, a failed decision, a timeout):
 * an open `submitting` row means a click may have gone out, so the row becomes an unconfirmed submit
 * and the job fails as `portal: unconfirmed_submit`. Runs in the pipeline queue, like a decision.
 * Returns whether there was an open row.
 */
export async function closeOpenSubmit(
  task: PortalTaskRow,
  detail: string,
  deps: PipelineDeps & { memory?: PortalMemory },
): Promise<boolean> {
  const job = await exclusive(async () => {
    const row = openSubmitOf(deps, task);
    const current = deps.repo.get(task.jobId);
    if (row === null || current === null) return null;
    const { job: failed } = unconfirmedSubmit(deps, current, task, row, detail);
    return failed ?? null;
  });
  (deps.memory ?? sharedMemory).forget(task.id);
  if (job === null) return false;
  await tellStateChange(deps, job);
  return true;
}

type Planned = { fills: { id: string; value: string }[] } | { decision: Decision };

/** planFields for the shown questions; unknown, unchecked or unfillable answers stop the task. */
async function plan(ctx: Ctx, observation: PortalObservation, fields: FieldDescriptor[]): Promise<Planned> {
  const { deps } = ctx;
  if (ctx.job.factCheckRounds >= MAX_FACT_CHECK_ROUNDS) {
    closeOwnRow(deps, ctx.ownRow, observation, FACT_CHECK_UNRESOLVED);
    return {
      decision: {
        action: { type: "stop", reason: FACT_CHECK_UNRESOLVED },
        job: settle(ctx, { state: "failed", reason: FACT_CHECK_UNRESOLVED }),
      },
    };
  }

  const planned = await planFields(fields, ctx.triage, deps.getProfile(), deps.ai);

  // A job has one open question: the email or form channel already asked theirs, so this task stops
  // without asking (and without using a fact-check round). It runs again after that answer.
  if ((planned.unsupported.length > 0 || planned.question !== null) && otherChannelQuestionOpen(ctx.job)) {
    closeOwnRow(deps, ctx.ownRow, observation, PORTAL_WAITING_FOR_OTHER_QUESTION);
    return {
      decision: {
        action: { type: "stop", reason: PORTAL_WAITING_FOR_OTHER_QUESTION },
        job: settle(ctx, { state: "needs_input", reason: PORTAL_WAITING_FOR_OTHER_QUESTION }),
      },
    };
  }

  if (planned.unsupported.length > 0) {
    const rounds = ctx.job.factCheckRounds + 1;
    ctx.job = deps.repo.update(ctx.job.id, { factCheckRounds: rounds });
    closeOwnRow(deps, ctx.ownRow, observation, rounds >= MAX_FACT_CHECK_ROUNDS ? FACT_CHECK_UNRESOLVED : "needs_input");
    if (rounds >= MAX_FACT_CHECK_ROUNDS) {
      return {
        decision: {
          action: { type: "stop", reason: FACT_CHECK_UNRESOLVED },
          job: settle(ctx, { state: "failed", reason: FACT_CHECK_UNRESOLVED }),
        },
      };
    }
    return {
      decision: {
        action: { type: "stop", reason: "needs_input" },
        job: settle(ctx, {
          state: "needs_input",
          reason: null,
          question: planned.question ?? "",
          pending: { kind: "fact_check", items: planned.unsupported },
        }),
      },
    };
  }
  if (planned.question !== null) {
    closeOwnRow(deps, ctx.ownRow, observation, "needs_input");
    return {
      decision: {
        action: { type: "stop", reason: "needs_input" },
        job: settle(ctx, { state: "needs_input", reason: null, question: planned.question, pending: { kind: "question" } }),
      },
    };
  }
  // The answer action types and picks; it cannot upload a file.
  const required = new Set(fields.filter((f) => f.required).map((f) => f.id));
  if (planned.resumeFieldIds.some((id) => required.has(id))) {
    return { decision: stopForUser(ctx, observation, "portal_file_upload") };
  }
  return { fills: planned.fills };
}

/** Stops the task and hands the job to the user with `reason`. */
function stopForUser(ctx: Ctx, observation: PortalObservation, reason: string): Decision {
  closeOwnRow(ctx.deps, ctx.ownRow, observation, reason);
  return toUser(ctx.deps, ctx.job, ctx.task, reason);
}

function toUser(deps: PortalDecideDeps, job: JobRow, task: PortalTaskRow, reason: string): Decision {
  return {
    action: { type: "stop", reason: "needs_user" },
    job: writeOutcome(deps, job, task, { state: "needs_user", reason }),
  };
}

type Outcome = {
  state: JobState;
  reason: string | null;
  question?: string;
  pending?: { kind: "fact_check"; items: string[] } | { kind: "question" };
};

function settle(ctx: Ctx, outcome: Outcome): JobRow {
  ctx.job = writeOutcome(ctx.deps, ctx.job, ctx.task, outcome);
  return ctx.job;
}

/**
 * Stores the portal outcome on the job. What the email and form channels recorded is kept; the
 * portal's own result (with the job page link the user may need) goes next to it, and the job takes
 * the combined state of all channels (the portal's reason reads `portal: <reason>` there). A
 * portal question becomes the job's question, so the answer resumes the portal channel, unless
 * another channel's question is open: that one stays and the portal waits.
 */
function writeOutcome(deps: PipelineDeps, job: JobRow, task: PortalTaskRow, outcome: Outcome): JobRow {
  return recordPortalOutcome(deps, job, { ...outcome, url: task.url });
}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

function waitForUser(fields: { id: string; value: string }[]): PortalAction {
  return { type: "answer", fields, awaitUser: true };
}

function ownSubmittingRow(deps: Pick<PipelineDeps, "repo">, jobId: number, taskId: number): ApplicationRow | null {
  const rows = deps.repo
    .applicationsFor(jobId)
    .filter((a) => a.channel === "portal" && a.status === "submitting" && payloadOf(a)["taskId"] === taskId);
  return rows.at(-1) ?? null;
}

function payloadOf(row: ApplicationRow): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(row.payloadJson);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function parseTriage(job: JobRow): Triage | null {
  if (job.triageJson === null) return null;
  try {
    const parsed = TriageSchema.safeParse(JSON.parse(job.triageJson));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function safeUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function targetOf(raw: string): string {
  const url = safeUrl(raw);
  return url ? formTarget(url) : raw;
}

function questionKey(field: FieldDescriptor): string {
  return `${field.id}\u0000${normaliseLabel(field.label)}`;
}

function fingerprintOf(fields: FieldDescriptor[]): string {
  return JSON.stringify(fields.map((f) => [f.id, normaliseLabel(f.label), f.kind, f.options]));
}
