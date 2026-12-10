# Claude subscription mode: design

Date: 2026-12-07. Status: approved by the owner in chat (short form). Builds on branch `feat/multi-api-keys` (b622cac, several API keys with fallback), which is not merged yet.

## Intent and why

The owner wants to run JobAutomate on their own laptop on their Claude Pro subscription, not on paid API credits. The code may become open source: each person runs it on their own machine with their own Claude account, either a Claude subscription (through their own installed, logged-in Claude Code) or their own Anthropic API keys.

The owner was told, and accepted, that Anthropic's Agent SDK docs say third-party products may not offer claude.ai login or subscription limits without approval. This design does not log anyone in or handle any login token. It runs the official `claude` command that the user installed and logged into themselves on their own machine. The app keeps refusing Claude Code login tokens (`sk-ant-oat...`) as API keys.

## Goals

- A setup choice, "How should the app reach Claude?": **Subscription** (run the local `claude` command) or **API key** (today's behaviour, one or several keys).
- In subscription mode, all three AI jobs run through `claude -p`: triage (`settings.models.triage`), email writing and form answers (`settings.models.writing`).
- In subscription mode, web search (auto search, `src/search/webSearch.ts`) runs through `claude -p` with only Claude Code's WebSearch and WebFetch tools. In API mode, today's API web search stays.
- Optional backup: when subscription mode is on and API keys are also saved, a checkbox "When the subscription limit is reached, use the API keys" (off by default). Off means: no money is ever spent without the owner choosing it.
- When the subscription limit is reached and there is no backup, a pipeline job fails the way a 429 does today (`state: "failed"`, manual Retry), with a clearer reason: "Claude subscription limit reached. Retry after about <time>." (owner's decision, 2026-12-09: no automatic retry, no new job state). Auto search skips its Claude calls while the limit lasts. Telegram tells the owner once per limited period.
- The app checks at startup and on setup save that `claude` can be found and runs, and shows a clear message on the setup page if not.

## Non-goals

- No other AI companies (OpenAI, Gemini, Ollama, etc.). Claude only.
- No ChatGPT/Codex subscription route.
- No login flow inside the app, no storing or reading Claude Code credentials, no reading `~/.claude` files.
- No change to which models are used or to the prompts' rules.

## Anti-goals (a failure even if it "works")

- The app spends API money in subscription mode without the backup checkbox ticked.
- `claude -p` gets a chance to read, write or run anything on the machine (files, shell, MCP servers) during an app call.
- A user's personal hooks, CLAUDE.md, skills or MCP servers change what the app's prompts do.
- Secrets (API keys, Gmail password, Telegram token) reach the `claude` child process, its arguments, or its prompts beyond what today's prompts already carry (the candidate profile is sent today and still is).
- A web search find whose URL Claude made up is accepted (today's rule: only URLs the search really returned).

## Constraints (from the official docs, read 2026-12-07)

From https://code.claude.com/docs/en/headless:
- `claude -p "<prompt>" --output-format json` prints one JSON result; with `--json-schema '<schema>'` the parsed answer is in `structured_output`, which is absent when the run ends without valid output (for example a refusal). Check it is present.
- `--output-format stream-json --verbose` prints one JSON event per line, including the tool_use and tool_result blocks and a final `result` message; `system/api_retry` events carry an `error` category such as `rate_limit`, `billing_error`, `authentication_failed`.
- `--bare` does **not** use the subscription login (it needs `ANTHROPIC_API_KEY`). So subscription mode cannot use `--bare`. The docs say bare "will become the default for `-p` in a future release"; the startup check must catch that day and report it plainly.
- Without `--bare`, `claude -p` loads the user's hooks, skills, CLAUDE.md, MCP servers and the working directory's `.claude/settings.json` and `.mcp.json`.
- Useful flags named in the docs: `--model`, `--system-prompt` (replaces the default prompt), `--allowedTools`, `--permission-mode dontAsk`, `--permission-prompts none` (v2.1.259+), `--mcp-config`, `--max-budget-usd`, `--input-format stream-json`.
- Exit code 0 on success, non-zero on failure; a failure inside the run (such as missing login) is printed as the result on stdout.
- SIGTERM ends the run with exit 143.

## Approaches considered

1. **Run the local `claude -p` command for subscription mode, keep the API client for API mode (picked).** One new client behind the existing interfaces. Only way to use a subscription without handling login tokens.
2. **Use the Claude Agent SDK package with the subscription login.** Rejected: the SDK docs forbid third-party apps offering claude.ai login, and it would mean the app handling the login itself.
3. **Multi-provider layer (OpenAI-compatible adapter, Vercel AI SDK).** Rejected by the owner: Claude only for now.

## The design

### Settings and secrets

- Settings gain `ai: { mode: "api" | "subscription", claudeCommand: string (default "claude"), useApiKeysWhenLimited: boolean (default false) }`. Existing settings files load as `mode: "api"`.
- `Secrets.anthropicApiKey` becomes optional, but saving setup in API mode still requires at least one key. Subscription mode needs no key. Old secrets files load unchanged.

### Setup page

- A radio choice "How should the app reach Claude?": "My Claude subscription (uses the Claude Code installed on this computer)" / "Anthropic API keys (pay as you go)".
- Under subscription: the command path field (default `claude`), a "Check Claude Code" result line (found / version / not logged in / not found), and the backup checkbox (only active when API keys are saved).
- A short note under subscription: it uses the same limits as your own Claude use; when the limit is reached, jobs wait.
- API key fields stay as built in feat/multi-api-keys.

### Subscription client (new module, e.g. `src/ai/claudeCode.ts`)

Implements the same `Ai` interface (`triage`, `writeEmail`, `answerFormFields`) and the `JobSearchAi` interface, so `src/wiring.ts` picks the implementation by `settings.ai.mode` and nothing else changes.

Each call spawns one `claude -p` process:
- **Working directory:** a fixed empty folder under the app's data folder (created if missing, never anything in it), so no project `.claude/settings.json` or `.mcp.json` applies.
- **Environment:** a copy of the app's environment with `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` removed, so it always uses the machine's own login, never a key the app holds.
- **Prompt in:** the same system rules and user content as `src/ai/claude.ts` today. System rules go through `--system-prompt` (replaces Claude Code's default prompt, so CLAUDE.md-style defaults and git context do not apply). Content goes on stdin, not in arguments (size and secrecy of the profile in the process list).
- **Screenshots (triage of an image):** sent as an image block through `--input-format stream-json` on stdin. If that does not work with the installed version, triage of a screenshot fails with a clear error in subscription mode (and uses the API keys if the backup is on).
- **Output:** `--json-schema` built from the same Zod schemas (`TriageSchema`, `EmailDraftSchema`, `FormAnswersSchema`), then parsed again with Zod. Missing `structured_output` → today's `AiRefusalError` when the result says it was declined, else today's "could not be parsed" error. The `postText` overwrite rule for text triage stays.
- **Lockdown:** no tools for the three AI jobs; for web search only WebSearch and WebFetch. Permission mode `dontAsk` plus `--permission-prompts none`, an empty MCP config with strict MCP loading, and no session saved to history if the CLI allows it. The builder checks each flag against the CLI reference for the installed version.
- **Time limit:** each call is killed (SIGTERM, then SIGKILL) after a limit: 3 minutes for AI jobs, 10 minutes for a web search request.
- **One at a time:** at most one `claude -p` process runs at once (queue), so the app does not eat the subscription limit in a burst.

### Web search in subscription mode

- Same prompt and the same `JOB <url> | <company> | <title>` output lines (`SYSTEM_RULES`, `parseJobLines`).
- Run with `--output-format stream-json --verbose` and collect every URL that appears in WebSearch and WebFetch tool results. A JOB line is accepted only if its normalised URL is in that set, exactly like the `seen` map today.
- LinkedIn cannot be blocked at the tool level; the prompt forbids it and `normaliseUrl` already drops LinkedIn URLs.
- Company searches: the prompt names the company's careers domains (today's `describeRequest`), as there is no `allowed_domains` setting.
- The search budget (`maxSearchesPerDay`) counts WebSearch tool calls seen in the stream, so the daily limit still holds (it now protects the subscription limit, not money).

### Errors and limits

- Map the CLI's failures to the errors callers already understand:
  - limit reached (`rate_limit` retry events, or a result saying the usage limit is reached) → a new `SubscriptionLimitError`. `failureReason` in `src/pipeline/processJob.ts` maps it to "Claude subscription limit reached. Retry after about <time>." The job ends `failed` and the existing Retry works. The search runner treats it like any Claude error for that run.
  - not logged in / `authentication_failed` → an error with the message "Claude Code is not logged in on this computer. Run `claude` once and log in." The setup page shows it.
  - command not found → "Claude Code was not found. Install it, or set its path on the setup page."
  - timeout, crash, bad output → a plain error, not retried on another route.
- With the backup on, only `SubscriptionLimitError` moves the call to the API key pool (same rule as the key pool: only a refusal moves a call, so nothing is done twice).
- Telegram: one message when the limit is first hit, not one per job.

### Startup and setup check

- On startup and on setup save in subscription mode: run `claude --version` (finds the command, gets the version), then one tiny `claude -p` call with a fixed one-word answer to prove the login works. Report the result on the setup page and in the log. Only the setup save and a manual "Check" button run the tiny call; startup runs only `--version`, to save the limit.

### Logs and secrets

- Logs say "Claude Code" plus the error category, never the prompt, the profile, the output text or any token.
- Nothing from the CLI's stdout is written to disk except the parsed results the app already stores.

## Testing (fixtures only, no real `claude`)

- A fake `claude` script (Node file under tests/fixtures) that reads its arguments and stdin and prints canned JSON / stream-json, or fails with chosen exit codes. Tests point `claudeCommand` at it.
- Cover: each AI job returns parsed output; missing structured_output → refusal/parse errors; limit → SubscriptionLimitError and defer; backup on → API pool used only on limit; backup off → no API call ever; not logged in / not found messages; timeout kills the process; env has no API key vars; arguments never contain the profile or any secret; web search accepts only URLs from tool results and counts WebSearch calls; one process at a time; setup page radio, check line, backup checkbox; old settings and secrets files load.
- No test may start the real `claude` or touch the network.

## Calls made after the builder check (Claude's calls, owner may override)

- **One shared "limited" state.** When the subscription limit is hit, the client records "limited until T" for all callers. T is the reset time if the CLI output gives one, else 1 hour from now, capped at 6 hours. While limited, calls do not spawn `claude` at all: they throw `SubscriptionLimitError` at once (or go to the API keys when the backup is on). The first success after T clears it. Telegram is sent once per limited period (on entering it), so a second period notifies again.
- **Backup reuses the key pool as is** (`createKeyPool` over all saved keys). While limited, calls go straight to the pool, without trying the subscription first. Saved extra keys count as a backup even if the main key field is empty; the key list is simply all saved keys.
- **Queue order:** AI jobs (triage, email, form) go ahead of web search requests in the one-process queue. The builder checks the pipeline/form callers' own timeouts and makes queue waiting not count against the 3-minute call limit.
- **Models:** pass `settings.models.*` to `--model` as they are. The setup check runs the tiny call with the triage model; if the CLI rejects a model, the setup page says which model and suggests changing it in settings. Effort settings are dropped if `claude -p` has no flag for them.
- **Error matching:** all calls use `--output-format stream-json --verbose`, so `system/api_retry` categories are always seen. Classify: `rate_limit` or a result text mentioning a usage limit → limit; `authentication_failed` / `oauth_org_not_allowed` → not logged in; `billing_error` → limit (subscription out of allowance). Anything unrecognised → plain error (never the API backup). Exact texts are confirmed once during the owner's live test with the real CLI; tests use recorded samples.
- **Setup save never blocks on the check.** Settings save even when the check fails; the page shows the check result as a warning. A "Check Claude Code" button re-runs it.
- **Login type:** if the installed CLI can report how it is logged in (for example a `claude auth status` command, to verify), subscription mode refuses to run when the login is an API key, with a plain message, so the anti-goal "no API money without the checkbox" holds. If the CLI cannot report it, the setup page warns once that the app cannot tell, and the README says so.

## Left to the builder

- Exact flag spellings for the installed CLI version (check against https://code.claude.com/docs/en/cli-reference), and how to fall back if one is missing.
- How to convert the Zod schemas to JSON Schema (Zod 4 has `z.toJSONSchema`).
- Effort settings (today `low`/`medium`) have no confirmed `claude -p` flag; drop them in subscription mode if there is none.
- Queue and process management details.
- Where exactly the empty working folder lives under the app's data folder.

## Owner's to-dos (not code)

- Install Claude Code on the machine running the app and log in once with `claude`.
- Decide later whether to merge feat/multi-api-keys first (this work builds on it).
