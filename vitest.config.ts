import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    // node:sqlite prints an ExperimentalWarning; keep test output clean.
    pool: "forks",
    execArgv: ["--disable-warning=ExperimentalWarning"],
    // Browser tests launch Chromium in hooks; the 10 s default is tight when files run in parallel.
    hookTimeout: 60_000,
    testTimeout: 30_000,
  },
});
