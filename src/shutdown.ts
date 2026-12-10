export type ShutdownTiming = {
  /** How long shutdown waits for a search run in flight before it moves on to draining the pipeline. */
  searchGraceMs: number;
  /** How long shutdown waits for a running job (a form mid-submit) before it stops anyway. */
  drainMs: number;
  /** How long ending a running `claude` call may take (the runner's kill grace plus its backstop). */
  claudeCloseMs: number;
  /** How long shutdown waits for the Telegram loop and a message in flight after the pipeline drained. */
  telegramGraceMs: number;
};

export const SHUTDOWN_TIMING: ShutdownTiming = {
  searchGraceMs: 10_000,
  drainMs: 30_000,
  claudeCloseMs: 10_000,
  telegramGraceMs: 5_000,
};

const DEADLINE_MARGIN_MS = 5_000;

/** The last-resort exit comes only after every wait above has had its full time. */
export function exitDeadlineMs(timing: ShutdownTiming = SHUTDOWN_TIMING): number {
  return timing.searchGraceMs + timing.drainMs + timing.claudeCloseMs + timing.telegramGraceMs + DEADLINE_MARGIN_MS;
}

export type ShutdownSteps = {
  /** Already started by the caller (the search timer and the bot stop taking work at once). */
  searchStopped: Promise<void>;
  telegramStopped: Promise<void>;
  drain(timeoutMs: number): Promise<boolean>;
  closeClaude(): Promise<void>;
  /** Synchronous: runs in the deadline handler right before the process exits. */
  killClaudeNow(): void;
  closeBrowser(): Promise<void>;
  closeDb(): void;
  exit(code: number): void;
  log(line: string): void;
  logError(line: string): void;
};

const errorName = (err: unknown): string => (err instanceof Error ? err.name : typeof err);

function delay<T>(ms: number, value: T): Promise<T> {
  return new Promise<T>((resolve) => setTimeout(() => resolve(value), ms).unref?.());
}

/**
 * Lets the running job finish (a form mid-submit records its outcome), ends any `claude` call still going
 * as soon as the pipeline has drained, and only then closes the browser and the database. If closing hangs,
 * the deadline kills the `claude` child (Windows does not end it with its parent) and exits.
 */
export async function runShutdown(steps: ShutdownSteps, timing: ShutdownTiming = SHUTDOWN_TIMING): Promise<void> {
  // A run cut off here is marked unconfirmed on the next start.
  setTimeout(() => {
    try {
      steps.killClaudeNow();
    } finally {
      steps.exit(1);
    }
  }, exitDeadlineMs(timing)).unref?.();

  steps.log("Shutting down: waiting for the running job to finish...");
  // A search run in flight ends before the pipeline drains; if it is slow, the pipeline refuses its next admission.
  const searchSeconds = Math.round(timing.searchGraceMs / 1000);
  if ((await Promise.race([steps.searchStopped.then(() => "done" as const), delay(timing.searchGraceMs, "slow" as const)])) === "slow") {
    steps.logError(`A search run was still going after ${searchSeconds} seconds. Moving on; the pipeline will refuse any job it still finds.`);
  }
  if (!(await steps.drain(timing.drainMs))) {
    steps.logError(`A job was still running after ${Math.round(timing.drainMs / 1000)} seconds. Stopping anyway; the next start checks it.`);
  }
  // Right after the drain, so a Claude call of the running job could finish, but a search call left
  // running (it may take minutes) does not outlive the app.
  try {
    await steps.closeClaude();
  } catch (err) {
    steps.logError(`Claude Code did not stop cleanly (${errorName(err)}).`);
  }
  // The bot loop and any message in flight must be done before the database closes.
  await Promise.race([steps.telegramStopped, delay(timing.telegramGraceMs, undefined)]);
  try {
    await steps.closeBrowser();
  } catch (err) {
    steps.logError(`The browser did not close cleanly (${errorName(err)}).`);
  }
  try {
    steps.closeDb();
  } catch (err) {
    steps.logError(`The database did not close cleanly (${errorName(err)}).`);
  }
  steps.exit(0);
}
