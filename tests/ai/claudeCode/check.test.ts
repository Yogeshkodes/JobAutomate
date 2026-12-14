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
import { LOGIN_GATE_OFF } from "../../helpers/fakeClaudeCodeRunner.js";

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
  const setLoginChecked = vi.fn<ClaudeCodeRunner["setLoginChecked"]>();
  const runner: ClaudeCodeRunner = { run, close: async () => {}, limitedUntil: () => null, setLoginBlock: () => {}, ...LOGIN_GATE_OFF, setLoginChecked };
  return { runner, run, setLoginChecked };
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

  test("reads the login with the first saved token, and says the saved tokens work", async () => {
    authStatus("oauth_token");
    const { runner } = fakeRunner();
    const result = await check(runner, { oauthToken: "sk-ant-oat01-FIRST" });
    expect(result).toMatchObject({ ok: true, login: "subscription" });
    expect(result.message).toBe("Claude Code 2.1.300 works with your Claude subscription (saved tokens).");
    expect(readFileSync(join(workDir, "auth-token.log"), "utf8").trim()).toBe("sk-ant-oat01-FIRST");
  });

  test("the checker passes the first saved token", async () => {
    const { runner } = fakeRunner();
    const checker = createClaudeCodeChecker({
      runner,
      getSettings: () => ({ ...DEFAULT_SETTINGS, ai: { ...DEFAULT_SETTINGS.ai, claudeCommand: FAKE } }),
      workDir,
      spawnImpl: viaNode,
      getTokens: () => ["sk-ant-oat01-ONE", "sk-ant-oat01-TWO"],
    });
    await checker.run(false);
    expect(readFileSync(join(workDir, "auth-token.log"), "utf8").trim()).toBe("sk-ant-oat01-ONE");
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
    const { runner, setLoginChecked } = fakeRunner();
    const result = await check(runner);
    expect(result).toMatchObject({ ok: true, login: "unknown" });
    expect(result.message).toContain("could not tell");
    expect(setLoginChecked).toHaveBeenLastCalledWith(0, FAKE, null);
  });

  test("reports an api-key login and refuses subscription calls", async () => {
    authStatus("api_key");
    const { runner, run, setLoginChecked } = fakeRunner();
    const result = await check(runner);
    expect(result).toMatchObject({ ok: false, version: "2.1.300", login: "api_key", message: LOGIN_TYPE_COPY });
    // The tiny call would be paid for with that key, so it is not made.
    expect(run).not.toHaveBeenCalled();
    expect(setLoginChecked).toHaveBeenLastCalledWith(0, FAKE, LOGIN_TYPE_COPY);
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

describe("no subscription call before the login type is known", () => {
  const settingsFor = (command: string) => ({ ...DEFAULT_SETTINGS, ai: { ...DEFAULT_SETTINGS.ai, claudeCommand: command } });
  const call: ClaudeCodeCall = {
    model: "claude-test",
    systemPrompt: "Rules.",
    content: [{ type: "text", text: "hello" }],
    tools: "none",
    priority: "ai",
    timeoutMs: 15_000,
  };
  const callsStarted = (): string[] => {
    const file = join(workDir, "calls.log");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter((l) => l.startsWith("start")) : [];
  };
  let runner: ClaudeCodeRunner | undefined;

  beforeEach(() => {
    writeFileSync(join(workDir, "scenario.txt"), "ok-text");
    // A slow check, so a call made at startup would otherwise start before it ends.
    writeFileSync(join(workDir, "info-delay.txt"), "300");
  });
  afterEach(async () => {
    await runner?.close();
    runner = undefined;
  });

  function gated(getCommand: () => string = () => FAKE) {
    runner = createClaudeCodeRunner({ command: getCommand, workDir, spawnImpl: viaNode, requireLoginCheck: true });
    const checker = createClaudeCodeChecker({ runner, getSettings: () => settingsFor(getCommand()), workDir, spawnImpl: viaNode });
    return { runner, checker };
  }

  test("a call made while the startup check runs waits for it, and an API-key login refuses it without starting claude", async () => {
    authStatus("api_key");
    const { runner, checker } = gated();
    const startup = checker.run(false);

    const error = await runner.run(call).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ClaudeCodeLoginTypeError);
    expect(callsStarted()).toEqual([]);
    expect((await startup).login).toBe("api_key");
  });

  test("a call with no check running starts one, waits for it, then runs", async () => {
    const { runner } = gated();

    await expect(runner.run(call)).resolves.toMatchObject({ text: "plain answer" });

    expect(commandsRun()).toEqual(["--version", "auth status"]);
    expect(callsStarted()).toEqual(["start claude-test"]);
  });

  test("after a setup save the next call waits for a fresh check", async () => {
    const { runner, checker } = gated();
    await runner.run(call);

    authStatus("api_key");
    checker.invalidate();
    const error = await runner.run(call).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ClaudeCodeLoginTypeError);
    expect(callsStarted()).toEqual(["start claude-test"]);
  });

  test("a changed command is checked before it is used", async () => {
    let command = FAKE;
    const { runner } = gated(() => command);
    await runner.run(call);

    const other = join(tempRoot, "other-claude.mjs");
    writeFileSync(other, readFileSync(FAKE));
    command = other;
    authStatus("api_key");
    const error = await runner.run(call).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ClaudeCodeLoginTypeError);
    expect(callsStarted()).toEqual(["start claude-test"]);
  });

  test("a setup save during a check with the tiny call cannot deadlock the queue", async () => {
    const { runner, checker } = gated();
    const setupSave = checker.run(true);
    checker.invalidate();
    const later = runner.run(call);

    await expect(later).resolves.toMatchObject({ text: "plain answer" });
    // The fake answers without JSON, so the tiny call itself reports a bad answer; what matters is that it ended.
    await expect(setupSave).resolves.toMatchObject({ login: "subscription", message: "Claude Code ran, but did not give the expected answer. Check again later." });
  });

  test("when the check cannot finish, waiting calls fail with a clear error instead of starting", async () => {
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode, requireLoginCheck: true });
    const unregistered = await runner.run(call).catch((e: unknown) => e);
    runner.setLoginCheck(async () => {});
    const unanswered = await runner.run(call).catch((e: unknown) => e);

    for (const error of [unregistered, unanswered]) {
      expect(error).toBeInstanceOf(ClaudeCodeError);
      expect((error as ClaudeCodeError).category).toBe("login-unchecked");
    }
    expect(callsStarted()).toEqual([]);
  });
});
