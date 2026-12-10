import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { checkClaudeCode, createClaudeCodeChecker } from "../../../src/ai/claudeCode/check.js";
import { DEFAULT_SETTINGS } from "../../../src/config/settings.js";
import {
  ClaudeCodeError,
  ClaudeCodeLoginTypeError,
  ClaudeCodeNotLoggedInError,
} from "../../../src/ai/claudeCode/errors.js";
import { createClaudeCodeRunner, type ClaudeCodeCall, type ClaudeCodeResult, type ClaudeCodeRunner } from "../../../src/ai/claudeCode/run.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "fixtures");
const FAKE = join(FIXTURES, "fake-claude.mjs");

const NOT_FOUND_COPY = "Claude Code was not found. Install it, or set its path on the setup page.";
const NOT_LOGGED_IN_COPY = "Claude Code is not logged in on this computer. Run `claude` once and log in.";
const LOGIN_TYPE_COPY =
  "Claude Code on this computer is logged in with an API key, not a subscription. Log in with your Claude account, or choose API keys on the setup page.";
const PING_SCHEMA = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };

// Runs the fake through this Node binary, whatever command was resolved.
const viaNode = ((_file: string, args: readonly string[], options: object) =>
  spawn(process.execPath, [FAKE, ...args], options)) as unknown as typeof spawn;

let tempRoot: string;
let workDir: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "claude-check-"));
  workDir = join(tempRoot, "work");
  mkdirSync(workDir);
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

const okPing: ClaudeCodeResult = {
  structuredOutput: { ok: true },
  text: "",
  toolResultUrls: [],
  webSearchCalls: 0,
  refused: false,
};

function fakeRunner(answer: ClaudeCodeResult | Error = okPing) {
  const run = vi.fn<ClaudeCodeRunner["run"]>(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const setLoginBlock = vi.fn<ClaudeCodeRunner["setLoginBlock"]>();
  const runner: ClaudeCodeRunner = { run, close: async () => {}, limitedUntil: () => null, setLoginBlock };
  return { runner, run, setLoginBlock };
}

function authStatus(value: string): void {
  writeFileSync(join(workDir, "auth.txt"), value);
}

function commandsRun(): string[] {
  const file = join(workDir, "commands.log");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
}

const check = (runner: ClaudeCodeRunner, over: Partial<Parameters<typeof checkClaudeCode>[0]> = {}) =>
  checkClaudeCode({
    command: FAKE,
    runner,
    triageModel: "claude-triage-test",
    ping: true,
    workDir,
    spawnImpl: viaNode,
    ...over,
  });

describe("checkClaudeCode", () => {
  test("reports the version", async () => {
    const { runner, run } = fakeRunner();
    const result = await check(runner);
    expect(result).toMatchObject({ ok: true, version: "2.1.300", login: "subscription" });
    expect(result.message).toContain("2.1.300");
    expect(commandsRun()).toEqual(["--version", "auth status"]);
    // One tiny call proves the login works.
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toMatchObject({
      model: "claude-triage-test",
      content: [{ type: "text", text: "Reply with ok true." }],
      jsonSchema: PING_SCHEMA,
      tools: "none",
    });
  });

  test("reports not found", async () => {
    const { runner, run } = fakeRunner();
    const result = await checkClaudeCode({
      command: join(tempRoot, "no-such-claude"),
      runner,
      triageModel: "claude-triage-test",
      ping: true,
      workDir,
    });
    expect(result).toEqual({ ok: false, message: NOT_FOUND_COPY });
    expect(run).not.toHaveBeenCalled();
  });

  test("reports not logged in from the ping", async () => {
    // The CLI cannot tell how it is logged in, so only the tiny call shows the missing login.
    authStatus("unsupported");
    const { runner } = fakeRunner(new ClaudeCodeNotLoggedInError());
    const result = await check(runner);
    expect(result).toMatchObject({ ok: false, version: "2.1.300", login: "unknown", message: NOT_LOGGED_IN_COPY });
  });

  test("reports not logged in from the auth status without a call", async () => {
    authStatus("none");
    const { runner, run } = fakeRunner();
    const result = await check(runner);
    expect(result).toMatchObject({ ok: false, version: "2.1.300", message: NOT_LOGGED_IN_COPY });
    expect(run).not.toHaveBeenCalled();
  });

  test("an auth status the app cannot read reports an unknown login and says so", async () => {
    authStatus("garbage");
    const { runner, setLoginBlock } = fakeRunner();
    const result = await check(runner);
    expect(result).toMatchObject({ ok: true, login: "unknown" });
    expect(result.message).toContain("could not tell");
    expect(setLoginBlock).toHaveBeenLastCalledWith(null);
  });

  test("reports an api-key login and refuses subscription calls", async () => {
    authStatus("api_key");
    const { runner, run, setLoginBlock } = fakeRunner();
    const result = await check(runner);
    expect(result).toMatchObject({ ok: false, version: "2.1.300", login: "api_key", message: LOGIN_TYPE_COPY });
    // The tiny call would be paid for with that key, so it is not made.
    expect(run).not.toHaveBeenCalled();
    expect(setLoginBlock).toHaveBeenLastCalledWith(LOGIN_TYPE_COPY);
  });

  test("an api-key login blocks the real runner until a later check finds a subscription", async () => {
    const runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });
    try {
      authStatus("api_key");
      await check(runner, { ping: false });
      const call: ClaudeCodeCall = { model: "m", systemPrompt: "s", content: [], tools: "none", priority: "ai", timeoutMs: 15_000 };
      const refused = await runner.run(call).catch((err: unknown) => err);
      expect(refused).toBeInstanceOf(ClaudeCodeLoginTypeError);
      expect((refused as Error).message).toBe(LOGIN_TYPE_COPY);
      // Refused without starting `claude -p`.
      expect(existsSync(join(workDir, "last-call.json"))).toBe(false);

      authStatus("claude.ai");
      await check(runner, { ping: false });
      writeFileSync(join(workDir, "scenario.txt"), "ok-json");
      await expect(runner.run(call)).resolves.toMatchObject({ structuredOutput: { company: "Acme" } });
    } finally {
      await runner.close();
    }
  });

  test("an api_key_helper login counts as an api-key login", async () => {
    authStatus("api_key_helper");
    const { runner } = fakeRunner();
    expect(await check(runner, { ping: false })).toMatchObject({ ok: false, login: "api_key", message: LOGIN_TYPE_COPY });
  });

  test("names the model when the CLI rejects it", async () => {
    const { runner } = fakeRunner(new ClaudeCodeError("model"));
    const result = await check(runner);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("claude-triage-test");
    expect(result.message).toContain("settings");
  });

  test("a version older than the flags the app needs is reported, and nothing else runs", async () => {
    writeFileSync(join(workDir, "version.txt"), "2.1.100 (Claude Code)");
    const { runner, run } = fakeRunner();
    const result = await check(runner);
    expect(result).toMatchObject({ ok: false, version: "2.1.100" });
    expect(result.message).toContain("claude update");
    expect(commandsRun()).toEqual(["--version"]);
    expect(run).not.toHaveBeenCalled();
  });

  test("output that is not a version is reported, and nothing else runs", async () => {
    writeFileSync(join(workDir, "version.txt"), "hello");
    const { runner, run } = fakeRunner();
    const result = await check(runner);
    expect(result.ok).toBe(false);
    expect(result.version).toBeUndefined();
    expect(commandsRun()).toEqual(["--version"]);
    expect(run).not.toHaveBeenCalled();
  });

  test("a ping without the expected answer is a failed check", async () => {
    const { runner } = fakeRunner({ ...okPing, structuredOutput: undefined });
    expect(await check(runner)).toMatchObject({ ok: false, version: "2.1.300", login: "subscription" });
  });

  test("startup check does not ping", async () => {
    const { runner, run } = fakeRunner();
    const result = await check(runner, { ping: false });
    expect(result).toMatchObject({ ok: true, version: "2.1.300", login: "subscription" });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("createClaudeCodeChecker", () => {
  const settings = { ...DEFAULT_SETTINGS, ai: { ...DEFAULT_SETTINGS.ai, claudeCommand: FAKE } };

  test("keeps the latest result, joins a running check, and never lets a startup check swallow the tiny call", async () => {
    const { runner, run } = fakeRunner();
    const checker = createClaudeCodeChecker({ runner, getSettings: () => settings, workDir, spawnImpl: viaNode });
    expect(checker.last()).toBeNull();

    const startup = checker.run(false);
    const setupSave = checker.run(true);
    const checkButton = checker.run(true);
    await Promise.all([startup, setupSave, checkButton]);

    // One tiny call for the two checks that asked for it; the startup check made none.
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0].model).toBe(DEFAULT_SETTINGS.models.triage);
    expect(commandsRun()).toEqual(["--version", "auth status", "--version", "auth status"]);
    expect(checker.last()).toMatchObject({ ok: true, login: "subscription" });
  });
});
