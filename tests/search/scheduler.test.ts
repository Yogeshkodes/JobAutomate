import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createSearchScheduler } from "../../src/search/scheduler.js";
import type { SearchRunSummary } from "../../src/search/runner.js";

const MIN = 60_000;
const EMPTY: SearchRunSummary = { sources: [], admittedJobIds: [] };

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(err: unknown): void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function make(run: (opts: { manual: boolean }) => Promise<SearchRunSummary>, extra: { afterTick?: (now: Date) => Promise<void> } = {}) {
  const runFn = vi.fn(run);
  const scheduler = createSearchScheduler({ run: runFn, now: () => new Date(), ...extra });
  return { runFn, scheduler };
}

describe("timer", () => {
  test("first run after the startup delay, then every tick", async () => {
    const { runFn, scheduler } = make(async () => EMPTY);
    scheduler.start();

    await vi.advanceTimersByTimeAsync(2 * MIN - 1);
    expect(runFn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(runFn).toHaveBeenCalledTimes(1);
    expect(runFn).toHaveBeenLastCalledWith({ manual: false });

    await vi.advanceTimersByTimeAsync(5 * MIN - 1);
    expect(runFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runFn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(runFn).toHaveBeenCalledTimes(3);
    await scheduler.stop();
  });

  test("the delays can be set", async () => {
    const runFn = vi.fn(async () => EMPTY);
    const scheduler = createSearchScheduler({ run: runFn, now: () => new Date(), startupDelayMs: 1000, tickMs: 3000 });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(runFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(runFn).toHaveBeenCalledTimes(2);
    await scheduler.stop();
  });

  test("start twice does not arm a second timer", async () => {
    const { runFn, scheduler } = make(async () => EMPTY);
    scheduler.start();
    scheduler.start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(runFn).toHaveBeenCalledTimes(1);
    await scheduler.stop();
  });

  test("nothing runs before start", async () => {
    const { runFn } = make(async () => EMPTY);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(runFn).not.toHaveBeenCalled();
  });
});

describe("one run at a time", () => {
  test("overlapping tick returns null and starts nothing", async () => {
    const gate = deferred<SearchRunSummary>();
    const { runFn, scheduler } = make(() => gate.promise);
    scheduler.start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(runFn).toHaveBeenCalledTimes(1);
    expect(scheduler.isRunning()).toBe(true);

    // Two more ticks fire while the first run is still going.
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(runFn).toHaveBeenCalledTimes(1);

    gate.resolve(EMPTY);
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.isRunning()).toBe(false);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(runFn).toHaveBeenCalledTimes(2);
    await scheduler.stop();
  });

  test("runNow while running returns null", async () => {
    const gate = deferred<SearchRunSummary>();
    const { runFn, scheduler } = make(() => gate.promise);
    const first = scheduler.runNow();
    expect(scheduler.isRunning()).toBe(true);
    await expect(scheduler.runNow()).resolves.toBeNull();
    expect(runFn).toHaveBeenCalledTimes(1);
    expect(runFn).toHaveBeenCalledWith({ manual: true });

    gate.resolve({ sources: [], admittedJobIds: [7] });
    await expect(first).resolves.toEqual({ sources: [], admittedJobIds: [7] });
    expect(scheduler.isRunning()).toBe(false);
    await scheduler.stop();
  });

  test("a tick while runNow is running starts nothing", async () => {
    const gate = deferred<SearchRunSummary>();
    const { runFn, scheduler } = make(() => gate.promise);
    scheduler.start();
    const manual = scheduler.runNow();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(runFn).toHaveBeenCalledTimes(1);
    gate.resolve(EMPTY);
    await manual;
    await scheduler.stop();
  });

  test("runNow works when idle and a second call after it finished starts a new run", async () => {
    const { runFn, scheduler } = make(async () => EMPTY);
    await expect(scheduler.runNow()).resolves.toEqual(EMPTY);
    await expect(scheduler.runNow()).resolves.toEqual(EMPTY);
    expect(runFn).toHaveBeenCalledTimes(2);
    await scheduler.stop();
  });
});

describe("stop", () => {
  test("stop cancels the timer and waits for the current run", async () => {
    const gate = deferred<SearchRunSummary>();
    const { runFn, scheduler } = make(() => gate.promise);
    scheduler.start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(runFn).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopping = scheduler.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);

    // No later tick starts a run, and runNow refuses once stopping began.
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(runFn).toHaveBeenCalledTimes(1);
    await expect(scheduler.runNow()).resolves.toBeNull();
    expect(runFn).toHaveBeenCalledTimes(1);

    gate.resolve(EMPTY);
    await stopping;
    expect(stopped).toBe(true);
  });

  test("stop before the first tick means no run ever happens", async () => {
    const { runFn, scheduler } = make(async () => EMPTY);
    scheduler.start();
    await scheduler.stop();
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(runFn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("stop with nothing running resolves at once, and twice is fine", async () => {
    const { scheduler } = make(async () => EMPTY);
    scheduler.start();
    await scheduler.stop();
    await scheduler.stop();
  });

  test("start after stop does nothing", async () => {
    const { runFn, scheduler } = make(async () => EMPTY);
    await scheduler.stop();
    scheduler.start();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(runFn).not.toHaveBeenCalled();
  });
});

describe("errors", () => {
  test("a throwing run is logged by class and the next tick still runs", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let calls = 0;
    const { runFn, scheduler } = make(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("secret https://x.example/?token=abc123 leaked");
      return EMPTY;
    });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(runFn).toHaveBeenCalledTimes(1);
    expect(scheduler.isRunning()).toBe(false);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(runFn).toHaveBeenCalledTimes(2);

    const logged = error.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toContain("TypeError");
    expect(logged).not.toContain("abc123");
    expect(logged).not.toContain("secret");
    await scheduler.stop();
  });

  test("runNow passes a failure to its caller, logged by class, and the scheduler is free again", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let calls = 0;
    const { scheduler } = make(async () => {
      calls += 1;
      if (calls === 1) throw new RangeError("token=zzz");
      return EMPTY;
    });
    await expect(scheduler.runNow()).rejects.toBeInstanceOf(RangeError);
    expect(scheduler.isRunning()).toBe(false);
    expect(error.mock.calls.map((call) => call.join(" ")).join("\n")).not.toContain("zzz");
    await expect(scheduler.runNow()).resolves.toEqual(EMPTY);
    await scheduler.stop();
  });
});

describe("afterTick", () => {
  test("runs after each tick's run, with the clock's now", async () => {
    const order: string[] = [];
    const at = new Date("2026-12-04T10:00:00Z");
    const afterTick = vi.fn(async (_now: Date) => {
      order.push("after");
    });
    const runFn = vi.fn(async () => {
      order.push("run");
      return EMPTY;
    });
    const scheduler = createSearchScheduler({ run: runFn, afterTick, now: () => at });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(order).toEqual(["run", "after"]);
    expect(afterTick).toHaveBeenCalledWith(at);
    await scheduler.stop();
  });

  test("still runs when the search run failed, and its own failure is logged by class", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const afterTick = vi.fn(async () => {
      throw new SyntaxError("digest body with private text");
    });
    const runFn = vi.fn(async (): Promise<SearchRunSummary> => {
      throw new Error("boom");
    });
    const scheduler = createSearchScheduler({ run: runFn, afterTick, now: () => new Date() });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(afterTick).toHaveBeenCalledTimes(1);
    const logged = error.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).toContain("SyntaxError");
    expect(logged).not.toContain("private text");
    await scheduler.stop();
  });

  test("a tick is not started while the previous afterTick is still going", async () => {
    const gate = deferred<void>();
    const afterTick = vi.fn(() => gate.promise);
    const { runFn, scheduler } = make(async () => EMPTY, { afterTick });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(runFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(runFn).toHaveBeenCalledTimes(1);
    expect(afterTick).toHaveBeenCalledTimes(1);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(runFn).toHaveBeenCalledTimes(2);
    await scheduler.stop();
  });

  test("runNow does not call afterTick", async () => {
    const afterTick = vi.fn(async () => undefined);
    const { scheduler } = make(async () => EMPTY, { afterTick });
    await scheduler.runNow();
    expect(afterTick).not.toHaveBeenCalled();
    await scheduler.stop();
  });
});
