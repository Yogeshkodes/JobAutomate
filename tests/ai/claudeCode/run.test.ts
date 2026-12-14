import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeCodeError,
  ClaudeCodeLoginTypeError,
  ClaudeCodeNotFoundError,
  ClaudeCodeNotLoggedInError,
  SubscriptionLimitError,
} from "../../../src/ai/claudeCode/errors.js";
import { createClaudeCodeRunner, type ClaudeCodeCall, type ClaudeCodeRunner } from "../../../src/ai/claudeCode/run.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "fixtures");
const FAKE = join(FIXTURES, "fake-claude.mjs");
const IS_WINDOWS = process.platform === "win32";

const LIMIT_COPY = (hhmm: string) => `Claude subscription limit reached. Retry after about ${hhmm}.`;
const NOT_LOGGED_IN_COPY = "Claude Code is not logged in on this computer. Run `claude` once and log in.";
const NOT_FOUND_COPY = "Claude Code was not found. Install it, or set its path on the setup page.";
const LOGIN_TYPE_COPY =
  "Claude Code on this computer is logged in with an API key, not a subscription. Log in with your Claude account, or choose API keys on the setup page.";
// What the child must not load: the user's hooks, claude.ai connectors, auto memory, output style and
// claude.ai skills/plugins, and file reads outside its working folder.
const LOCKED_SETTINGS = JSON.stringify({
  disableAllHooks: true,
  disableClaudeAiConnectors: true,
  autoMemoryEnabled: false,
  outputStyle: "default",
  syncClaudeAiSkills: false,
  syncClaudeAiPlugins: false,
  permissions: { blockReadsOutsideWorkingDirectories: true },
});
const LOCKED_ENV = {
  CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
  CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  CLAUDE_CODE_SAFE_MODE: "1",
};
const WJ = "\u2060";

// Runs the fake through this Node binary, whatever command the runner resolved.
const viaNode = ((_file: string, args: readonly string[], options: object) =>
  spawn(process.execPath, [FAKE, ...args], options)) as unknown as typeof spawn;

type LastCall = {
  argv: string[];
  envKeys: string[];
  claudeEnv: Record<string, string>;
  stdin: string;
  systemPrompt: string | null;
  pid: number;
};

let tempRoot: string;
let workDir: string;
let runner: ClaudeCodeRunner | undefined;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "claude-run-"));
  workDir = join(tempRoot, "work");
  mkdirSync(workDir);
});

afterEach(async () => {
  vi.useRealTimers();
  await runner?.close();
  runner = undefined;
  vi.unstubAllEnvs();
  rmSync(tempRoot, { recursive: true, force: true });
});

function scenario(name: string): void {
  writeFileSync(join(workDir, "scenario.txt"), name);
}

function lastCall(): LastCall {
  return JSON.parse(readFileSync(join(workDir, "last-call.json"), "utf8")) as LastCall;
}

function callsLog(): string[] {
  return readFileSync(join(workDir, "calls.log"), "utf8").trim().split("\n");
}

function makeCall(over: Partial<ClaudeCodeCall> = {}): ClaudeCodeCall {
  return {
    model: "claude-test",
    systemPrompt: "Follow the rules.",
    content: [{ type: "text", text: "hello" }],
    tools: "none",
    priority: "ai",
    timeoutMs: 15_000,
    ...over,
  };
}

function argValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

function localTime(h: number, m: number): number {
  return new Date(2026, 11, 10, h, m, 0, 0).getTime();
}

describe("createClaudeCodeRunner", () => {
  it("returns structured output from the result message", async () => {
    scenario("ok-json");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });
    const schema = { type: "object", properties: { fitScore: { type: "number" } } };

    const result = await runner.run(makeCall({ jsonSchema: schema }));

    expect(result).toEqual({
      structuredOutput: { fitScore: 80, company: "Acme" },
      text: "Done.",
      toolResultUrls: [],
      webSearchCalls: 0,
      refused: false,
    });
    const { argv, stdin, systemPrompt } = lastCall();
    expect(argv[0]).toBe("-p");
    expect(argValue(argv, "--input-format")).toBe("stream-json");
    expect(argValue(argv, "--output-format")).toBe("stream-json");
    expect(argv).toContain("--verbose");
    expect(argValue(argv, "--model")).toBe("claude-test");
    expect(argValue(argv, "--json-schema")).toBe(JSON.stringify(schema));
    expect(argValue(argv, "--permission-mode")).toBe("dontAsk");
    expect(argValue(argv, "--permission-prompts")).toBe("none");
    expect(argv).toContain("--strict-mcp-config");
    expect(argValue(argv, "--mcp-config")).toBe('{"mcpServers":{}}');
    expect(argv).toContain("--no-session-persistence");
    expect(argValue(argv, "--settings")).toBe(LOCKED_SETTINGS);
    expect(argValue(argv, "--tools")).toBe("");
    expect(argv).not.toContain("--allowedTools");
    expect(argv).not.toContain("--system-prompt");
    expect(systemPrompt).toBe("Follow the rules.");
    const lines = stdin.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "hello" }] },
      parent_tool_use_id: null,
    });
    // The system prompt file is removed after the call.
    expect(readdirSync(workDir).sort()).toEqual(["calls.log", "last-call.json", "scenario.txt"]);
  });

  it("skips non-JSON lines in the stream", async () => {
    scenario("noise");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });

    const result = await runner.run(makeCall());

    expect(result.structuredOutput).toEqual({ ok: true });
    expect(result.text).toBe("Done.");
  });

  it("collects tool result URLs and counts WebSearch calls", async () => {
    scenario("web");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });

    const result = await runner.run(makeCall({ tools: "web", priority: "search" }));

    expect(result.webSearchCalls).toBe(2);
    expect([...result.toolResultUrls].sort()).toEqual([
      "http://beta.example/careers/3",
      "https://acme.example/jobs/1",
      "https://acme.example/jobs/2",
      "https://gamma.example/apply/4",
    ]);
    expect(result.text).toContain("JOB https://acme.example/jobs/1");
    expect(result.refused).toBe(false);
    const { argv } = lastCall();
    expect(argValue(argv, "--tools")).toBe("WebSearch,WebFetch");
    expect(argValue(argv, "--allowedTools")).toBe("WebSearch,WebFetch");
  });

  it("marks a declined request as refused", async () => {
    scenario("refusal");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });

    const result = await runner.run(makeCall({ jsonSchema: { type: "object" } }));

    expect(result.refused).toBe(true);
    expect(result.structuredOutput).toBeUndefined();
  });

  it("limit: throws SubscriptionLimitError with the reset time and then refuses without spawning", async () => {
    let now = localTime(10, 0);
    const onLimit = vi.fn();
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode, now: () => now, onLimit });

    scenario("limit");
    const first = await runner.run(makeCall()).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(SubscriptionLimitError);
    const resetAt = (first as SubscriptionLimitError).resetAt;
    expect(resetAt.getTime()).toBe(localTime(15, 30));
    expect((first as Error).message).toBe(LIMIT_COPY("15:30"));
    expect(runner.limitedUntil()?.getTime()).toBe(localTime(15, 30));
    expect(onLimit).toHaveBeenCalledTimes(1);
    expect(onLimit).toHaveBeenCalledWith(resetAt);

    const before = readFileSync(join(workDir, "last-call.json"), "utf8");
    const logBefore = callsLog();
    scenario("ok-json");
    const second = await runner.run(makeCall()).catch((e: unknown) => e);
    expect(second).toBeInstanceOf(SubscriptionLimitError);
    expect((second as Error).message).toBe(LIMIT_COPY("15:30"));
    expect(readFileSync(join(workDir, "last-call.json"), "utf8")).toBe(before);
    expect(callsLog()).toEqual(logBefore);
    expect(onLimit).toHaveBeenCalledTimes(1);

    // The period ends and the next call hits the limit again before any success: that is a new
    // period, so it notifies again (next 15:30 is tomorrow, capped at six hours).
    now = localTime(15, 31);
    expect(runner.limitedUntil()).toBeNull();
    scenario("limit");
    await expect(runner.run(makeCall())).rejects.toBeInstanceOf(SubscriptionLimitError);
    expect(onLimit).toHaveBeenCalledTimes(2);
    expect(onLimit).toHaveBeenLastCalledWith(new Date(localTime(21, 31)));

    // A success after the period clears it; the next limit is again a new period.
    now = localTime(15, 32) + 24 * 3_600_000;
    scenario("ok-text");
    await expect(runner.run(makeCall())).resolves.toMatchObject({ text: "plain answer" });
    expect(runner.limitedUntil()).toBeNull();
    scenario("limit");
    await expect(runner.run(makeCall())).rejects.toBeInstanceOf(SubscriptionLimitError);
    expect(onLimit).toHaveBeenCalledTimes(3);
  });

  it("limit without a reset time rests for one hour, never more than six", async () => {
    let now = localTime(10, 0);
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode, now: () => now });

    scenario("limit-no-reset");
    const noReset = (await runner.run(makeCall()).catch((e: unknown) => e)) as SubscriptionLimitError;
    expect(noReset).toBeInstanceOf(SubscriptionLimitError);
    expect(noReset.resetAt.getTime()).toBe(now + 3_600_000);
    expect(noReset.message).toBe(LIMIT_COPY("11:00"));

    now = localTime(12, 0);
    const threeDaysOn = Math.floor((now + 3 * 24 * 3_600_000) / 1000);
    scenario(`limit-at:${threeDaysOn}`);
    const far = (await runner.run(makeCall()).catch((e: unknown) => e)) as SubscriptionLimitError;
    expect(far).toBeInstanceOf(SubscriptionLimitError);
    expect(far.resetAt.getTime()).toBe(now + 6 * 3_600_000);
    expect(runner.limitedUntil()?.getTime()).toBe(now + 6 * 3_600_000);
  });

  it("fails fast with SubscriptionLimitError on a billing_error, a usage-limit retry, or the third rate_limit retry in a row", async () => {
    const now = localTime(10, 0);
    for (const name of ["retry-hang:billing_error", "retry-hang:rate_limit:3", "retry-limit-text"]) {
      const onLimit = vi.fn();
      runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode, now: () => now, onLimit });
      scenario(name);
      const started = Date.now();

      const result = await runner.run(makeCall({ timeoutMs: 20_000 })).catch((e: unknown) => e);

      expect(Date.now() - started).toBeLessThan(5_000);
      expect(result).toBeInstanceOf(SubscriptionLimitError);
      expect((result as SubscriptionLimitError).resetAt.getTime()).toBe(now + 3_600_000);
      expect(runner.limitedUntil()?.getTime()).toBe(now + 3_600_000);
      expect(onLimit).toHaveBeenCalledTimes(1);
      expect(isAlive(lastCall().pid)).toBe(false);
      await runner.close();
    }
  });

  it("one or two rate_limit retries are not a limit: a call that then succeeds is fine, one that keeps retrying times out", async () => {
    const onLimit = vi.fn();
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode, onLimit });

    scenario("retry-then-ok");
    await expect(runner.run(makeCall())).resolves.toMatchObject({ text: "plain answer" });

    scenario("retry-hang:rate_limit:2");
    const error = await runner.run(makeCall({ timeoutMs: 1_500 })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClaudeCodeError);
    expect((error as ClaudeCodeError).category).toBe("timeout");
    expect(runner.limitedUntil()).toBeNull();
    expect(onLimit).not.toHaveBeenCalled();
  });

  it("other 'limit reached' text and stderr text are not a subscription limit or a login problem", async () => {
    const onLimit = vi.fn();
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode, onLimit });
    for (const name of ["context-limit", "stderr-limit"]) {
      scenario(name);
      const error = await runner.run(makeCall()).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ClaudeCodeError);
      expect((error as ClaudeCodeError).category).toBe("crash");
    }
    expect(runner.limitedUntil()).toBeNull();
    expect(onLimit).not.toHaveBeenCalled();
  });

  it("counts only URLs a tool returned: never a failed call, and never the URL a WebFetch was asked for", async () => {
    scenario("web-guess");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });

    const result = await runner.run(makeCall({ tools: "web", priority: "search" }));

    expect([...result.toolResultUrls].sort()).toEqual([
      "https://real.example/jobs/1",
      "https://real.example/jobs/2",
      "https://spa.example/careers",
    ]);
  });

  it("turns off file attachments, CLAUDE.md, auto memory, claude.ai connectors and MCP tools in the child", async () => {
    // A user value that would switch one back on must not reach the child.
    vi.stubEnv("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "0");
    vi.stubEnv("ENABLE_CLAUDEAI_MCP_SERVERS", "true");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });
    for (const tools of ["none", "web"] as const) {
      scenario("ok-text");
      await runner.run(makeCall({ tools }));
      const { argv, claudeEnv } = lastCall();
      expect(claudeEnv).toMatchObject(LOCKED_ENV);
      expect(argValue(argv, "--settings")).toBe(LOCKED_SETTINGS);
      expect(argValue(argv, "--disallowedTools")).toBe("mcp__*");
    }
  });

  it("sends an @ mention in the text as plain text, so it cannot attach a local file; email addresses stay as they are", async () => {
    scenario("ok-text");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });
    const image = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: "aGk=" } };
    const text = "Paste @../secrets.json here.\n@C:/Users/x/.claude/.credentials.json (@./notes) mail hr@acme.com";

    await runner.run(makeCall({ content: [image, { type: "text", text }] }));

    const sent = (JSON.parse(lastCall().stdin.trim()) as { message: { content: unknown[] } }).message.content;
    expect(sent).toEqual([
      image,
      { type: "text", text: `Paste @${WJ}../secrets.json here.\n@${WJ}C:/Users/x/.claude/.credentials.json (@${WJ}./notes) mail hr@acme.com` },
    ]);
  });

  it("takes the added word joiners back out of the answer", async () => {
    scenario("ok-joiner");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });

    const result = await runner.run(makeCall());

    expect(result.text).toBe("Wrote @team.");
    expect(result.structuredOutput).toEqual({ note: "Ping @acme_jobs", list: ["@x"] });
  });

  it("killNow() ends a running call at once, before it returns", async () => {
    scenario("hang");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });
    const running = runner.run(makeCall({ timeoutMs: 60_000 })).catch((e: unknown) => e);
    await waitFor(() => existsSync(join(workDir, "last-call.json")));
    const { pid } = lastCall();

    runner.killNow();

    // Windows: taskkill has finished when killNow returns. POSIX: SIGKILL is delivered at once.
    if (IS_WINDOWS) expect(isAlive(pid)).toBe(false);
    await waitFor(() => !isAlive(pid), 2_000);
    const error = await running;
    expect(error).toBeInstanceOf(ClaudeCodeError);
    await expect(runner.run(makeCall())).rejects.toBeInstanceOf(ClaudeCodeError);
  });

  it("removes prompt files left by an app that stopped mid-call before the first call", async () => {
    const leftover = join(workDir, "system-prompt-0b8e.txt");
    writeFileSync(leftover, "old profile");
    writeFileSync(join(workDir, "keep-me.txt"), "x");
    scenario("ok-text");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });

    await runner.run(makeCall());

    expect(readdirSync(workDir).sort()).toEqual(["calls.log", "keep-me.txt", "last-call.json", "scenario.txt"]);
  });

  it("not logged in and not found map to their errors with the exact copy", async () => {
    scenario("not-logged-in");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });
    const notLoggedIn = await runner.run(makeCall()).catch((e: unknown) => e);
    expect(notLoggedIn).toBeInstanceOf(ClaudeCodeNotLoggedInError);
    expect((notLoggedIn as Error).message).toBe(NOT_LOGGED_IN_COPY);
    await runner.close();

    for (const command of [join(tempRoot, "missing", "claude"), "claude-missing-command-for-tests"]) {
      runner = createClaudeCodeRunner({ command: () => command, workDir });
      const notFound = await runner.run(makeCall()).catch((e: unknown) => e);
      expect(notFound).toBeInstanceOf(ClaudeCodeNotFoundError);
      expect((notFound as Error).message).toBe(NOT_FOUND_COPY);
      await runner.close();
    }
  });

  it("maps a crash to ClaudeCodeError carrying only a category", async () => {
    scenario("crash");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });

    const error = await runner.run(makeCall({ systemPrompt: "SECRET-RULES" })).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ClaudeCodeError);
    expect((error as ClaudeCodeError).category).toBe("crash");
    expect((error as Error).message).not.toMatch(/boom|SECRET-RULES|hello/);
  });

  it("maps a rejected model to the model category", async () => {
    scenario("bad-model");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });

    const error = await runner.run(makeCall({ model: "claude-nope" })).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ClaudeCodeError);
    expect((error as ClaudeCodeError).category).toBe("model");
  });

  it("a login block refuses calls without spawning, queued ones too, until it is cleared", async () => {
    scenario("ok-text:200");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });

    const first = runner.run(makeCall({ model: "first" }));
    const queued = runner.run(makeCall({ model: "queued" })).catch((e: unknown) => e);
    runner.setLoginBlock(LOGIN_TYPE_COPY);
    await first;
    const queuedError = await queued;
    const freshError = await runner.run(makeCall({ model: "fresh" })).catch((e: unknown) => e);

    for (const error of [queuedError, freshError]) {
      expect(error).toBeInstanceOf(ClaudeCodeLoginTypeError);
      expect((error as Error).message).toBe(LOGIN_TYPE_COPY);
    }
    expect(callsLog()).toEqual(["start first", "end first"]);

    runner.setLoginBlock(null);
    await runner.run(makeCall({ model: "after" }));
    expect(callsLog()).toEqual(["start first", "end first", "start after", "end after"]);
  });

  it("kills a hanging call at its time limit", async () => {
    scenario("hang");
    const logs: string[] = [];
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode, log: (l) => logs.push(l) });

    const error = await runner.run(makeCall({ timeoutMs: 500 })).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ClaudeCodeError);
    expect((error as ClaudeCodeError).category).toBe("timeout");
    expect(isAlive(lastCall().pid)).toBe(false);
    expect(logs.join("\n")).toContain("Claude Code");
    expect(logs.join("\n")).not.toContain("hello");
  });

  it("runs one call at a time and runs ai before search", async () => {
    scenario("ok-text:150");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });

    await Promise.all([
      runner.run(makeCall({ model: "search-1", priority: "search" })),
      runner.run(makeCall({ model: "search-2", priority: "search" })),
      runner.run(makeCall({ model: "ai-1", priority: "ai" })),
    ]);

    expect(callsLog()).toEqual([
      "start search-1",
      "end search-1",
      "start ai-1",
      "end ai-1",
      "start search-2",
      "end search-2",
    ]);
  });

  it("strips API key variables from the child env", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-api03-test");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "token-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat01-test");
    vi.stubEnv("FAKE_KEEP_ME", "1");
    scenario("ok-text");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });

    await runner.run(makeCall());

    const keys = lastCall().envKeys.map((k) => k.toUpperCase());
    expect(keys).toContain("FAKE_KEEP_ME");
    expect(keys).not.toContain("ANTHROPIC_API_KEY");
    expect(keys).not.toContain("ANTHROPIC_AUTH_TOKEN");
    expect(keys).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("sends the prompt on stdin, never in argv", async () => {
    scenario("ok-text");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });
    const systemPrompt = `Candidate profile MARKER-PROFILE-7f3a ${"x".repeat(200_000)}`;
    const content = [{ type: "text" as const, text: `MARKER-CONTENT-91bc ${"y".repeat(200_000)}` }];

    await runner.run(makeCall({ systemPrompt, content }));

    const call = lastCall();
    for (const arg of call.argv) {
      expect(arg.length).toBeLessThanOrEqual(8 * 1024);
      expect(arg).not.toContain("MARKER-PROFILE-7f3a");
      expect(arg).not.toContain("MARKER-CONTENT-91bc");
    }
    expect(call.stdin).toContain("MARKER-CONTENT-91bc");
    expect(call.systemPrompt).toBe(systemPrompt);
    expect(readdirSync(workDir).sort()).toEqual(["calls.log", "last-call.json", "scenario.txt"]);
  });

  it("works when the command path contains spaces", async () => {
    const spaced = join(tempRoot, "has space");
    mkdirSync(spaced);
    copyFileSync(FAKE, join(spaced, "fake-claude.mjs"));
    copyFileSync(join(FIXTURES, "fake-claude.cmd"), join(spaced, "fake-claude.cmd"));
    chmodSync(join(spaced, "fake-claude.mjs"), 0o755);
    const command = join(spaced, IS_WINDOWS ? "fake-claude.cmd" : "fake-claude.mjs");
    scenario("ok-json");
    runner = createClaudeCodeRunner({ command: () => command, workDir });
    const schema = { type: "object", description: `a "quoted" & <b> | 50% ^ ! (x) %PATH% C:\\dir\\`, properties: {} };

    const result = await runner.run(makeCall({ jsonSchema: schema }));

    expect(result.structuredOutput).toEqual({ fitScore: 80, company: "Acme" });
    const { argv } = lastCall();
    expect(argValue(argv, "--json-schema")).toBe(JSON.stringify(schema));
    expect(argValue(argv, "--mcp-config")).toBe('{"mcpServers":{}}');
    expect(argValue(argv, "--settings")).toBe(LOCKED_SETTINGS);
    expect(argValue(argv, "--tools")).toBe("");
    expect(argValue(argv, "--disallowedTools")).toBe("mcp__*");
  });

  it.skipIf(!IS_WINDOWS)("finds a .cmd command on PATH by its bare name", async () => {
    const binDir = join(tempRoot, "bin dir");
    mkdirSync(binDir);
    copyFileSync(FAKE, join(binDir, "fake-claude.mjs"));
    copyFileSync(join(FIXTURES, "fake-claude.cmd"), join(binDir, "fake-claude.cmd"));
    vi.stubEnv("PATH", `${binDir};${process.env.PATH ?? ""}`);
    scenario("ok-text");
    runner = createClaudeCodeRunner({ command: () => "fake-claude", workDir });

    await expect(runner.run(makeCall())).resolves.toMatchObject({ text: "plain answer" });
  });

  it.skipIf(!IS_WINDOWS)("kills the whole process tree of a hanging .cmd shim call", async () => {
    const binDir = join(tempRoot, "shim");
    mkdirSync(binDir);
    copyFileSync(FAKE, join(binDir, "fake-claude.mjs"));
    copyFileSync(join(FIXTURES, "fake-claude.cmd"), join(binDir, "fake-claude.cmd"));
    scenario("hang");
    runner = createClaudeCodeRunner({ command: () => join(binDir, "fake-claude.cmd"), workDir });

    const error = await runner.run(makeCall({ timeoutMs: 1_000 })).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ClaudeCodeError);
    expect((error as ClaudeCodeError).category).toBe("timeout");
    expect(isAlive(lastCall().pid)).toBe(false);
  });

  it("close() kills a running call", async () => {
    scenario("hang");
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });

    const running = runner.run(makeCall({ timeoutMs: 60_000 })).catch((e: unknown) => e);
    await waitFor(() => existsSync(join(workDir, "last-call.json")));
    await runner.close();
    const error = await running;

    expect(error).toBeInstanceOf(ClaudeCodeError);
    expect((error as ClaudeCodeError).category).toBe("closed");
    expect(isAlive(lastCall().pid)).toBe(false);
    await expect(runner.run(makeCall())).rejects.toBeInstanceOf(ClaudeCodeError);
  });

  it("settles a killed call whose process never closes and frees the queue", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // A child that ignores kill() and never emits "close", like a grandchild holding the stdout pipe open.
    const stuck = Object.assign(new EventEmitter(), {
      pid: undefined,
      exitCode: null,
      signalCode: null,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    });
    let markSpawned!: () => void;
    const spawned = new Promise<void>((r) => (markSpawned = r));
    let spawns = 0;
    const spawnImpl = ((file: string, args: readonly string[], options: object) => {
      spawns += 1;
      if (spawns > 1) return viaNode(file, args, options);
      markSpawned();
      return stuck as unknown as ChildProcess;
    }) as unknown as typeof spawn;
    const logs: string[] = [];
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl, log: (l) => logs.push(l) });

    let settled = false;
    const first = runner.run(makeCall({ timeoutMs: 1_000 })).catch((e: unknown) => e).finally(() => (settled = true));
    scenario("ok-text");
    const second = runner.run(makeCall());
    await spawned;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stuck.kill).toHaveBeenCalled();
    expect(settled).toBe(false);

    // Kill grace (POSIX: SIGTERM, then SIGKILL after 5 s) plus the 5 s backstop.
    await vi.advanceTimersByTimeAsync(10_001);
    const error = await first;
    expect(error).toBeInstanceOf(ClaudeCodeError);
    expect((error as ClaudeCodeError).category).toBe("timeout");
    expect(stuck.stdout.destroyed).toBe(true);
    expect(logs).toContain("Claude Code: timeout");

    vi.useRealTimers();
    await expect(second).resolves.toMatchObject({ text: "plain answer" });
  });

  it("never passes --bare", async () => {
    runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode });
    for (const tools of ["none", "web"] as const) {
      scenario("ok-text");
      await runner.run(makeCall({ tools }));
      expect(lastCall().argv).not.toContain("--bare");
      expect(argValue(lastCall().argv, "--settings")).toBe(LOCKED_SETTINGS);
    }
  });

  describe("with saved subscription tokens", () => {
    const A = "sk-ant-oat01-AAAA";
    const B = "sk-ant-oat01-BBBB";

    function tokenCalls(): string[] {
      const file = join(workDir, "token-calls.log");
      return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
    }
    const limitTokens = (...tokens: string[]) => writeFileSync(join(workDir, "limited-tokens.txt"), tokens.join("\n"));

    it("passes the first token as CLAUDE_CODE_OAUTH_TOKEN in place of the user's own", async () => {
      vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat01-USER_OWN");
      scenario("ok-text");
      runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode, tokens: () => [A, B] });

      await runner.run(makeCall());

      expect(lastCall().claudeEnv["CLAUDE_CODE_OAUTH_TOKEN"]).toBe(A);
      expect(tokenCalls()).toEqual([A]);
      expect(lastCall().argv.join(" ")).not.toContain(A);
    });

    it("moves a call to the next token when one hits its limit, and keeps the limited one resting", async () => {
      scenario("ok-text");
      limitTokens(A);
      let now = localTime(12, 0);
      const onLimit = vi.fn();
      const logs: string[] = [];
      runner = createClaudeCodeRunner({
        command: () => FAKE,
        workDir,
        spawnImpl: viaNode,
        now: () => now,
        onLimit,
        log: (l) => logs.push(l),
        tokens: () => [A, B],
      });

      await expect(runner.run(makeCall())).resolves.toMatchObject({ text: "plain answer" });
      await expect(runner.run(makeCall())).resolves.toMatchObject({ text: "plain answer" });
      expect(tokenCalls()).toEqual([A, B, B]);
      expect(onLimit).not.toHaveBeenCalled();
      expect(runner.limitedUntil()).toBeNull();
      expect(logs).toContain("Claude Code: token 1 reached its limit; trying the next token");
      expect(logs.join("\n")).not.toContain(A);

      // The fake's limit resets at 15:30; after that token 1 is first again.
      limitTokens();
      now = localTime(15, 31);
      await runner.run(makeCall());
      expect(tokenCalls().at(-1)).toBe(A);
    });

    it("fails with the earliest reset when every token is limited, and tells the owner once", async () => {
      scenario("ok-text");
      limitTokens(A, B);
      const now = localTime(12, 0);
      const onLimit = vi.fn();
      runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode, now: () => now, onLimit, tokens: () => [A, B] });

      const error = await runner.run(makeCall()).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(SubscriptionLimitError);
      expect((error as Error).message).toBe(LIMIT_COPY("15:30"));
      expect(onLimit).toHaveBeenCalledTimes(1);
      expect(tokenCalls()).toEqual([A, B]);
      await expect(runner.run(makeCall())).rejects.toBeInstanceOf(SubscriptionLimitError);
      expect(tokenCalls()).toEqual([A, B]);
    });

    it("names the refused token by its position", async () => {
      scenario("ok-text");
      limitTokens(A);
      writeFileSync(join(workDir, "refused-tokens.txt"), B);
      runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode, tokens: () => [A, B] });

      const error = await runner.run(makeCall()).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ClaudeCodeNotLoggedInError);
      expect((error as Error).message).toBe(
        "Claude subscription token 2 was refused. Make a new one with `claude setup-token` and save it on the setup page.",
      );
    });

    it("with no tokens saved, uses Claude Code's own login and sets no token", async () => {
      scenario("ok-text");
      runner = createClaudeCodeRunner({ command: () => FAKE, workDir, spawnImpl: viaNode, tokens: () => [] });
      await runner.run(makeCall());
      expect(lastCall().claudeEnv["CLAUDE_CODE_OAUTH_TOKEN"]).toBeUndefined();
      expect(tokenCalls()).toEqual([]);
    });
  });

  describe("when the command setting cannot be read", () => {
    const badSettings = () => {
      throw new Error("settings.json is not valid JSON");
    };

    function expectSettingsError(error: unknown): void {
      expect(error).toBeInstanceOf(ClaudeCodeError);
      expect((error as ClaudeCodeError).category).toBe("settings");
    }

    it("fails the call, keeps nothing queued, and runs the next call once the setting reads again", async () => {
      scenario("ok-text");
      let broken = true;
      const logs: string[] = [];
      runner = createClaudeCodeRunner({
        command: () => (broken ? badSettings() : FAKE),
        workDir,
        spawnImpl: viaNode,
        log: (l) => logs.push(l),
      });

      expectSettingsError(await runner.run(makeCall()).catch((e: unknown) => e));
      expect(logs).toContain("Claude Code: could not read the command setting");
      expect(existsSync(join(workDir, "calls.log"))).toBe(false);

      broken = false;
      await expect(runner.run(makeCall())).resolves.toMatchObject({ text: "plain answer" });
      expect(callsLog().filter((l) => l.startsWith("start"))).toHaveLength(1);
    });

    it("fails the queued calls when the setting breaks while a call runs", async () => {
      scenario("ok-text");
      let reads = 0;
      runner = createClaudeCodeRunner({
        command: () => (++reads > 1 ? badSettings() : FAKE),
        workDir,
        spawnImpl: viaNode,
      });

      const first = runner.run(makeCall());
      const second = runner.run(makeCall({ priority: "search" })).catch((e: unknown) => e);

      await expect(first).resolves.toMatchObject({ text: "plain answer" });
      expectSettingsError(await second);
      expect(callsLog().filter((l) => l.startsWith("start"))).toHaveLength(1);
    });

    it("fails the queued calls when the setting breaks while the login check runs", async () => {
      let broken = false;
      runner = createClaudeCodeRunner({
        command: () => (broken ? badSettings() : FAKE),
        workDir,
        spawnImpl: viaNode,
        requireLoginCheck: true,
      });
      runner.setLoginCheck(async () => {
        broken = true;
      });

      expectSettingsError(await runner.run(makeCall()).catch((e: unknown) => e));
      expect(existsSync(join(workDir, "calls.log"))).toBe(false);
    });
  });
});
