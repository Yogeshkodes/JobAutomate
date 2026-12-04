import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isLinkedIn } from "../intake/intake.js";
import { PORTAL_STEPS, PORTAL_TASK_MODES, type PortalAction, type PortalStep, type PortalTaskMode } from "./protocol.js";

/** Time the extension has to report after each step (D4). */
export const STEP_DEADLINE_MS = 3 * 60_000;
/** Assisted mode: time the user has to finish in the tab before the task times out (D6). */
export const ASSISTED_WAIT_MS = 30 * 60_000;
/**
 * How long a task may wait to be picked up (the extension may be closed, or pacing may hold it
 * back behind earlier tasks). Once it is handed out, the 3-minute step deadline takes over. A task
 * that waited longer is timed out and never run automatically.
 */
export const QUEUE_TTL_MS = 60 * 60_000;

/** The one portal the extension may act on (D1). Matched as an exact host, never as a suffix. */
const ALLOWED_PORTAL_HOST = "www.naukri.com";

/**
 * Server-side allowlist for the URL of a portal task: https, host exactly `www.naukri.com`, default
 * port, no credentials, and never LinkedIn. The extension checks the same thing again, but the app
 * must not depend on that: this is what keeps a wrong URL from ever reaching the browser.
 */
export function isAllowedPortalUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (isLinkedIn(url)) return false;
  return (
    url.protocol === "https:" &&
    url.hostname === ALLOWED_PORTAL_HOST &&
    url.port === "" &&
    url.username === "" &&
    url.password === ""
  );
}

/** Thrown by `PortalTaskRepo.create` for a URL that is not on the allowlist. The message never echoes the URL. */
export class PortalUrlRejectedError extends Error {
  constructor() {
    super("portal_url_rejected: the URL is not on the portal allowlist.");
    this.name = "PortalUrlRejectedError";
  }
}

export type PortalTaskStatus = "open" | "done" | "failed" | "timeout";

/** A task handed out to the extension, with the lease id the extension must send with every report. */
export type LeasedPortalTask = PortalTaskRow & { leaseId: string };

export type PortalTaskRow = {
  id: number;
  jobId: number;
  url: string;
  mode: PortalTaskMode;
  step: PortalStep;
  status: PortalTaskStatus;
  createdAt: string;
  /** When an open task counts as stale. Set at creation (queue time) and renewed by each report. */
  deadlineAt: string;
  /** When the task was handed out, last reported, or closed; null while it still waits in the queue. */
  lastActionAt: string | null;
};

type Raw = Record<string, unknown>;

function toTask(r: Raw): PortalTaskRow {
  const step = r["step"] as string;
  const mode = r["mode"] as string;
  return {
    id: r["id"] as number,
    jobId: r["job_id"] as number,
    url: r["url"] as string,
    mode: (PORTAL_TASK_MODES as readonly string[]).includes(mode) ? (mode as PortalTaskMode) : "practice",
    step: (PORTAL_STEPS as readonly string[]).includes(step) ? (step as PortalStep) : "start",
    status: r["status"] as PortalTaskStatus,
    createdAt: r["created_at"] as string,
    deadlineAt: r["deadline_at"] as string,
    lastActionAt: (r["last_action_at"] as string | null) ?? null,
  };
}

const iso = (d: Date): string => d.toISOString();
const plus = (d: Date, ms: number): string => new Date(d.getTime() + ms).toISOString();
const deadlineFor = (step: PortalStep): number => (step === "waiting_for_user" ? ASSISTED_WAIT_MS : STEP_DEADLINE_MS);

/** The step a task moves to once the app has answered with `action` (stop and done close the task instead). */
export function stepAfter(action: PortalAction): PortalStep | null {
  switch (action.type) {
    case "click_apply":
      return "apply";
    case "answer":
      return action.awaitUser === true ? "waiting_for_user" : "questions";
    case "submit":
      return "submit";
    case "stop":
    case "done":
      return null;
  }
}

/**
 * The queue of tasks for the browser extension. All times are passed in (the app's injected clock)
 * and stored as ISO strings, which sort the same way as the instants they stand for.
 */
export class PortalTaskRepo {
  /**
   * Who may report on which task. In memory on purpose: a lease only matters while the extension is
   * working, and after a restart nobody holds one, so the task in progress may be handed out once more.
   */
  private readonly leases = new Map<number, string>();

  constructor(private readonly db: DatabaseSync) {}

  /** Throws `PortalUrlRejectedError` (and stores nothing) when `input.url` is not on the allowlist. */
  create(input: { jobId: number; url: string; mode: PortalTaskMode }, now: Date): PortalTaskRow {
    if (!isAllowedPortalUrl(input.url)) throw new PortalUrlRejectedError();
    const res = this.db
      .prepare(
        `INSERT INTO portal_tasks (job_id, url, mode, step, status, created_at, deadline_at)
         VALUES (?, ?, ?, 'start', 'open', ?, ?)`,
      )
      .run(input.jobId, input.url, input.mode, iso(now), plus(now, QUEUE_TTL_MS));
    const created = this.get(Number(res.lastInsertRowid));
    if (created === null) throw new Error("Portal task was not stored.");
    return created;
  }

  get(id: number): PortalTaskRow | null {
    const row = this.db.prepare("SELECT * FROM portal_tasks WHERE id = ?").get(id);
    return row ? toTask(row) : null;
  }

  forJob(jobId: number): PortalTaskRow[] {
    return this.db.prepare("SELECT * FROM portal_tasks WHERE job_id = ? ORDER BY id").all(jobId).map(toTask);
  }

  /**
   * The task the extension should work on now, with a fresh lease id, or null.
   *
   * - A task that is in progress (started, still open, not stale) and leased is NEVER handed out
   *   again: a second caller gets null, and only one task runs at a time. The lease ends when the
   *   task is closed or expires. (After a restart no lease is held, so such a task is leased anew.)
   * - Otherwise the oldest queued task is started, but only when at least `pacingSeconds` have
   *   passed since the last action on any other task (D2). Starting means: stamp `lastActionAt`, give
   *   it the 3-minute step deadline and lease it.
   *
   * Stale tasks are never returned; call `expireStale` first to close them.
   */
  nextOpen(now: Date, pacingSeconds: number): LeasedPortalTask | null {
    const nowIso = iso(now);
    const live = this.db
      .prepare(
        `SELECT * FROM portal_tasks
         WHERE status = 'open' AND deadline_at > ?
         ORDER BY (last_action_at IS NULL), id`,
      )
      .all(nowIso)
      .map(toTask);
    const inProgress = live.find((t) => t.lastActionAt !== null);
    if (inProgress) return this.leases.has(inProgress.id) ? null : this.lease(inProgress);

    const queued = live[0];
    if (queued === undefined) return null;

    const last = this.db
      .prepare("SELECT MAX(last_action_at) AS at FROM portal_tasks WHERE last_action_at IS NOT NULL")
      .get() as { at: string | null } | undefined;
    if (last?.at != null && now.getTime() - new Date(last.at).getTime() < pacingSeconds * 1000) return null;

    this.db
      .prepare("UPDATE portal_tasks SET last_action_at = ?, deadline_at = ? WHERE id = ? AND status = 'open'")
      .run(nowIso, plus(now, STEP_DEADLINE_MS), queued.id);
    const started = this.get(queued.id);
    return started === null ? null : this.lease(started);
  }

  /** True only while `leaseId` is the lease that `nextOpen` issued for this open task. */
  isLeaseHolder(id: number, leaseId: string): boolean {
    const held = this.leases.get(id);
    return held !== undefined && held === leaseId;
  }

  private lease(task: PortalTaskRow): LeasedPortalTask {
    const leaseId = randomBytes(16).toString("hex");
    this.leases.set(task.id, leaseId);
    return { ...task, leaseId };
  }

  /**
   * The extension reported on an open task and the app chose its next step. Gives the task a fresh
   * deadline for that step (so every successful report extends it), except that more reports during `waiting_for_user` do not push the
   * 30-minute limit back. Returns null (and changes nothing) for a task that is not open.
   */
  record(id: number, step: PortalStep, now: Date): PortalTaskRow | null {
    const current = this.get(id);
    if (current === null || current.status !== "open") return null;
    const keepDeadline = current.step === "waiting_for_user" && step === "waiting_for_user";
    this.db
      .prepare("UPDATE portal_tasks SET step = ?, last_action_at = ?, deadline_at = ? WHERE id = ? AND status = 'open'")
      .run(step, iso(now), keepDeadline ? current.deadlineAt : plus(now, deadlineFor(step)), id);
    return this.get(id);
  }

  /** Ends an open task. Returns false (and changes nothing) when the task is unknown or already closed. */
  close(id: number, status: Exclude<PortalTaskStatus, "open">, now: Date): boolean {
    const res = this.db
      .prepare("UPDATE portal_tasks SET status = ?, last_action_at = ? WHERE id = ? AND status = 'open'")
      .run(status, iso(now), id);
    this.leases.delete(id);
    return Number(res.changes) > 0;
  }

  /** True while the job has a task that is queued or running. */
  hasOpen(jobId: number): boolean {
    return this.db.prepare("SELECT 1 AS hit FROM portal_tasks WHERE job_id = ? AND status = 'open' LIMIT 1").get(jobId) !== undefined;
  }

  /**
   * For startup: leases live in memory, so a task that was handed out before the app stopped has
   * nobody driving it, and its page may be half done. Every such task (open and handed out) is
   * failed and returned as it was (its step tells the caller where it stopped). Tasks still waiting
   * in the queue stay. The failed ones are never handed out again.
   */
  failHandedOut(now: Date): PortalTaskRow[] {
    const handedOut = this.db
      .prepare("SELECT * FROM portal_tasks WHERE status = 'open' AND last_action_at IS NOT NULL ORDER BY id")
      .all()
      .map(toTask);
    const fail = this.db.prepare("UPDATE portal_tasks SET status = 'failed', last_action_at = ? WHERE id = ? AND status = 'open'");
    const failed: PortalTaskRow[] = [];
    for (const task of handedOut) {
      if (Number(fail.run(iso(now), task.id).changes) === 0) continue;
      this.leases.delete(task.id);
      failed.push(task);
    }
    return failed;
  }

  /** Times out every open task whose deadline has passed and returns them, so the caller can fail their jobs. */
  expireStale(now: Date): PortalTaskRow[] {
    const stale = this.db
      .prepare("SELECT * FROM portal_tasks WHERE status = 'open' AND deadline_at <= ? ORDER BY id")
      .all(iso(now))
      .map(toTask);
    const expired: PortalTaskRow[] = [];
    // lastActionAt stays as it was: a task that timed out in the queue never ran, so it must not pace the next one.
    const timeOut = this.db.prepare("UPDATE portal_tasks SET status = 'timeout' WHERE id = ? AND status = 'open'");
    for (const task of stale) {
      if (Number(timeOut.run(task.id).changes) === 0) continue;
      this.leases.delete(task.id);
      const closed = this.get(task.id);
      if (closed) expired.push(closed);
    }
    return expired;
  }
}
