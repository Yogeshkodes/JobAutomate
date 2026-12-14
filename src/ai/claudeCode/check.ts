import {
  ClaudeCodeError,
  ClaudeCodeLoginTypeError,
  ClaudeCodeNotFoundError,
  ClaudeCodeNotLoggedInError,
  LOGIN_TYPE_MESSAGE,
  SubscriptionLimitError,
} from "./errors.js";
import { runClaudeCommandOnce, type ClaudeCodeRunner } from "./run.js";

type SpawnImpl = typeof import("node:child_process").spawn;

export type ClaudeCodeLogin = "subscription" | "api_key" | "unknown";

export type ClaudeCodeCheck = {
  ok: boolean;
  version?: string;
  login?: ClaudeCodeLogin;
  /** Shown on the setup page and in the log. Never contains prompt or output text. */
  message: string;
};

// The runner passes `--permission-prompts none`, which the CLI reference lists from v2.1.259.
const MIN_VERSION: readonly [number, number, number] = [2, 1, 259];
const COMMAND_TIMEOUT_MS = 20_000;
const PING_TIMEOUT_MS = 120_000;
const PING_SCHEMA = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
const PING_SYSTEM_PROMPT = "You check that this connection works. Answer only with the JSON the schema asks for.";

/** `claude auth status` JSON `authMethod` values (CLI reference). The others are logged out or paid per call. */
const SUBSCRIPTION_METHODS = new Set(["claude.ai", "oauth_token"]);
const API_KEY_METHODS = new Set(["api_key", "api_key_helper", "third_party"]);

const NOT_FOUND = new ClaudeCodeNotFoundError().message;
const NOT_LOGGED_IN = new ClaudeCodeNotLoggedInError().message;

/**
 * Checks that `<command>` is Claude Code, new enough, and logged in with a subscription. With `ping`, one
 * tiny `claude -p` call proves the login works (startup skips it to save the limit). Also tells the runner
 * whether to refuse calls because the login is an API key. Never throws.
 */
export async function checkClaudeCode(opts: {
  command: string;
  runner: ClaudeCodeRunner;
  triageModel: string;
  ping: boolean;
  /** Where `claude` runs; the same folder as the calls, so the same settings apply. */
  workDir: string;
  spawnImpl?: SpawnImpl;
  /** The first saved subscription token, if any: the login is read as the calls will use it. */
  oauthToken?: string;
}): Promise<ClaudeCodeCheck> {
  const once = (args: string[]) =>
    runClaudeCommandOnce({
      command: opts.command,
      args,
      workDir: opts.workDir,
      timeoutMs: COMMAND_TIMEOUT_MS,
      ...(opts.spawnImpl ? { spawnImpl: opts.spawnImpl } : {}),
      ...(opts.oauthToken ? { oauthToken: opts.oauthToken } : {}),
    });
  // Settings saved while this check runs make its answer stale; the runner then ignores it.
  const token = opts.runner.loginCheckToken();
  const loginRead = (block: string | null) => opts.runner.setLoginChecked(token, opts.command, block);

  const versionRun = await once(["--version"]);
  if (versionRun.kind === "not-found") {
    loginRead(null);
    return { ok: false, message: NOT_FOUND };
  }
  const version = versionRun.code === 0 ? parseVersion(versionRun.stdout) : undefined;
  if (!version) {
    loginRead(null);
    return { ok: false, message: "The command on the setup page did not answer like Claude Code. Check its path." };
  }
  if (isOlder(version, MIN_VERSION)) {
    loginRead(null);
    return {
      ok: false,
      version,
      message: `Claude Code ${version} is too old for this app (it needs ${MIN_VERSION.join(".")} or newer). Run \`claude update\`, then check again.`,
    };
  }

  const login = await readLogin(once);
  loginRead(login === "api_key" ? LOGIN_TYPE_MESSAGE : null);
  if (login === "logged-out") return { ok: false, version, message: NOT_LOGGED_IN };
  // The tiny call would be paid for with that key, so it is not made.
  if (login === "api_key") return { ok: false, version, login, message: LOGIN_TYPE_MESSAGE };

  const unknownNote = login === "unknown" ? " The app could not tell whether it is logged in with a subscription or an API key." : "";
  if (!opts.ping) {
    return { ok: true, version, login, message: `Claude Code ${version} found.${unknownNote}` };
  }
  const failure = await ping(opts.runner, opts.triageModel);
  if (failure !== null) return { ok: false, version, login, message: failure };
  return {
    ok: true,
    version,
    login,
    message:
      login === "subscription"
        ? `Claude Code ${version} works with your Claude subscription${opts.oauthToken ? " (saved tokens)" : ""}.`
        : `Claude Code ${version} works.${unknownNote}`,
  };
}

type Login = ClaudeCodeLogin | "logged-out";

async function readLogin(once: (args: string[]) => ReturnType<typeof runClaudeCommandOnce>): Promise<Login> {
  const status = await once(["auth", "status"]);
  if (status.kind !== "exit" || status.timedOut) return "unknown";
  let parsed: unknown;
  try {
    parsed = JSON.parse(status.stdout);
  } catch {
    return "unknown";
  }
  if (typeof parsed !== "object" || parsed === null) return "unknown";
  const { authMethod, loggedIn } = parsed as { authMethod?: unknown; loggedIn?: unknown };
  if (authMethod === "none" || loggedIn === false) return "logged-out";
  if (typeof authMethod !== "string") return "unknown";
  if (SUBSCRIPTION_METHODS.has(authMethod)) return "subscription";
  if (API_KEY_METHODS.has(authMethod)) return "api_key";
  return "unknown";
}

/** Returns null when the tiny call answered as asked, else the message to show. */
async function ping(runner: ClaudeCodeRunner, model: string): Promise<string | null> {
  try {
    const result = await runner.run({
      model,
      systemPrompt: PING_SYSTEM_PROMPT,
      content: [{ type: "text", text: "Reply with ok true." }],
      jsonSchema: PING_SCHEMA,
      tools: "none",
      priority: "ai",
      timeoutMs: PING_TIMEOUT_MS,
    });
    const answer = result.structuredOutput;
    if (typeof answer === "object" && answer !== null && typeof (answer as { ok?: unknown }).ok === "boolean") return null;
    return "Claude Code ran, but did not give the expected answer. Check again later.";
  } catch (err) {
    if (
      err instanceof ClaudeCodeNotLoggedInError ||
      err instanceof ClaudeCodeNotFoundError ||
      err instanceof ClaudeCodeLoginTypeError ||
      err instanceof SubscriptionLimitError
    ) {
      return err.message;
    }
    if (err instanceof ClaudeCodeError && err.category === "model") {
      return `Claude Code did not accept the model "${model}". Change the triage model (models.triage) in the settings.`;
    }
    if (err instanceof ClaudeCodeError) return `Claude Code failed (${err.category}). Check again, or check the server log.`;
    return `The Claude Code check failed (${err instanceof Error ? err.name : typeof err}).`;
  }
}

function parseVersion(stdout: string): string | undefined {
  return /\b(\d+\.\d+\.\d+)\b/.exec(stdout)?.[1];
}

function isOlder(version: string, min: readonly [number, number, number]): boolean {
  const parts = version.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const a = parts[i] ?? 0;
    const b = min[i] ?? 0;
    if (a !== b) return a < b;
  }
  return false;
}

export type ClaudeCodeChecker = {
  /** Runs a check, or joins the one already running (a check with the tiny call never joins one without it). Never throws. */
  run(ping: boolean): Promise<ClaudeCodeCheck>;
  /** The latest finished check, or null before the first one. */
  last(): ClaudeCodeCheck | null;
  /** The mode or command was saved: subscription calls wait for a new check before they start. */
  invalidate(): void;
};

/**
 * Holds the latest check result for the setup page; reads the command and model from the settings per check.
 * Also the check the runner asks for when a call is waiting to learn how Claude Code is logged in.
 */
export function createClaudeCodeChecker(opts: {
  runner: ClaudeCodeRunner;
  getSettings: () => { ai: { claudeCommand: string }; models: { triage: string } };
  workDir: string;
  spawnImpl?: SpawnImpl;
  /** The saved subscription tokens; the check reads the login with the first one. */
  getTokens?: () => readonly string[];
}): ClaudeCodeChecker {
  let last: ClaudeCodeCheck | null = null;
  type Running = { ping: boolean; token: number; command: string; done: Promise<ClaudeCodeCheck> };
  let running: Running | null = null;
  const run = (pingNow: boolean): Promise<ClaudeCodeCheck> => {
    const settings = opts.getSettings();
    // A check started for other settings is not joined: its tiny call may be queued behind calls that wait
    // for this very check, so waiting on it could never end.
    if (running && running.token === opts.runner.loginCheckToken() && running.command === settings.ai.claudeCommand) {
      if (running.ping || !pingNow) return running.done;
      return running.done.then(() => run(pingNow));
    }
    const token = opts.runner.loginCheckToken();
    const oauthToken = opts.getTokens?.()[0];
    const done = checkClaudeCode({
      command: settings.ai.claudeCommand,
      runner: opts.runner,
      triageModel: settings.models.triage,
      ping: pingNow,
      workDir: opts.workDir,
      ...(opts.spawnImpl ? { spawnImpl: opts.spawnImpl } : {}),
      ...(oauthToken ? { oauthToken } : {}),
    })
      .catch((err: unknown): ClaudeCodeCheck => ({
        ok: false,
        message: `The Claude Code check failed (${err instanceof Error ? err.name : typeof err}).`,
      }))
      .then((result) => {
        if (running === current) {
          last = result;
          running = null;
        }
        return result;
      });
    const current: Running = { ping: pingNow, token, command: settings.ai.claudeCommand, done };
    running = current;
    return done;
  };
  opts.runner.setLoginCheck(() => run(false));
  return { run, last: () => last, invalidate: () => opts.runner.invalidateLogin() };
}
