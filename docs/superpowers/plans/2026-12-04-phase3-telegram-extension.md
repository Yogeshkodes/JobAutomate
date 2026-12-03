# Phase 3 — Telegram Bot and Browser Extension — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The user can share a job post from their phone (to their own Telegram bot) or from their laptop browser (one click in a Chrome extension) into the same pipeline, and the tool talks back on Telegram: it asks its questions there, sends the hand-off packet (link, resume file, prepared answers) when it cannot finish an application, reminds after 24 hours and expires after 7 days.

**Architecture:** A `telegram/` module talks to the Telegram Bot API with plain `fetch` (long polling — the app runs on a laptop behind NAT, so no webhook). A pairing code binds exactly one chat per install; every other chat is ignored. Incoming messages go through the existing intake + pipeline; pipeline state changes are pushed back as Telegram messages by a notifier. A token-protected `/api/intake` endpoint on the local server receives posts from a Manifest V3 Chrome extension that lives in `extension/` (plain JavaScript, no build step).

**Tech Stack:** Phase 1–2 stack; Telegram Bot API over HTTPS (no SDK); Chrome Extension Manifest V3.

**Spec:** `docs/superpowers/specs/2026-12-03-job-automate-design.md` — Goals 1 (user share via Telegram and extension), section 5 rule 1 (ask on Telegram), section 7 "Telegram hand-off", "Unanswered questions" (24 h reminder, 7-day expiry).

## Design decisions (controller rulings — owner pre-approved all phases)

- D1 Telegram transport: `getUpdates` long polling (timeout 30 s) from the local app; offset persisted in `data/telegram-state.json` so restarts don't replay messages. No SDK (grammY would add little); a small typed client over `fetch` with zod-validated responses. The bot token lives in `secrets.json` (optional field) and is never logged; URLs containing it are never logged or put in error messages.
- D2 Pairing and authorisation: the setup page shows a random 6-word-free pairing code (8 chars, A–Z2–9). The first chat that sends `/start <code>` becomes the bound chat (`telegramChatId` stored in secrets); every update from any other chat is ignored (no reply). The code is single-use; "Unpair" on the setup page clears the binding and makes a new code.
- D3 Telegram intake: a text message, a forwarded message, a message with a URL, or a photo (largest size; downloaded via `getFile`, ≤5 MB) becomes a job through `normaliseIntake` (LinkedIn URLs still rejected with the same friendly text) → `insertJob` → `processJob`. The bot replies with a one-message summary: company, role, fit, outcome per channel, and the local job page path.
- D4 Questions on Telegram: when a job enters `needs_input`, the notifier sends the question (with company/role) and remembers the Telegram message id → job id. The user's reply (Telegram "reply to" that message) calls `answerQuestion`. Inline buttons "Yes" / "No" are attached for fact-check confirmations, consent questions and recipient confirmations. A plain non-reply message is treated as a new post, never as an answer.
- D5 Hand-off on Telegram: when a job enters `needs_user`, the notifier sends: why, company, role, apply link, the prepared answers (labels + values, no passwords), the chosen resume file (`sendDocument`), and inline buttons "Mark as done" and (when allowed) "Retry form once". Buttons call the same functions as the web UI.
- D6 Reminders and expiry: a sweep every 15 minutes: `needs_input`/`needs_user` jobs with no reminder and older than 24 h get one reminder; older than 7 days → state `expired` (new JobState), reason `no_answer_7d`, and a final message. Answers/buttons on expired jobs reply "This job expired".
- D7 Outgoing message safety: every outgoing text is plain text (no `parse_mode`), truncated to 4,000 chars; job-post text is never echoed in full (summaries only). Telegram rate limits: one message at a time with a 1 s minimum gap; 429 `retry_after` honoured.
- D8 Extension API: `POST /api/intake` with `Authorization: Bearer <extensionToken>` (random 32-byte hex, shown on the setup page, regenerable). JSON body `{ url, title, text, selection? }` (text ≤ 50,000 chars, else 413). CORS: the endpoint answers preflight and requests only for `Origin: chrome-extension://<32 a–p chars>`; responses carry no cookies; the existing Host guard (127.0.0.1/localhost) still applies; the existing Origin/CSRF guard exempts only this route and only with a valid token. Wrong/missing token → 401 with no detail.
- D9 Extension: Manifest V3, permissions `activeTab`, `scripting`, `contextMenus`, `storage`; host permission `http://127.0.0.1/*` and `http://localhost/*` only. Popup button "Send this page to JobAutomate" and a context-menu entry "Send selection to JobAutomate". It reads the active tab's selection or `document.body.innerText` (capped at 50,000) and URL **only when the user clicks** — no background reading, no automation, no clicking on the page. Options page stores the server port and token in `chrome.storage.local`. Plain JS with JSDoc; pure helpers in `extension/lib/*.js` are unit-tested with vitest; no build step. A LinkedIn page the user is looking at may be sent (the user is reading it — spec allows sharing), but the server never fetches LinkedIn.
- D10 Notifications are best-effort: Telegram failures never fail a job; they are logged (without token) and retried on the next sweep for undelivered question/hand-off messages.

## Global Constraints

- All Phase 1 and Phase 2 constraints remain binding (see `.superpowers/sdd/2026-12-04-phase2-career-forms/global-constraints.md`).
- Tests never call the real Telegram API: the client takes an injectable `fetch`; a fake Telegram server/fetch records calls.
- The bot token, extension token, chat id pairing code and any secret never appear in logs, HTML other than the setup page fields (token shown masked except right after generation), error messages or job rows.
- Only the bound chat can create jobs, answer questions or press buttons.
- The extension never acts on a page by itself (no clicks, no form fills, no background reads).
- Pipeline runs stay serialised through the existing `exclusive` queue; Telegram handlers call the same exported pipeline functions as the web UI.

## Review Focus

1. **A stranger messages the bot** (someone guessed the bot name) → ignored, no job, no reply, no data leak. Tests in Task 3.
2. **A reply arrives for a job that moved on** (already answered in the web UI, expired, or a different question now) → no wrong answer saved; the user is told. Tests in Task 4.
3. **Extension request from a web page** (CSRF from a malicious site the user visits) → blocked by Origin + token. Tests in Task 6.
4. **Telegram down / 429 / bad token** → jobs still progress; no crash loop; token never in logs. Tests in Tasks 2 and 5.
5. **Huge or odd input** (50k+ text, 20 MB photo, sticker, voice note) → friendly reply, nothing processed. Tests in Task 3.

---

## File Structure

```
src/telegram/client.ts       typed Bot API client over fetch (getUpdates, sendMessage, sendDocument, getFile, answerCallbackQuery, editMessageReplyMarkup)
src/telegram/state.ts        offset + message→job map + pairing (data/telegram-state.json)
src/telegram/bot.ts          update loop: pairing, auth, intake, replies, callbacks
src/telegram/notifier.ts     pushes needs_input / needs_user / outcome messages; reminder + expiry sweep
src/web/api.ts               /api/intake for the extension
extension/manifest.json, popup.html, popup.js, options.html, options.js, background.js, lib/extract.js, lib/send.js
tests/telegram/*.test.ts, tests/web/api.test.ts, tests/extension/*.test.ts
```
Modified: `src/config/secrets.ts`, `src/config/paths.ts`, `src/db/db.ts`, `src/db/jobs.ts`, `src/pipeline/processJob.ts` (state-change hook), `src/web/app.ts`, `src/web/views.ts`, `src/web/setupForm.ts`, `src/wiring.ts`, `src/main.ts`, `README.md`.

---

### Task 1: Secrets, state, schema

**Files:** Modify `src/config/secrets.ts`, `src/config/paths.ts`, `src/db/db.ts`, `src/db/jobs.ts`, `src/web/setupForm.ts` + views. Tests in `tests/config`, `tests/db`, `tests/web`.

**Produces:** `Secrets` gains optional `telegramBotToken`, `telegramChatId` (number), `extensionToken` (hex string; generated on first setup save if absent). `Paths.telegramStateFile` (`telegram-state.json`). `JobState` gains `"expired"`. Migration 4 (idempotent): `jobs.reminded_at TEXT NULL`, `jobs.state_changed_at TEXT NULL` (set on every state change by `JobRepo.update` when state changes). Setup page: Telegram section (bot token password field, blank keeps; pairing code display; bound chat shown as "paired" yes/no; "Unpair" POST), Extension section (token shown once after generation, else masked; "Regenerate" POST). Existing secrets files without the new fields still load.

- [ ] Steps: failing tests (old secrets file loads; extensionToken generated once and kept; state_changed_at updates only on state change; migration on a Phase 2 DB; setup page never renders the bot token; unpair clears chat id and rotates the pairing code) → RED → implement → GREEN (+ typecheck) → commit `feat: add telegram and extension settings and job timestamps`.

### Task 2: Telegram client and state store

**Files:** Create `src/telegram/client.ts`, `src/telegram/state.ts`. Tests `tests/telegram/client.test.ts`, `tests/telegram/state.test.ts`.

**Produces:**
- `createTelegramClient(token: string, fetchImpl = fetch): TelegramClient` with `getUpdates(offset: number, timeoutSec: number, signal?: AbortSignal)`, `sendMessage(chatId, text, opts?: { replyTo?: number; buttons?: { text: string; data: string }[][] })` → `{ messageId }`, `sendDocument(chatId, filePath, filename, caption?)`, `getFile(fileId)` → `{ filePath, size }`, `downloadFile(filePath, maxBytes)` → `Uint8Array`, `answerCallbackQuery(id, text?)`, `editMessageReplyMarkup(chatId, messageId, null)`. Responses validated with zod; `ok: false` → `TelegramError { code: "unauthorized" | "rate_limited" | "bad_request" | "network"; retryAfterSec?: number }` whose message never contains the token or the request URL. Text truncated to 4,000 chars; no `parse_mode`. A send queue enforces ≥1 s between sends and honours `retry_after`.
- `TelegramState` (file-backed, atomic writes via existing `writeJsonFile`): `offset`, `pairingCode`, `messageToJob: Record<messageId, { jobId, kind: "question" | "handoff" | "summary" }>` (pruned to the last 500), `pendingDeliveries` (job ids whose question/hand-off failed to send).

- [ ] Steps: failing tests with a fake fetch — request shapes; truncation; 401 → unauthorized error without token text; 429 retry_after respected (fake clock); network error; downloadFile refuses > maxBytes; state round-trip and pruning → RED → implement → GREEN → commit `feat: add telegram bot api client and state store`.

### Task 3: Bot loop — pairing, authorisation, intake

**Files:** Create `src/telegram/bot.ts`. Test `tests/telegram/bot.test.ts`.

**Produces:** `createBot(deps: { client: TelegramClient; state: TelegramState; getSecrets(): Secrets | null; saveChatId(id: number): void; pipeline: PipelineDeps; fetchFn: FetchFn; notifier: Notifier }): { pollOnce(signal?): Promise<void>; run(signal): Promise<void> }`.
- `/start <code>` from any chat when unpaired and the code matches → bind, rotate code, reply "Paired". Wrong code → reply "Wrong code". When paired, updates from other chats are ignored silently.
- From the bound chat: text / forwarded / URL / photo → intake → job → `processJob` → summary reply (D3). Sticker, voice, video, document other than images → reply "Send the job post as text, a link or a screenshot". Photo > 5 MB or text > 50,000 → friendly reply, no job. LinkedIn URL → the existing friendly text.
- Replies to a tracked question message and callback queries are delegated to the notifier (Task 4).
- `run` loops `pollOnce` with backoff on errors (1 s → 60 s max), stops on abort, advances and persists the offset after each update is handled (an update that throws is logged without content and skipped, offset still advances).

- [ ] Steps: failing tests with fake client — pairing happy path; wrong code; stranger ignored after pairing (no reply, no job); text post → job + summary; photo → image intake; sticker → help text; oversized → refusal; offset persisted and not replayed after restart; error backoff → RED → implement → GREEN → commit `feat: add telegram bot intake with chat pairing`.

### Task 4: Notifier — questions, hand-off, buttons

**Files:** Create `src/telegram/notifier.ts`; modify `src/pipeline/processJob.ts` to call an optional `onStateChange(job: JobRow)` hook in `PipelineDeps` after every finished run (never inside the exclusive section's critical writes; errors in the hook are caught and logged). Tests `tests/telegram/notifier.test.ts`, `tests/pipeline/*`.

**Produces:** `createNotifier(deps): Notifier` with `onStateChange(job)`, `handleReply(message)`, `handleCallback(query)`, `sweep(now)` (Task 5 fills sweep).
- needs_input → question message per D4 (Yes/No buttons for fact-check, consent and recipient-confirm kinds — read `pendingKindOf`/pending data); needs_user → hand-off per D5 (sendMessage + sendDocument of the chosen resume; buttons Mark as done / Retry form once when `retryFormOnce` is allowed); sent/practiced/dropped/failed → short outcome message only for jobs that came from Telegram or were waiting on Telegram.
- `handleReply`: the replied-to message must map to a job whose CURRENT pending question is the same question the message asked (store the question text/hash with the mapping); otherwise reply "That question is no longer open" and do nothing. Expired → "This job expired".
- Callbacks: data format `a:<jobId>:<yes|no|done|retryform>:<nonce>`; nonce checked against the mapping; only the bound chat; after handling, remove the buttons (`editMessageReplyMarkup`) and `answerCallbackQuery`.
- Delivery failures go to `pendingDeliveries` (D10).

- [ ] Steps: failing tests — question sent once per needs_input entry (not on every re-run with the same question); reply answers the job (answerQuestion called with text); stale reply refused; Yes button on fact-check → affirmative answer; hand-off sends document + buttons; Mark as done via button; Retry form once via button respects the once-limit; stranger callback ignored; Telegram failure queued for redelivery and the job unaffected → RED → implement → GREEN → commit `feat: ask questions and hand off applications on telegram`.

### Task 5: Reminders and expiry

**Files:** Modify `src/telegram/notifier.ts`, `src/db/jobs.ts` (query helpers), `src/pipeline/processJob.ts` (an `expireJob(jobId, deps)` that sets `expired` inside the exclusive queue). Tests.

**Produces:** `notifier.sweep(now)`: redeliver `pendingDeliveries`; one reminder for `needs_input`/`needs_user` jobs whose `state_changed_at` is > 24 h ago and `reminded_at` is null (sets `reminded_at`); `expired` for those > 7 days (reason `no_answer_7d`, final message). Web UI shows `expired` jobs and refuses answers/buttons on them. Sweep runs every 15 minutes (wired in Task 8) and works without Telegram configured (expiry still happens; reminders skipped).

- [ ] Steps: failing tests with a fake clock — reminder once at 24 h; no reminder twice; expiry at 7 d; answer after expiry refused (web and Telegram); sweep without Telegram expires but sends nothing → RED → implement → GREEN → commit `feat: remind after a day and expire unanswered jobs after a week`.

### Task 6: Extension intake API

**Files:** Create `src/web/api.ts`; modify `src/web/app.ts` (mount, guard exemption). Test `tests/web/api.test.ts`.

**Produces:** `POST /api/intake` + `OPTIONS /api/intake` per D8: bearer token compared in constant time; JSON validated with zod (`url` http(s) or empty, `title` ≤ 500, `text` ≤ 50,000, `selection` ≤ 50,000); builds intake text as `selection || text` plus the URL line; LinkedIn handled by sending the page text the user is looking at (no fetch); creates the job and runs `processJob` (respond `202 { jobId, path }` immediately after insert; processing continues in the queue). CORS headers only for `chrome-extension://` origins; no `Access-Control-Allow-Credentials`. Rate limit: 30 requests/minute per token (429).

- [ ] Steps: failing tests — valid token from extension origin → 202 + job; missing/wrong token → 401; web-page origin (`https://evil.example`) with a valid token → 403; preflight from extension origin → allowed headers; preflight from web origin → no CORS headers; body too large → 413; rate limit → 429; Host guard still enforced → RED → implement → GREEN → commit `feat: accept job posts from the browser extension`.

### Task 7: Chrome extension

**Files:** Create `extension/manifest.json`, `extension/popup.html`, `extension/popup.js`, `extension/options.html`, `extension/options.js`, `extension/background.js`, `extension/lib/extract.js`, `extension/lib/send.js`, `extension/README.md`. Tests `tests/extension/extract.test.ts`, `tests/extension/send.test.ts` (import the plain JS modules).

**Produces:** per D9. `lib/extract.js`: `extractPage({ selection, bodyText, title, url })` → `{ url, title, text, selection }` with whitespace collapsed and caps applied. `lib/send.js`: `sendToApp({ port, token, payload, fetchImpl })` → `{ ok, jobPath?, error? }` with friendly errors (app not running, wrong token, too large). Popup: one button, shows result and an "Open job" link to `http://127.0.0.1:<port><path>`. Context menu on selection. Options page: port (default 4477) + token. Manifest validated by a test (MV3, exact permission set, no `<all_urls>` host permission, CSP default).

- [ ] Steps: failing tests for extract/send/manifest → RED → implement (+ the HTML/JS shells) → GREEN → commit `feat: add a chrome extension to send job posts`.

### Task 8: Wiring and README

**Files:** Modify `src/wiring.ts`, `src/main.ts`, `README.md`. Tests `tests/wiring.test.ts`.

**Produces:** main starts the bot loop when a bot token exists (restarts it on secrets change; stops on shutdown via AbortController), the notifier hook on PipelineDeps, the 15-minute sweep (also without Telegram). README: create a bot with @BotFather (verify the current steps on Telegram's official docs), paste the token, send `/start <code>`; what the bot does; load the extension unpacked (`chrome://extensions` → Developer mode → Load unpacked → `extension/`), paste the token from the setup page; privacy notes (the extension reads a page only when you click; the bot only listens to your chat).

- [ ] Steps: failing wiring tests (bot not started without token; started with; restarted on token change; sweep scheduled) → implement → full suite + typecheck + boot check (no real Telegram: token absent) → commit `feat: wire telegram and the extension into the app`.

---

## Self-review notes

- Spec coverage: Telegram share (T3), extension share (T6–T7), questions on Telegram (T4), hand-off packet with links + resume + answers (T4), 24 h reminder / 7-day expiry (T5), only the owner's chat (T3), safety of tokens (T1–T2, T6).
- Deferred: portal Apply automation (Phase 4), auto search (Phase 5).
