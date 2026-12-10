# Claude Subscription Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the app reach Claude through the locally installed, logged-in `claude` command (the user's own subscription) as an alternative to Anthropic API keys.

**Architecture:** A small process runner spawns locked-down `claude -p` calls (one at a time, AI jobs first) and turns their stream-json output into results or typed errors. Two adapters on top of it implement the existing `Ai` and `JobSearchAi` interfaces. `src/wiring.ts` picks the API pool or the subscription adapters by `settings.ai.mode`, with an optional fallback to the API pool only on a subscription limit.

**Tech Stack:** Node 24 `node:child_process`, TypeScript strict ESM, Zod 4 (`z.toJSONSchema`), Vitest, Hono setup page.

**Spec:** `docs/superpowers/specs/2026-12-07-claude-subscription-mode-design.md` (read it first; this plan does not repeat its reasons).

## Global Constraints

- Branch `feat/claude-subscription`, created from `feat/multi-api-keys` (b622cac). No push. No worktree.
- TDD: each task shows the failing test before the code. `npx tsc --noEmit` clean and the full suite green before each commit. Do not run lint.
- No test may start the real `claude`, use the network, or touch the real Anthropic API. Tests use the fake CLI from Task 2.
- Never put an API key, the Gmail password, the Telegram token, the candidate profile or a prompt in: process arguments, logs, error messages, the DB or HTML. Prompts go on stdin. Logs name "Claude Code" plus an error category only.
- The child process environment never contains `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN`.
- Never `--bare` in subscription mode (bare mode ignores the subscription login).
- Subscription mode never spends API money unless `settings.ai.useApiKeysWhenLimited` is true, and then only after a `SubscriptionLimitError`.
- Old `settings.json` (no `ai` block) loads as `mode: "api"`; old `secrets.json` loads unchanged.
- User-facing copy (exact): limit → `Claude subscription limit reached. Retry after about <HH:MM>.`; not logged in → `Claude Code is not logged in on this computer. Run \`claude\` once and log in.`; not found → `Claude Code was not found. Install it, or set its path on the setup page.`
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- A `claude` that hangs or prints nothing: the call must end at its time limit with a plain error, and the queue must move on.
- A `claude` that prints non-JSON lines (warnings, a banner, an update notice) among the stream-json lines: they are skipped, not fatal.
- A very large profile or post (hundreds of KB): it goes through stdin, never the command line (Windows has a ~32 KB command-line limit).
- `claudeCommand` with spaces in its path (`C:\Program Files\...`) on Windows, and `claude.cmd` shims from npm: spawning must work for both.
- App shutdown while a `claude` process runs: the process is killed, not left behind.

Each line has a test in the task that owns it (Task 2).

---

### Task 1: Settings and secrets for the AI mode

**Files:**
- Modify: `src/config/settings.ts`, `src/config/secrets.ts`, `src/wiring.ts:46-48`
- Test: `tests/config/settings.test.ts`, `tests/config/secrets.test.ts`, `tests/wiring.test.ts`

**Interfaces:**
- Produces: `Settings["ai"] = { mode: "api" | "subscription"; claudeCommand: string; useApiKeysWhenLimited: boolean }` (defaults `"api"`, `"claude"`, `false`, block uses `prefault({})`). `Secrets.anthropicApiKey?: string` (optional). `claudeApiKeys(secrets): string[]` returns all saved keys, main first, skipping a missing main key (may be empty).

- [ ] **Step 1: Failing tests**
  - `loads an old settings file without ai as api mode` → `loadSettings` on `{}` gives `ai` equal to `{ mode: "api", claudeCommand: "claude", useApiKeysWhenLimited: false }`.
  - `rejects an empty claudeCommand` → `SettingsSchema.safeParse({ ai: { claudeCommand: "" } }).success === false`.
  - `loads secrets without anthropicApiKey` → a file with only Gmail fields loads, `anthropicApiKey` undefined.
  - `claudeApiKeys skips a missing main key` → `{ extraAnthropicApiKeys: ["k2"] }` gives `["k2"]`; no keys gives `[]`.
- [ ] **Step 2: Run** `npx vitest run tests/config tests/wiring.test.ts` → the four new tests FAIL.
- [ ] **Step 3: Implement** the schema fields and the `claudeApiKeys` change. `createLiveFactories.poolFor` must not call `makePool([])`: with no keys, `makeAi` returns an `Ai` whose methods throw `SetupRequiredError(SETUP_REQUIRED_MESSAGE)` (Task 5 replaces this path for subscription mode).
- [ ] **Step 4: Run** the same command, then `npx tsc --noEmit` → PASS / clean. Fix any other caller that assumed `anthropicApiKey: string`.
- [ ] **Step 5: Commit** `feat: add ai mode settings and make the api key optional`

### Task 2: The `claude -p` runner

**Files:**
- Create: `src/ai/claudeCode/run.ts`, `src/ai/claudeCode/errors.ts`, `tests/fixtures/fake-claude.mjs`, `tests/fixtures/fake-claude.cmd` (Windows shim calling node on the .mjs)
- Test: `tests/ai/claudeCode/run.test.ts`

**Interfaces:**
- Produces (errors.ts): `class SubscriptionLimitError extends Error { readonly resetAt: Date }`, `class ClaudeCodeNotLoggedInError`, `class ClaudeCodeNotFoundError`, `class ClaudeCodeError` (timeout, crash, bad output; message carries a category only). Each message is the exact copy from Global Constraints; `SubscriptionLimitError` formats `<HH:MM>` from `resetAt` in local time.
- Produces (run.ts):
  ```ts
  export type ClaudeCodeCall = {
    model: string;
    systemPrompt: string;
    /** One stream-json user message: content blocks exactly like the Messages API. */
    content: Anthropic.ContentBlockParam[];
    jsonSchema?: object;            // passed as --json-schema
    tools: "none" | "web";          // web = WebSearch,WebFetch only
    priority: "ai" | "search";
    timeoutMs: number;
  };
  export type ClaudeCodeResult = {
    structuredOutput: unknown | undefined;
    text: string;                    // final result text
    toolResultUrls: string[];        // every http(s) URL seen in WebSearch/WebFetch tool results
    webSearchCalls: number;          // tool_use blocks named WebSearch
    refused: boolean;                // result says the request was declined
  };
  export type ClaudeCodeRunner = { run(call: ClaudeCodeCall): Promise<ClaudeCodeResult>; close(): Promise<void> };
  export function createClaudeCodeRunner(opts: {
    command: () => string;           // read per call (setup page can change it)
    workDir: string;                 // empty folder, created if missing
    now?: () => number;
    spawnImpl?: typeof import("node:child_process").spawn;
    log?: (line: string) => void;
  }): ClaudeCodeRunner;
  ```
- Flags (builder confirms spellings against https://code.claude.com/docs/en/cli-reference for the installed version and records them in the report): `-p`, `--input-format stream-json`, `--output-format stream-json`, `--verbose`, `--model <m>`, `--system-prompt <file or flag per CLI>`, `--json-schema <schema>` when given, `--permission-mode dontAsk`, `--permission-prompts none`, `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`, tool limiting (no tools, or only `WebSearch,WebFetch`, with `--allowedTools WebSearch,WebFetch`), and no session persistence if the CLI has a flag for it. If the system prompt would exceed a safe argument size, put it in a temp file inside `workDir` and use the CLI's file variant (`--system-prompt-file` if present), deleting it after the call.
- Limit state: on `SubscriptionLimitError` the runner stores `limitedUntil` = parsed reset time from the CLI output if present, else now + 1 h, capped at now + 6 h. While `now < limitedUntil`, `run` throws `SubscriptionLimitError` without spawning. Expose `limitedUntil(): Date | null` and an `onLimit?: (resetAt: Date) => void` option called once when entering a limited period (not again until a successful call after it ends).
- Classification (from the spec's "Calls made" section): `system/api_retry` with `error` `rate_limit` or `billing_error`, or a result text matching `/usage limit|limit reached|5-hour limit|weekly limit/i` → limit; `authentication_failed` / `oauth_org_not_allowed` or result text matching `/not logged in|please run \/login|invalid api key/i` → not logged in; spawn `ENOENT` → not found; anything else non-zero / missing result → `ClaudeCodeError`.

- [ ] **Step 1: Fake CLI.** `fake-claude.mjs` reads `FAKE_CLAUDE_SCENARIO` (env var set by the test through `spawnImpl` env or a scenario file in `workDir`) and writes its argv, env keys and stdin to `workDir/last-call.json`, then plays a scenario: `ok-json`, `ok-text`, `web` (tool_use WebSearch ×2 with tool_result URLs, then `JOB` lines), `refusal`, `limit` (api_retry rate_limit + error result with a reset time string), `not-logged-in`, `hang`, `noise` (non-JSON lines mixed in), `crash` (exit 1, no result).
- [ ] **Step 2: Failing tests** in `run.test.ts`:
  - `returns structured output from the result message`
  - `skips non-JSON lines in the stream` (noise)
  - `collects tool result URLs and counts WebSearch calls` (web) → `webSearchCalls === 2`
  - `marks a declined request as refused`
  - `limit: throws SubscriptionLimitError with the reset time and then refuses without spawning` (second call leaves `last-call.json` unchanged; `onLimit` called once)
  - `limit without a reset time rests for one hour, never more than six`
  - `not logged in and not found map to their errors with the exact copy`
  - `kills a hanging call at its time limit` (hang, timeoutMs 500) → `ClaudeCodeError`, and the process is gone
  - `runs one call at a time and runs ai before search` (queue two search calls and one ai call; record start order)
  - `strips API key variables from the child env` (set the three vars in `process.env` copy passed to spawn; `last-call.json` env keys contain none)
  - `sends the prompt on stdin, never in argv` (a 200 KB system prompt and content: no argv element longer than 8 KB, and no argv element contains a marker string placed in the profile)
  - `works when the command path contains spaces` (copy the fake to a temp dir named `has space`)
  - `close() kills a running call`
  - `never passes --bare`
- [ ] **Step 3: Run** `npx vitest run tests/ai/claudeCode` → all FAIL (module missing).
- [ ] **Step 4: Implement** `run.ts` and `errors.ts`. Spawn with `shell: false`; on Windows, a command ending in `.cmd`/`.bat` is run through `cmd.exe /d /s /c` with arguments quoted, or resolve the npm shim to its node script, whichever the builder can test with the `.cmd` fixture. Kill on timeout with SIGTERM, then SIGKILL after 5 s.
- [ ] **Step 5: Run** the tests and `npx tsc --noEmit` → PASS / clean.
- [ ] **Step 6: Commit** `feat: run claude code calls in a locked-down child process`

### Task 3: The `Ai` adapter over the runner

**Files:**
- Modify: `src/ai/claude.ts` (export the prompt builders it already has: `triageRules`, `EMAIL_RULES`, `FORM_RULES`, `profileBlock`, `describeInput`, `describeJob`, `describeForm`; no behaviour change)
- Create: `src/ai/claudeCodeAi.ts`
- Test: `tests/ai/claudeCodeAi.test.ts`

**Interfaces:**
- Consumes: `ClaudeCodeRunner` (Task 2), the prompt builders, `TriageSchema`, `EmailDraftSchema`, `FormAnswersSchema`, `AiRefusalError` from `src/ai/types.ts`.
- Produces: `createClaudeCodeAi(runner: ClaudeCodeRunner, getSettings: () => Settings): Ai`.

- [ ] **Step 1: Failing tests** (a fake runner object, no process):
  - `triage sends the triage model, the same system prompt as the API path, the TriageSchema JSON schema and no tools` → call has `model === settings.models.triage`, `tools === "none"`, `priority === "ai"`, `timeoutMs === 180_000`, `jsonSchema` deep-equals `z.toJSONSchema(TriageSchema)` (or the builder's chosen conversion, same in both places).
  - `text triage keeps the original post text` → `postText` equals the input text even if the runner returns another.
  - `screenshot triage sends the image block` → `content[0].type === "image"`.
  - `writeEmail and answerFormFields use the writing model`.
  - `refused result throws AiRefusalError`; `missing or invalid structured output throws the could-not-be-parsed error`; output that fails Zod parsing throws the same error.
- [ ] **Step 2: Run** `npx vitest run tests/ai/claudeCodeAi.test.ts tests/ai/claude.test.ts` → new tests FAIL, old ones PASS.
- [ ] **Step 3: Implement.** Parse `structuredOutput` with the Zod schema (`safeParse`).
- [ ] **Step 4: Run** again + `npx tsc --noEmit` → PASS / clean.
- [ ] **Step 5: Commit** `feat: answer ai jobs through claude code`

### Task 4: Web search over the runner

**Files:**
- Modify: `src/search/webSearch.ts` (export `SYSTEM_RULES`, `describeRequest`, `parseJobLines`, `normaliseUrl`, `cleanField`, `MAX_FINDS_PER_REQUEST`; no behaviour change)
- Create: `src/search/claudeCodeSearch.ts`
- Test: `tests/search/claudeCodeSearch.test.ts`

**Interfaces:**
- Consumes: `ClaudeCodeRunner`, `WebSearchPlan`, `JobSearchAi`, `WebSearchError`.
- Produces: `createClaudeCodeJobSearch(runner: ClaudeCodeRunner, getSettings: () => Settings, log?: (line: string) => void): JobSearchAi`.

- [ ] **Step 1: Failing tests** (fake runner):
  - `accepts a JOB line only when its URL appeared in a tool result` → a made-up URL is dropped.
  - `drops LinkedIn URLs even when a tool result had them`.
  - `counts WebSearch calls as searchesUsed`.
  - `stops issuing requests once the plan's searches are used up` (first request reports more calls than planned).
  - `a company request names the careers domains in the prompt` and `the system prompt adds "Use at most N web searches." with N = maxUses`.
  - `one failing request keeps the other finds; all failing throws WebSearchError`.
  - `SubscriptionLimitError from the runner is rethrown at once, not swallowed per request` (so the run stops and the limit state is respected).
  - each call uses `tools === "web"`, `priority === "search"`, `timeoutMs === 600_000`, triage model.
- [ ] **Step 2: Run** `npx vitest run tests/search/claudeCodeSearch.test.ts tests/search/webSearch.test.ts` → new FAIL, old PASS.
- [ ] **Step 3: Implement**, mirroring `createClaudeJobSearch`'s loop and accounting.
- [ ] **Step 4: Run** again + tsc → PASS / clean.
- [ ] **Step 5: Commit** `feat: search the web through claude code`

### Task 5: Wiring, backup and failure reasons

**Files:**
- Modify: `src/wiring.ts` (`createLiveFactories`, `makeLiveSearchAi`, `createServices`), `src/pipeline/processJob.ts:290-299`, `src/main.ts` (create the runner with `workDir = path.join(paths.dataDir, "claude-code-workdir")`, close it on shutdown, pass `onLimit` that sends one Telegram text)
- Test: `tests/wiring.test.ts`, `tests/pipeline/processJob.test.ts`, `tests/wiringSubscription.test.ts` (new)

**Interfaces:**
- Consumes: Tasks 1-4.
- Produces: `createLiveFactories(makePool?, opts?: { runner?: ClaudeCodeRunner })`. `makeAi`/`makeSearchAi` read `getSettings().ai` on every call (no restart needed) and route:
  - `mode: "api"` → today's pool path.
  - `mode: "subscription"` → the Task 3/4 adapters; when the adapter throws `SubscriptionLimitError` and `useApiKeysWhenLimited` is true and `claudeApiKeys(secrets).length > 0`, the same call is made once on the pool; while `runner.limitedUntil()` is in the future, calls go straight to the pool. Any other error is thrown as is.
- `failureReason`: `SubscriptionLimitError`, `ClaudeCodeNotLoggedInError`, `ClaudeCodeNotFoundError` return their messages; `ClaudeCodeError` returns `Claude Code failed (<category>). Retry, or check the server log.`
- Telegram text on entering a limited period (exact): `Your Claude subscription limit is reached. Jobs that need Claude will fail until about <HH:MM>; press Retry on them after that.` Sent through `TelegramRuntime.sendText`, late-bound because the runner is created before Telegram (a setter or a callback that reads the runtime when called).

- [ ] **Step 1: Failing tests:**
  - `subscription mode never calls the pool when backup is off` (pool fake counts calls; runner fake throws limit) → pool calls 0, error is `SubscriptionLimitError`.
  - `backup on: a limit moves that call to the pool once; while limited, later calls skip the runner`.
  - `backup on: a ClaudeCodeError is not retried on the pool`.
  - `switching mode in settings applies on the next call without new secrets`.
  - `subscription mode works with no API keys saved`.
  - `failureReason maps the four Claude Code errors to their exact copy`.
  - `the limit Telegram text is sent once per limited period`.
- [ ] **Step 2: Run** `npx vitest run tests/wiring.test.ts tests/wiringSubscription.test.ts tests/pipeline/processJob.test.ts` → new FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the full suite `npx vitest run` and `npx tsc --noEmit` → PASS / clean (known flake: EPERM on a temp browser folder in `tests/wiring.test.ts` under load; re-run once if it is the only failure, and say so in the report).
- [ ] **Step 5: Commit** `feat: route claude calls through the subscription with optional api backup`

### Task 6: Setup page, Claude Code check and README

**Files:**
- Create: `src/ai/claudeCode/check.ts`
- Modify: `src/web/setupForm.ts`, `src/web/views.ts`, `src/web/app.ts` (POST `/setup/check-claude-code`, CSRF-protected like the other setup posts), `README.md`
- Test: `tests/ai/claudeCode/check.test.ts`, `tests/web/setup.test.ts` (or the existing setup test file), `tests/readmeKeys.test.ts`

**Interfaces:**
- Produces: `checkClaudeCode(opts: { command: string; runner: ClaudeCodeRunner; triageModel: string; ping: boolean; spawnImpl? }): Promise<{ ok: boolean; version?: string; login?: "subscription" | "api_key" | "unknown"; message: string }>`. Steps: `<command> --version`; login type via the CLI's auth status command if it exists (builder checks the CLI reference; JSON output if offered), else `"unknown"`; when `ping` is true, one runner call with `jsonSchema {"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}`, prompt "Reply with ok true.", `tools: "none"`. Startup calls it with `ping: false` and logs the message; setup save and the Check button call it with `ping: true`.
- When `login === "api_key"`, subscription calls refuse with `ClaudeCodeError` and the message `Claude Code on this computer is logged in with an API key, not a subscription. Log in with your Claude account, or choose API keys on the setup page.` (the runner holds the last check result; Task 5's routing treats it like a not-logged-in error, never as a limit).

- [ ] **Step 1: Failing tests:**
  - check: `reports the version`, `reports not found`, `reports not logged in from the ping`, `reports an api-key login and refuses subscription calls`, `names the model when the CLI rejects it` (message contains the triage model id and says to change it in settings), `startup check does not ping` (runner fake not called).
  - setup page: `shows the "How should the app reach Claude?" choice with both options`; `saves subscription mode without any API key`; `API mode still requires a key`; `saves even when the check fails and shows the check message as a warning`; `the backup checkbox is disabled when no API keys are saved`; `the command path field defaults to claude and rejects an empty value`; `no secret value ever appears in the HTML` (extend the existing assertion).
  - README: a section "Use your Claude subscription" exists and mentions installing Claude Code, logging in with `claude`, that limits are shared with your own Claude use, that the backup checkbox spends API credit, and that Anthropic's terms say third-party products may not offer claude.ai login (the app does not; it runs your own installed `claude`).
- [ ] **Step 2: Run** the three test files → new FAIL.
- [ ] **Step 3: Implement.** Copy on the page (exact): radio labels `My Claude subscription (uses the Claude Code installed on this computer)` and `Anthropic API keys (pay as you go)`; note `Uses the same limits as your own Claude use. When the limit is reached, jobs fail until it resets and you press Retry.`; checkbox `When the subscription limit is reached, use the API keys`.
- [ ] **Step 4: Run** the full suite + tsc → PASS / clean.
- [ ] **Step 5: Commit** `feat: setup page choice and check for claude subscription mode`

### After the tasks

- Whole-branch review against the spec.
- Owner live check (not automated, with the owner present): run `claude -p` once through the app's Check button, record the real limit / login texts if seen, and adjust the classification patterns in Task 2 if they differ.
