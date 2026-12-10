import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { exitDeadlineMs, runShutdown, SHUTDOWN_TIMING, type ShutdownSteps } from "../src/shutdown.js";

const never = <T>() => new Promise<T>(() => {});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function steps(over: Partial<ShutdownSteps> = {}) {
  const events: string[] = [];
  const at = (name: string) => events.push(`${name}@${Date.now()}`);
  const all: ShutdownSteps = {
    searchStopped: never(),
    telegramStopped: never(),
    drain: (ms) => {
      at("drain");
      return new Promise((resolve) => setTimeout(() => resolve(false), ms));
    },
    closeClaude: async () => void at("closeClaude"),
    killClaudeNow: () => void at("killClaudeNow"),
    closeBrowser: async () => void at("closeBrowser"),
    closeDb: () => void at("closeDb"),
    exit: (code) => void at(`exit(${code})`),
    log: () => {},
    logError: () => {},
    ...over,
  };
  return { all, events };
}

describe("runShutdown", () => {
  test("ends the claude call right after the drain, before the Telegram grace and well before the deadline", async () => {
    vi.setSystemTime(0);
    const { all, events } = steps();

    const done = runShutdown(all);
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMING.searchGraceMs + SHUTDOWN_TIMING.drainMs + SHUTDOWN_TIMING.telegramGraceMs);
    await done;

    const drained = SHUTDOWN_TIMING.searchGraceMs + SHUTDOWN_TIMING.drainMs;
    // The search gets its grace first, then the pipeline drains.
    expect(events).toEqual([
      `drain@${SHUTDOWN_TIMING.searchGraceMs}`,
      `closeClaude@${drained}`,
      `closeBrowser@${drained + SHUTDOWN_TIMING.telegramGraceMs}`,
      `closeDb@${drained + SHUTDOWN_TIMING.telegramGraceMs}`,
      `exit(0)@${drained + SHUTDOWN_TIMING.telegramGraceMs}`,
    ]);
  });

  test("the deadline covers every wait plus the time to end a claude call", () => {
    const { searchGraceMs, drainMs, claudeCloseMs, telegramGraceMs } = SHUTDOWN_TIMING;
    expect(claudeCloseMs).toBeGreaterThanOrEqual(10_000);
    expect(exitDeadlineMs()).toBeGreaterThan(searchGraceMs + drainMs + claudeCloseMs + telegramGraceMs);
  });

  test("when closing hangs, the deadline kills the claude child before the process exits", async () => {
    vi.setSystemTime(0);
    const { all, events } = steps({ closeClaude: () => never() });

    void runShutdown(all);
    await vi.advanceTimersByTimeAsync(exitDeadlineMs());

    expect(events).toEqual([`drain@${SHUTDOWN_TIMING.searchGraceMs}`, `killClaudeNow@${exitDeadlineMs()}`, `exit(1)@${exitDeadlineMs()}`]);
  });
});
