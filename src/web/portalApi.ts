import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { PipelineDeps } from "../pipeline/processJob.js";
import {
  PortalActionSchema,
  ReportBodySchema,
  TASK_CLOSED_ACTION,
  type NextTask,
  type PortalAction,
  type PortalObservation,
} from "../portal/protocol.js";
import { closeOpenSubmit, openSubmitOf } from "../portal/decide.js";
import { isAllowedPortalUrl, stepAfter, type PortalTaskRepo, type PortalTaskRow } from "../portal/tasks.js";
import { createExtensionGuards, type ExtensionGuards } from "./extensionGuards.js";

export const PORTAL_NEXT_PATH = "/api/portal/next";
export const PORTAL_REPORT_PATH = "/api/portal/report";

/** Why a task was failed by this module itself (as opposed to by `decide`). */
export type PortalRejectReason = "portal_url_rejected";

/** A report is one page's observation: a few dozen questions at most. */
export const MAX_REPORT_BODY_BYTES = 256 * 1024;

export type PortalApiDeps = {
  tasks: PortalTaskRepo;
  /**
   * The app's one decision maker: given the task and what the extension sees, the next action.
   * It may change the job (and say so in its own logs); this module only closes the task. A throw
   * or an action that breaks the schema stops the task.
   */
  decide(task: PortalTaskRow, observation: PortalObservation): Promise<PortalAction>;
  /**
   * Told about tasks that passed their deadline (timed out here, never run again), so the caller can
   * fail their jobs with `portal_timeout`. Errors are logged by class and otherwise ignored.
   * A task with an open `submitting` row is not listed: this module already closed that row as an
   * unconfirmed submit and failed its job as `portal: unconfirmed_submit`, which a timeout must not hide.
   */
  onExpired?(tasks: PortalTaskRow[]): void | Promise<void>;
  /**
   * Told when a task was failed because it must not be handed to the extension (its URL is not on
   * the allowlist), so the caller can fail its job. Errors are logged by class and otherwise ignored.
   */
  onRejected?(task: PortalTaskRow, reason: PortalRejectReason): void | Promise<void>;
};

const errorName = (err: unknown): string => (err instanceof Error ? err.name : typeof err);

/**
 * Mounts the task protocol for the browser extension (D4):
 *
 * - `GET /api/portal/next` → `{ taskId, url, mode, step, leaseId }`, or 204 when there is no task,
 *   pacing holds the next one back, another caller holds the lease on the running task, or
 *   `portalApplyMode` is `off`. The URL is checked against the allowlist again before it is handed out.
 * - `POST /api/portal/report` `{ taskId, leaseId, observation }` → `{ action }`. Refused with
 *   `stop task_not_leased` unless the task is leased with that lease id.
 *
 * Same guards as `/api/intake` (extension Origin, bearer token, one shared rate limit), through the
 * `guards` object. The caller's CSRF guard must skip `PORTAL_REPORT_PATH`.
 */
export function mountPortalApi(
  app: Hono,
  deps: PipelineDeps,
  portal: PortalApiDeps,
  guards: ExtensionGuards = createExtensionGuards(deps),
): void {
  const { cors, refuse, originGuard, authenticate, rateLimit } = guards;
  const limitBody = bodyLimit({ maxSize: MAX_REPORT_BODY_BYTES, onError: (c) => refuse(c, 413) });

  /**
   * A task that ends without a decision while a click may be in flight: its open `submitting` row
   * becomes an unconfirmed submit and its job fails, inside the pipeline queue. Never throws.
   */
  async function failOpenSubmit(task: PortalTaskRow, detail: string): Promise<boolean> {
    try {
      return await closeOpenSubmit(task, detail, deps);
    } catch (err) {
      console.error(`Closing the open portal submit failed (${errorName(err)}).`);
      return false;
    }
  }

  /** Times out stale tasks and tells the caller. Runs before every lookup so a stale task is never used. */
  function expireStale(now: Date): void {
    const timedOut = portal.tasks.expireStale(now);
    if (timedOut.length === 0) return;
    const submitted = timedOut.filter((task) => openSubmitOf(deps, task) !== null);
    for (const task of submitted) void failOpenSubmit(task, "portal_timeout");
    const expired = timedOut.filter((task) => !submitted.includes(task));
    if (expired.length === 0) return;
    try {
      const pending = portal.onExpired?.(expired);
      if (pending instanceof Promise) {
        pending.catch((err: unknown) => console.error(`Portal expiry handler failed (${errorName(err)}).`));
      }
    } catch (err) {
      console.error(`Portal expiry handler failed (${errorName(err)}).`);
    }
  }

  /** Fails a task that must not reach the extension and tells the caller. Only the id and the reason are logged. */
  function reject(task: PortalTaskRow, reason: PortalRejectReason, now: Date): void {
    portal.tasks.close(task.id, "failed", now);
    console.error(`Portal task ${task.id} refused: ${reason}.`);
    try {
      const pending = portal.onRejected?.(task, reason);
      if (pending instanceof Promise) {
        pending.catch((err: unknown) => console.error(`Portal rejection handler failed (${errorName(err)}).`));
      }
    } catch (err) {
      console.error(`Portal rejection handler failed (${errorName(err)}).`);
    }
  }

  function reply(c: Context, action: PortalAction) {
    return c.json({ action });
  }

  app.options(PORTAL_NEXT_PATH, guards.preflight("GET"));
  app.options(PORTAL_REPORT_PATH, guards.preflight("POST"));

  app.get(PORTAL_NEXT_PATH, originGuard, authenticate, rateLimit, (c) => {
    cors(c);
    c.header("Cache-Control", "no-store");
    const now = deps.now();
    expireStale(now);
    const settings = deps.getSettings();
    if (settings.portalApplyMode === "off") return c.body(null, 204);
    const leased = portal.tasks.nextOpen(now, settings.portalPacingSeconds);
    if (leased === null) return c.body(null, 204);
    const { leaseId, ...task } = leased;
    // Defence in depth: create() already refuses other URLs, but a row can come from older data.
    if (!isAllowedPortalUrl(task.url)) {
      reject(task, "portal_url_rejected", now);
      return c.body(null, 204);
    }
    const body: NextTask = { taskId: task.id, url: task.url, mode: task.mode, step: task.step, leaseId };
    return c.json(body);
  });

  app.post(PORTAL_REPORT_PATH, originGuard, authenticate, rateLimit, limitBody, async (c) => {
    cors(c);
    c.header("Cache-Control", "no-store");
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) {
      return refuse(c, 415);
    }

    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "The body is not valid JSON." }, 400);
    }
    const parsed = ReportBodySchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: "The request does not match the expected shape." }, 400);
    const { taskId, leaseId, observation } = parsed.data;

    const now = deps.now();
    expireStale(now);
    const task = portal.tasks.get(taskId);
    if (task === null || task.status !== "open") return reply(c, TASK_CLOSED_ACTION);

    // Only the caller that was handed this task may drive it. A refusal changes nothing, so a stale
    // or second caller cannot close the real holder's task or start one that was never handed out.
    if (!portal.tasks.isLeaseHolder(task.id, leaseId)) {
      return reply(c, { type: "stop", reason: "task_not_leased" });
    }

    if (deps.getSettings().portalApplyMode === "off") {
      await failOpenSubmit(task, "portal_off");
      portal.tasks.close(task.id, "failed", now);
      return reply(c, { type: "stop", reason: "portal_off" });
    }

    let action: PortalAction;
    try {
      const decided = PortalActionSchema.safeParse(await portal.decide(task, observation));
      if (decided.success) {
        action = decided.data;
      } else {
        await failOpenSubmit(task, "invalid_action");
        portal.tasks.close(task.id, "failed", now);
        return reply(c, { type: "stop", reason: "invalid_action" });
      }
    } catch (err) {
      // Only the error class is logged: the message could echo page text or a secret.
      console.error(`Portal decision failed (${errorName(err)}).`);
      await failOpenSubmit(task, "decision_error");
      portal.tasks.close(task.id, "failed", now);
      return reply(c, { type: "stop", reason: "decision_error" });
    }

    // The task may have been closed while decide ran; then this answer no longer applies.
    if (action.type === "stop" || action.type === "done") {
      const closed = portal.tasks.close(task.id, action.type === "done" ? "done" : "failed", now);
      return reply(c, closed ? action : TASK_CLOSED_ACTION);
    }
    const step = stepAfter(action);
    const recorded = step === null ? null : portal.tasks.record(task.id, step, now);
    return reply(c, recorded === null ? TASK_CLOSED_ACTION : action);
  });
}
