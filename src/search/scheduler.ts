import type { SearchRunSummary } from "./runner.js";

/** D5: the timer wakes every 5 minutes; the first wake-up is 2 minutes after the app started. */
export const TICK_MS = 5 * 60_000;
export const STARTUP_DELAY_MS = 2 * 60_000;

export type SearchScheduler = {
  /** Arms the timer: first tick after the startup delay, then one every tick. Does nothing after `stop`. */
  start(): void;
  /**
   * "Search now". Returns null when a run is already going (or the scheduler stopped) and starts
   * nothing. A failing run is logged by class and passed on to the caller.
   */
  runNow(): Promise<SearchRunSummary | null>;
  /**
   * Cancels the timer at once, so no later run can start, and returns a promise that settles when
   * the run in flight (and its `afterTick`) has ended. Safe to call twice.
   */
  stop(): Promise<void>;
  isRunning(): boolean;
};

export type SearchSchedulerDeps = {
  run(opts: { manual: boolean }): Promise<SearchRunSummary>;
  /** Called after every timer tick's run, even when that run failed (the daily digest hangs here). Not called for `runNow`. */
  afterTick?(now: Date): Promise<void>;
  now(): Date;
  tickMs?: number;
  startupDelayMs?: number;
};

function errorClass(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/**
 * The in-process timer for auto search (D5). It only decides when `run` is called; which sources are
 * due, and everything the run does, belongs to the runner. Only one run exists at a time: a tick or
 * "Search now" that finds one going returns null and starts nothing. With search switched off a tick
 * costs nothing: the runner returns at once, before any request.
 *
 * Timer callbacks come from the event loop, never from inside the pipeline queue, so a run is never
 * started under `exclusive` (its own admissions would then wait for themselves).
 */
export function createSearchScheduler(deps: SearchSchedulerDeps): SearchScheduler {
  const tickMs = deps.tickMs ?? TICK_MS;
  const startupDelayMs = deps.startupDelayMs ?? STARTUP_DELAY_MS;

  let startupTimer: NodeJS.Timeout | null = null;
  let tickTimer: NodeJS.Timeout | null = null;
  let stopped = false;
  // Never rejects, so `stop` can always wait on it.
  let current: Promise<void> | null = null;

  /** Starts `work` unless a run is going or the scheduler stopped. */
  function guarded<T>(work: () => Promise<T>): Promise<T | null> {
    if (stopped || current !== null) return Promise.resolve(null);
    // `current` is cleared inside the run's own promise, so a caller that awaits the result and then
    // asks again already finds the scheduler idle.
    const started = (async () => {
      try {
        return await work();
      } finally {
        current = null;
      }
    })();
    current = started.then(
      () => undefined,
      () => undefined,
    );
    return started;
  }

  async function attempt(manual: boolean): Promise<SearchRunSummary> {
    try {
      return await deps.run({ manual });
    } catch (err) {
      console.error(`A search run failed (${errorClass(err)}).`);
      throw err;
    }
  }

  async function tickWork(): Promise<SearchRunSummary | null> {
    let summary: SearchRunSummary | null = null;
    try {
      summary = await attempt(false);
    } catch {
      // Already logged by class; the next tick tries again.
    }
    if (deps.afterTick && !stopped) {
      try {
        await deps.afterTick(deps.now());
      } catch (err) {
        console.error(`The search follow-up after a tick failed (${errorClass(err)}).`);
      }
    }
    return summary;
  }

  const tick = (): void => {
    void guarded(tickWork);
  };

  return {
    start() {
      if (stopped || startupTimer !== null || tickTimer !== null) return;
      startupTimer = setTimeout(() => {
        startupTimer = null;
        if (stopped) return;
        tick();
        tickTimer = setInterval(tick, tickMs);
      }, startupDelayMs);
    },
    runNow: () => guarded(() => attempt(true)),
    async stop() {
      stopped = true;
      if (startupTimer !== null) clearTimeout(startupTimer);
      if (tickTimer !== null) clearInterval(tickTimer);
      startupTimer = null;
      tickTimer = null;
      if (current !== null) await current;
    },
    isRunning: () => current !== null,
  };
}
