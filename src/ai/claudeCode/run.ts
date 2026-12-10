import type Anthropic from "@anthropic-ai/sdk";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import {
  ClaudeCodeError,
  ClaudeCodeNotFoundError,
  ClaudeCodeNotLoggedInError,
  SubscriptionLimitError,
} from "./errors.js";
import { StreamReader, type Outcome } from "./stream.js";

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
};

type SpawnImpl = typeof import("node:child_process").spawn;

const HOUR_MS = 3_600_000;
const MAX_REST_MS = 6 * HOUR_MS;
const KILL_GRACE_MS = 5_000;
const STDERR_CAP = 64 * 1024;
const STRIPPED_ENV = new Set(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]);
const WEB_TOOLS = "WebSearch,WebFetch";
const EMPTY_MCP_CONFIG = '{"mcpServers":{}}';

type Job = { call: ClaudeCodeCall; resolve: (r: ClaudeCodeResult) => void; reject: (e: unknown) => void };
type Running = { stop: (reason: "timeout" | "closed") => void; done: Promise<unknown> };
type SpawnTarget = { file: string; args: string[]; viaCmd: boolean };

export function createClaudeCodeRunner(opts: {
  command: () => string;
  workDir: string;
  now?: () => number;
  spawnImpl?: SpawnImpl;
  log?: (line: string) => void;
  /** Called once when a limited period starts; not again until a call succeeds after it. */
  onLimit?: (resetAt: Date) => void;
}): ClaudeCodeRunner {
  const now = opts.now ?? Date.now;
  const spawnImpl = opts.spawnImpl ?? spawn;
  const log = opts.log ?? (() => {});
  const queues: Record<ClaudeCodeCall["priority"], Job[]> = { ai: [], search: [] };
  let running: Running | undefined;
  let closed = false;
  let limitedUntilMs: number | null = null;
  let limitNoticeSent = false;

  function activeLimit(): Date | null {
    return limitedUntilMs !== null && now() < limitedUntilMs ? new Date(limitedUntilMs) : null;
  }

  function pump(): void {
    if (running || closed) return;
    const job = queues.ai.shift() ?? queues.search.shift();
    if (!job) return;
    const done = execute(job.call).then(job.resolve, job.reject);
    running = { stop: () => {}, done };
    void done.finally(() => {
      running = undefined;
      pump();
    });
  }

  async function execute(call: ClaudeCodeCall): Promise<ClaudeCodeResult> {
    const limit = activeLimit();
    if (limit) throw new SubscriptionLimitError(limit);
    const outcome = await runOnce(call);
    switch (outcome.kind) {
      case "ok":
        limitedUntilMs = null;
        limitNoticeSent = false;
        return outcome.summary;
      case "limit":
        throw enterLimit(outcome.resetAt);
      case "not-logged-in":
        log("Claude Code: not logged in");
        throw new ClaudeCodeNotLoggedInError();
      case "not-found":
        log("Claude Code: command not found");
        throw new ClaudeCodeNotFoundError();
      case "error":
        log(`Claude Code: ${outcome.category}`);
        throw new ClaudeCodeError(outcome.category);
    }
  }

  function enterLimit(parsed: Date | undefined): SubscriptionLimitError {
    const at = now();
    const reset = parsed && parsed.getTime() > at ? parsed.getTime() : at + HOUR_MS;
    limitedUntilMs = Math.min(reset, at + MAX_REST_MS);
    const resetAt = new Date(limitedUntilMs);
    log("Claude Code: subscription limit reached");
    if (!limitNoticeSent) {
      limitNoticeSent = true;
      try {
        opts.onLimit?.(resetAt);
      } catch {
        log("Claude Code: limit notice failed");
      }
    }
    return new SubscriptionLimitError(resetAt);
  }

  async function runOnce(call: ClaudeCodeCall): Promise<Outcome> {
    const command = normaliseCommand(opts.command());
    if (!command) return { kind: "not-found" };
    const env = childEnv();
    await mkdir(opts.workDir, { recursive: true });
    // The system prompt carries the candidate profile, so it goes in a file, never in argv.
    const promptFile = join(opts.workDir, `system-prompt-${randomUUID()}.txt`);
    await writeFile(promptFile, call.systemPrompt, { encoding: "utf8", mode: 0o600 });
    try {
      const target = spawnTarget(command, buildArgs(call, promptFile), env);
      if (!target) return { kind: "not-found" };
      return await spawnAndRead(call, target, env);
    } finally {
      await rm(promptFile, { force: true });
    }
  }

  function spawnAndRead(call: ClaudeCodeCall, target: SpawnTarget, env: NodeJS.ProcessEnv): Promise<Outcome> {
    return new Promise<Outcome>((resolve) => {
      const reader = new StreamReader();
      let stderr = "";
      let killedFor: "timeout" | "closed" | undefined;
      let settled = false;
      let child: ChildProcess;
      let graceTimer: NodeJS.Timeout | undefined;

      const settle = (outcome: Outcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(graceTimer);
        resolve(outcome);
      };
      const stop = (reason: "timeout" | "closed"): void => {
        if (killedFor || settled) return;
        killedFor = reason;
        graceTimer = terminate(child, target.viaCmd);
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
        reader.end();
        settle(reader.classify({ stderr, killedFor }, now()));
      });
      // A child that exits before reading stdin causes EPIPE here; its exit is classified on "close".
      child.stdin?.on("error", () => {});
      const message = { type: "user", message: { role: "user", content: call.content }, parent_tool_use_id: null };
      child.stdin?.end(`${JSON.stringify(message)}\n`);
    });
  }

  return {
    run(call) {
      if (closed) return Promise.reject(new ClaudeCodeError("closed"));
      const limit = activeLimit();
      if (limit) return Promise.reject(new SubscriptionLimitError(limit));
      return new Promise<ClaudeCodeResult>((resolve, reject) => {
        queues[call.priority].push({ call, resolve, reject });
        pump();
      });
    },
    async close() {
      closed = true;
      for (const job of [...queues.ai.splice(0), ...queues.search.splice(0)]) job.reject(new ClaudeCodeError("closed"));
      if (running) {
        running.stop("closed");
        await running.done.catch(() => {});
      }
    },
    limitedUntil: activeLimit,
  };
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
    "--tools", call.tools === "web" ? WEB_TOOLS : "",
  ];
  if (call.tools === "web") args.push("--allowedTools", WEB_TOOLS);
  if (call.jsonSchema) args.push("--json-schema", JSON.stringify(call.jsonSchema));
  return args;
}

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!STRIPPED_ENV.has(key.toUpperCase())) env[key] = value;
  }
  return env;
}

function normaliseCommand(raw: string): string {
  const trimmed = raw.trim();
  return /^".*"$/.test(trimmed) ? trimmed.slice(1, -1).trim() : trimmed;
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

/** Windows: SIGTERM is a hard kill anyway, and a .cmd shim needs its whole process tree ended. */
function terminate(child: ChildProcess, viaCmd: boolean): NodeJS.Timeout | undefined {
  if (process.platform === "win32") {
    if (viaCmd && child.pid !== undefined) {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.on("error", () => child.kill());
    } else {
      child.kill();
    }
    return undefined;
  }
  child.kill("SIGTERM");
  return setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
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
