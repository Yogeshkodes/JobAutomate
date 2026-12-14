import type Anthropic from "@anthropic-ai/sdk";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import {
  ClaudeCodeError,
  ClaudeCodeLoginTypeError,
  ClaudeCodeNotFoundError,
  ClaudeCodeNotLoggedInError,
  SubscriptionLimitError,
  tokenRefusedMessage,
} from "./errors.js";
import { StreamReader, type KillReason, type Outcome } from "./stream.js";

export type ClaudeCodeCall = {
  model: string;
  systemPrompt: string;
  /** One stream-json user message: content blocks exactly like the Messages API. */
  content: Anthropic.ContentBlockParam[];
  jsonSchema?: object;
  tools: "none" | "web";
  priority: "ai" | "search";
  timeoutMs: number;
};

export type ClaudeCodeResult = {
  structuredOutput: unknown | undefined;
  text: string;
  toolResultUrls: string[];
  webSearchCalls: number;
  refused: boolean;
};

export type ClaudeCodeRunner = {
  run(call: ClaudeCodeCall): Promise<ClaudeCodeResult>;
  close(): Promise<void>;
  /** End of the current subscription-limit rest, or null when calls may run. */
  limitedUntil(): Date | null;
  /**
   * Set by the Claude Code check when the CLI is logged in with an API key: while set, every call (queued
   * ones too) fails with ClaudeCodeLoginTypeError carrying this message, without starting `claude`.
   */
  setLoginBlock(message: string | null): void;
  /** Ends a running call at once (synchronously), for the shutdown deadline right before the app exits. */
  killNow(): void;
  /** Identifies the login state a check starts from; a check finished after `invalidateLogin()` is ignored. */
  loginCheckToken(): number;
  /**
   * The check read how `command` is logged in: sets the block (null = none) and lets queued calls for that
   * command start. Ignored when `token` is stale.
   */
  setLoginChecked(token: number, command: string, block: string | null): void;
  /** How the runner asks for a check when a call is waiting for one (registered by the checker). */
  setLoginCheck(check: () => Promise<unknown>): void;
  /** The saved settings changed: calls wait for a fresh check before they start. */
  invalidateLogin(): void;
};

type SpawnImpl = typeof import("node:child_process").spawn;

const HOUR_MS = 3_600_000;
const MAX_REST_MS = 6 * HOUR_MS;
const KILL_GRACE_MS = 5_000;
const STDERR_CAP = 64 * 1024;
const STRIPPED_ENV = new Set(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]);
const OAUTH_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";
/** The account key for Claude Code's own login (no saved token). Never a real token: tokens have no spaces. */
const OWN_LOGIN = "";
/**
 * Set in every child, over any value the user has. The job post and form labels are untrusted, so an
 * `@path` in them must stay text (not attach a file such as data/secrets.json), and the owner's CLAUDE.md,
 * auto memory, claude.ai connectors and other customisations must not reach app calls.
 */
const LOCKED_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
  CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  CLAUDE_CODE_SAFE_MODE: "1",
};
const WEB_TOOLS = "WebSearch,WebFetch";
const EMPTY_MCP_CONFIG = '{"mcpServers":{}}';
// Without --bare the CLI loads the user's settings; these keys switch off what must not run in (or
// inject into) app calls. `--settings` sits above every settings file except managed ones.
const LOCKED_SETTINGS = JSON.stringify({
  disableAllHooks: true,
  disableClaudeAiConnectors: true,
  autoMemoryEnabled: false,
  outputStyle: "default",
  syncClaudeAiSkills: false,
  syncClaudeAiPlugins: false,
  permissions: { blockReadsOutsideWorkingDirectories: true },
});
const NO_MCP_TOOLS = "mcp__*";
const PROMPT_FILE = /^system-prompt-.*\.txt$/;
// Claude Code reads a word-initial "@" as a file mention; a word joiner after it keeps the text as text.
// Email addresses ("hr@acme.com") have a word character before the "@" and are left alone.
const WORD_JOINER = "\u2060";
const MENTION = /(^|[^\w.+-])@/g;

type Job = { call: ClaudeCodeCall; resolve: (r: ClaudeCodeResult) => void; reject: (e: unknown) => void };
type Running = { stop: (reason: "closed") => void; done: Promise<unknown> };
type SpawnTarget = { file: string; args: string[]; viaCmd: boolean };

export function createClaudeCodeRunner(opts: {
  command: () => string;
  workDir: string;
  now?: () => number;
  spawnImpl?: SpawnImpl;
  log?: (line: string) => void;
  /** Called each time a limited period starts, including a new one right after the previous one expired. */
  onLimit?: (resetAt: Date) => void;
  /**
   * When true, no call starts until a check has read how the current command is logged in (an API-key
   * login would spend API money). Calls wait in the queue; the runner asks the registered check to run.
   */
  requireLoginCheck?: boolean;
  /**
   * Saved subscription tokens (`claude setup-token`), in the order they are tried. Each call uses the first
   * one not at its limit, passed as CLAUDE_CODE_OAUTH_TOKEN. Empty or absent: Claude Code's own login.
   */
  tokens?: () => readonly string[];
}): ClaudeCodeRunner {
  const now = opts.now ?? Date.now;
  const spawnImpl = opts.spawnImpl ?? spawn;
  const log = opts.log ?? (() => {});
  const queues: Record<ClaudeCodeCall["priority"], Job[]> = { ai: [], search: [] };
  let running: Running | undefined;
  let closed = false;
  // End of each account's limit rest, keyed by its token; OWN_LOGIN is Claude Code's own login.
  const limitedUntilMs = new Map<string, number>();
  let loginBlock: string | null = null;
  let loginToken = 0;
  let checkedCommand: string | null = null;
  let loginCheck: (() => Promise<unknown>) | undefined;
  let loginCheckRunning = false;
  let activeChild: ChildProcess | undefined;
  let leftoversSwept: Promise<void> | undefined;

  function accounts(): readonly string[] {
    const tokens = opts.tokens?.() ?? [];
    return tokens.length > 0 ? tokens : [OWN_LOGIN];
  }

  function restOf(account: string): number | null {
    const until = limitedUntilMs.get(account);
    return until !== undefined && now() < until ? until : null;
  }

  function freeAccount(): string | undefined {
    return accounts().find((account) => restOf(account) === null);
  }

  /** Null while any account may run calls; else the earliest time one of them can again. */
  function activeLimit(): Date | null {
    let earliest = Number.POSITIVE_INFINITY;
    for (const account of accounts()) {
      const until = restOf(account);
      if (until === null) return null;
      earliest = Math.min(earliest, until);
    }
    return new Date(earliest);
  }

  /** "token 2" for a saved token, for log lines that must never hold the token itself. */
  function accountName(account: string): string {
    return account === OWN_LOGIN ? "the Claude Code login" : `token ${accounts().indexOf(account) + 1}`;
  }

  function loginReady(command: string): boolean {
    return !opts.requireLoginCheck || checkedCommand === command;
  }

  function rejectQueued(error: Error): void {
    for (const job of [...queues.ai.splice(0), ...queues.search.splice(0)]) job.reject(error);
  }

  /**
   * The command comes from the settings, which a bad hand edit can break. This runs outside any caller's
   * promise, so a throw here would leave queued calls pending forever and crash the app.
   */
  function readCommand(): string | undefined {
    try {
      return normaliseCommand(opts.command());
    } catch {
      log("Claude Code: could not read the command setting");
      rejectQueued(new ClaudeCodeError("settings"));
      return undefined;
    }
  }

  function requestLoginCheck(command: string): void {
    if (loginCheckRunning) return;
    if (!loginCheck) {
      log("Claude Code: login type not checked");
      rejectQueued(new ClaudeCodeError("login-unchecked"));
      return;
    }
    loginCheckRunning = true;
    const token = loginToken;
    void loginCheck()
      .catch(() => {})
      .then(() => {
        loginCheckRunning = false;
        const current = readCommand();
        if (current === undefined) return;
        // The settings moved on while that check ran: check again rather than fail.
        if (loginReady(current) || current !== command || loginToken !== token) {
          pump();
          return;
        }
        log("Claude Code: login type not checked");
        rejectQueued(new ClaudeCodeError("login-unchecked"));
      });
  }

  function pump(): void {
    if (running || closed) return;
    if (queues.ai.length === 0 && queues.search.length === 0) return;
    // The command is read once here, so the process that starts is the one the check looked at.
    const command = readCommand();
    if (command === undefined) return;
    if (!loginReady(command)) {
      requestLoginCheck(command);
      return;
    }
    const job = queues.ai.shift() ?? queues.search.shift();
    if (!job) return;
    const done = execute(job.call, command).then(job.resolve, job.reject);
    running = { stop: () => {}, done };
    void done.finally(() => {
      running = undefined;
      pump();
    });
  }

  async function execute(call: ClaudeCodeCall, command: string): Promise<ClaudeCodeResult> {
    if (loginBlock !== null) throw new ClaudeCodeLoginTypeError(loginBlock);
    // A token at its limit hands the call to the next free one; the call fails only when all are limited.
    for (;;) {
      const account = freeAccount();
      if (account === undefined) throw new SubscriptionLimitError(activeLimit() ?? new Date(now() + HOUR_MS));
      const outcome = await runOnce(call, command, account);
      switch (outcome.kind) {
        case "ok":
          limitedUntilMs.delete(account);
          return withoutWordJoiners(outcome.summary);
        case "limit": {
          const allLimited = enterLimit(account, outcome.resetAt);
          if (allLimited) throw allLimited;
          continue;
        }
        case "not-logged-in":
          if (account === OWN_LOGIN) {
            log("Claude Code: not logged in");
            throw new ClaudeCodeNotLoggedInError();
          }
          log(`Claude Code: ${accountName(account)} was refused`);
          throw new ClaudeCodeNotLoggedInError(tokenRefusedMessage(accounts().indexOf(account) + 1));
        case "not-found":
          log("Claude Code: command not found");
          throw new ClaudeCodeNotFoundError();
        case "error":
          log(`Claude Code: ${outcome.category}`);
          throw new ClaudeCodeError(outcome.category);
      }
    }
  }

  /** Rests `account`. Returns the error to throw when every account is now limited, else null. */
  function enterLimit(account: string, parsed: Date | undefined): SubscriptionLimitError | null {
    const at = now();
    const enteringPeriod = activeLimit() === null;
    const reset = parsed && parsed.getTime() > at ? parsed.getTime() : at + HOUR_MS;
    limitedUntilMs.set(account, Math.min(reset, at + MAX_REST_MS));
    const resetAt = activeLimit();
    if (resetAt === null) {
      log(`Claude Code: ${accountName(account)} reached its limit; trying the next token`);
      return null;
    }
    log("Claude Code: subscription limit reached");
    if (enteringPeriod) {
      try {
        opts.onLimit?.(resetAt);
      } catch {
        log("Claude Code: limit notice failed");
      }
    }
    return new SubscriptionLimitError(resetAt);
  }

  async function runOnce(call: ClaudeCodeCall, command: string, account: string): Promise<Outcome> {
    if (!command) return { kind: "not-found" };
    const env = childEnv(account);
    await mkdir(opts.workDir, { recursive: true });
    leftoversSwept ??= sweepPromptFiles();
    await leftoversSwept;
    // The system prompt carries the candidate profile, so it goes in a file, never in argv.
    const promptFile = join(opts.workDir, `system-prompt-${randomUUID()}.txt`);
    try {
      await writeFile(promptFile, call.systemPrompt, { encoding: "utf8", mode: 0o600 });
      const target = spawnTarget(command, buildArgs(call, promptFile), env);
      if (!target) return { kind: "not-found" };
      return await spawnAndRead(call, target, env);
    } finally {
      await removePromptFile(promptFile);
    }
  }

  // A failed removal (antivirus holding the file on Windows) must not replace the call's real outcome.
  async function removePromptFile(file: string): Promise<void> {
    try {
      await rm(file, { force: true });
    } catch {
      log("Claude Code: could not remove a prompt file");
    }
  }

  /** Prompt files left by an app that stopped mid-call hold the profile; remove them before the first call. */
  async function sweepPromptFiles(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(opts.workDir);
    } catch {
      return;
    }
    for (const name of names) if (PROMPT_FILE.test(name)) await removePromptFile(join(opts.workDir, name));
  }

  function spawnAndRead(call: ClaudeCodeCall, target: SpawnTarget, env: NodeJS.ProcessEnv): Promise<Outcome> {
    return new Promise<Outcome>((resolve) => {
      // A limit retry event means the request was refused; retrying until the time limit only blocks the queue.
      const reader = new StreamReader(() => stop("limit"));
      let stderr = "";
      let killedFor: KillReason | undefined;
      let settled = false;
      let child: ChildProcess;
      const killTimers: NodeJS.Timeout[] = [];

      const settle = (outcome: Outcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        for (const t of killTimers) clearTimeout(t);
        if (activeChild === child) activeChild = undefined;
        resolve(outcome);
      };
      const finish = (): void => {
        reader.end();
        settle(reader.classify({ stderr, killedFor }, now()));
      };
      // A grandchild that inherited the stdout pipe can keep "close" from ever firing; give up on it
      // so one stuck process cannot hold the single queue slot forever.
      const abandon = (): void => {
        if (settled) return;
        log("Claude Code: process did not exit after kill");
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish();
      };
      const stop = (reason: KillReason): void => {
        if (killedFor || settled) return;
        killedFor = reason;
        terminate(child, killTimers, abandon);
      };
      const timer = setTimeout(() => stop("timeout"), call.timeoutMs);
      if (closed) {
        settle({ kind: "error", category: "closed" });
        return;
      }

      try {
        child = spawnImpl(target.file, target.args, {
          cwd: opts.workDir,
          env,
          shell: false,
          windowsHide: true,
          windowsVerbatimArguments: target.viaCmd,
        });
      } catch (error) {
        settle(isNotFound(error) ? { kind: "not-found" } : { kind: "error", category: "crash" });
        return;
      }
      if (running) running.stop = stop;
      activeChild = child;

      child.on("error", (error) => {
        if (child.pid === undefined) settle(isNotFound(error) ? { kind: "not-found" } : { kind: "error", category: "crash" });
      });
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => reader.feed(chunk));
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        if (stderr.length < STDERR_CAP) stderr += chunk;
      });
      child.on("close", () => {
        if (!settled) finish();
      });
      // A child that exits before reading stdin causes EPIPE here; its exit is classified on "close".
      child.stdin?.on("error", () => {});
      const content = call.content.map(neutraliseMentions);
      const message = { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
      child.stdin?.end(`${JSON.stringify(message)}\n`);
    });
  }

  return {
    run(call) {
      if (closed) return Promise.reject(new ClaudeCodeError("closed"));
      if (loginBlock !== null) return Promise.reject(new ClaudeCodeLoginTypeError(loginBlock));
      const limit = activeLimit();
      if (limit) return Promise.reject(new SubscriptionLimitError(limit));
      return new Promise<ClaudeCodeResult>((resolve, reject) => {
        queues[call.priority].push({ call, resolve, reject });
        pump();
      });
    },
    async close() {
      closed = true;
      rejectQueued(new ClaudeCodeError("closed"));
      if (running) {
        running.stop("closed");
        await running.done.catch(() => {});
      }
    },
    killNow() {
      closed = true;
      rejectQueued(new ClaudeCodeError("closed"));
      if (activeChild) killNowSync(activeChild);
    },
    limitedUntil: activeLimit,
    setLoginBlock(message) {
      loginBlock = message;
    },
    loginCheckToken: () => loginToken,
    setLoginChecked(token, command, block) {
      if (token !== loginToken) return;
      loginBlock = block;
      checkedCommand = normaliseCommand(command);
      pump();
    },
    setLoginCheck(check) {
      loginCheck = check;
    },
    invalidateLogin() {
      loginToken += 1;
      checkedCommand = null;
    },
  };
}

export type CommandOutcome =
  | { kind: "not-found" }
  | { kind: "exit"; code: number | null; stdout: string; timedOut: boolean };

const COMMAND_STDOUT_CAP = 64 * 1024;

/**
 * Runs `<command> <args>` once outside the queue (for `--version` and `auth status`), with the same
 * command lookup, stripped environment and working folder as the calls. Nothing goes on stdin.
 */
export async function runClaudeCommandOnce(opts: {
  command: string;
  args: string[];
  workDir: string;
  timeoutMs: number;
  spawnImpl?: SpawnImpl;
  /** A saved subscription token, so `auth status` reports the login the calls will use. */
  oauthToken?: string;
}): Promise<CommandOutcome> {
  const command = normaliseCommand(opts.command);
  if (!command) return { kind: "not-found" };
  const env = childEnv(opts.oauthToken);
  await mkdir(opts.workDir, { recursive: true });
  const target = spawnTarget(command, opts.args, env);
  if (!target) return { kind: "not-found" };
  const spawnImpl = opts.spawnImpl ?? spawn;

  return new Promise<CommandOutcome>((resolve) => {
    let stdout = "";
    let timedOut = false;
    let settled = false;
    let child: ChildProcess;
    const killTimers: NodeJS.Timeout[] = [];
    const settle = (outcome: CommandOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const t of killTimers) clearTimeout(t);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate(child, killTimers, () => {
        child.stdout?.destroy();
        settle({ kind: "exit", code: null, stdout, timedOut });
      });
    }, opts.timeoutMs);

    try {
      child = spawnImpl(target.file, target.args, {
        cwd: opts.workDir,
        env,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: target.viaCmd,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (error) {
      settle(isNotFound(error) ? { kind: "not-found" } : { kind: "exit", code: null, stdout: "", timedOut: false });
      return;
    }
    child.on("error", (error) => {
      if (child.pid === undefined) {
        settle(isNotFound(error) ? { kind: "not-found" } : { kind: "exit", code: null, stdout: "", timedOut: false });
      }
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < COMMAND_STDOUT_CAP) stdout += chunk;
    });
    child.on("close", (code) => settle({ kind: "exit", code, stdout, timedOut }));
  });
}

function buildArgs(call: ClaudeCodeCall, promptFile: string): string[] {
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--model", call.model,
    "--system-prompt-file", promptFile,
    "--permission-mode", "dontAsk",
    "--permission-prompts", "none",
    "--strict-mcp-config",
    "--mcp-config", EMPTY_MCP_CONFIG,
    "--no-session-persistence",
    "--settings", LOCKED_SETTINGS,
    "--tools", call.tools === "web" ? WEB_TOOLS : "",
    "--disallowedTools", NO_MCP_TOOLS,
  ];
  if (call.tools === "web") args.push("--allowedTools", WEB_TOOLS);
  if (call.jsonSchema) args.push("--json-schema", JSON.stringify(call.jsonSchema));
  return args;
}

/** The user's own token variables are always dropped; a saved token (when given) is set in their place. */
function childEnv(oauthToken: string = OWN_LOGIN): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (!STRIPPED_ENV.has(upper) && !Object.hasOwn(LOCKED_ENV, upper)) env[key] = value;
  }
  return { ...env, ...LOCKED_ENV, ...(oauthToken === OWN_LOGIN ? {} : { [OAUTH_TOKEN_ENV]: oauthToken }) };
}

function neutraliseMentions(block: Anthropic.ContentBlockParam): Anthropic.ContentBlockParam {
  return block.type === "text" ? { ...block, text: block.text.replace(MENTION, `$1@${WORD_JOINER}`) } : block;
}

/** Takes back the word joiners `neutraliseMentions` added, should the answer quote the text. */
function withoutWordJoiners(summary: ClaudeCodeResult): ClaudeCodeResult {
  return { ...summary, text: stripJoiners(summary.text) as string, structuredOutput: stripJoiners(summary.structuredOutput) };
}

function stripJoiners(value: unknown): unknown {
  if (typeof value === "string") return value.replaceAll(`@${WORD_JOINER}`, "@");
  if (Array.isArray(value)) return value.map(stripJoiners);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, stripJoiners(item)]));
  }
  return value;
}

function normaliseCommand(raw: string): string {
  const trimmed = raw.trim();
  return /^".*"$/.test(trimmed) ? trimmed.slice(1, -1).trim() : trimmed;
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

/**
 * Ends the process, then calls `onStuck` if it still has not closed KILL_GRACE_MS after the hard kill.
 * Windows: SIGTERM is a hard kill anyway, and the whole tree must go (a .cmd shim's node, hook helpers).
 */
function terminate(child: ChildProcess, timers: NodeJS.Timeout[], onStuck: () => void): void {
  // Already exited (only its pipes are still open): its pid may belong to another process by now.
  if (child.exitCode !== null || child.signalCode !== null) {
    timers.push(setTimeout(onStuck, KILL_GRACE_MS));
    return;
  }
  if (process.platform === "win32") {
    killTreeOnWindows(child);
    timers.push(setTimeout(onStuck, KILL_GRACE_MS));
    return;
  }
  child.kill("SIGTERM");
  timers.push(
    setTimeout(() => {
      child.kill("SIGKILL");
      timers.push(setTimeout(onStuck, KILL_GRACE_MS));
    }, KILL_GRACE_MS),
  );
}

/** Used right before the process exits, so nothing may be left to a callback. */
function killNowSync(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32" && child.pid !== undefined) {
    const result = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 5_000 });
    if (result.status === 0) return;
  }
  child.kill("SIGKILL");
}

function killTreeOnWindows(child: ChildProcess): void {
  if (child.pid === undefined) {
    child.kill();
    return;
  }
  const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  killer.on("error", () => child.kill());
  killer.on("exit", (code) => {
    if (code !== 0) child.kill();
  });
}

function spawnTarget(command: string, args: string[], env: NodeJS.ProcessEnv): SpawnTarget | undefined {
  if (process.platform !== "win32") return { file: command, args, viaCmd: false };
  const resolved = resolveWindowsCommand(command, env);
  if (!resolved) return undefined;
  if (!/\.(cmd|bat)$/i.test(resolved)) return { file: resolved, args, viaCmd: false };
  // Node refuses to spawn .cmd/.bat with shell:false, so run it through cmd.exe with every argument escaped.
  const line = [escapeCmdCommand(resolved), ...args.map(escapeCmdArgument)].join(" ");
  return { file: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], viaCmd: true };
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Mirrors the PATH + PATHEXT lookup cmd.exe does, without searching the (empty) working folder. */
function resolveWindowsCommand(command: string, env: NodeJS.ProcessEnv): string | undefined {
  const exts = (envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const names = extname(command) ? [command, ...exts.map((e) => command + e)] : exts.map((e) => command + e);
  const hasDir = isAbsolute(command) || /[\\/]/.test(command);
  const dirs = hasDir ? [""] : (envValue(env, "PATH") ?? "").split(";").filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = dir ? join(dir, name) : name;
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

function escapeCmdCommand(path: string): string {
  return path.replace(CMD_META, "^$1");
}

/**
 * Quotes for the program's argv parser, then caret-escapes twice: once for the cmd.exe /c line and once
 * for the batch file re-reading its own %* (same scheme as the cross-spawn package).
 */
function escapeCmdArgument(arg: string): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return quoted.replace(CMD_META, "^$1").replace(CMD_META, "^$1");
}
