# Phase 4 — Portal "Apply" Buttons (Naukri first) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a job lives on a portal with its own Apply button (Naukri first), the tool applies through the user's own logged-in browser via the Chrome extension: in `assisted` mode it fills what it can and the user clicks; in `auto` mode it clicks Apply and answers the portal's screening questions itself, within a low daily cap and human-like pacing.

**Architecture:** A new `portal` channel in the pipeline queues portal jobs; the extension (which already talks to the local app) pulls the next portal task, opens the job page in a background tab of the user's real browser, runs a per-portal adapter content script (`extension/portals/naukri.js`) that reports what it sees (apply button kind, screening questions) and performs only the actions the app tells it to. All decisions (answers, whether to click) are made by the app using the existing planner, claim checks, dedup, caps and practice mode. Nothing here ever touches LinkedIn.

**Tech Stack:** Phase 1–3 stack; Chrome MV3 `tabs` + `scripting` with host permission for the supported portal origins only.

**Spec:** `docs/superpowers/specs/2026-12-03-job-automate-design.md` — Goal 3 "Portal Apply button", section 7a "Portal Apply (Naukri and similar) has an Auto option" (assisted default for new installs, low daily cap, human-like pacing, works only while Chrome is open, README states the account risk).

## Design decisions (controller rulings — owner pre-approved all phases)

- D1 Portals in scope: `naukri.com` only in this phase (adapter interface ready for more). The extension's host permissions add exactly `https://www.naukri.com/*`. LinkedIn is never added and the adapter refuses any non-allowlisted origin.
- D2 Settings: `portalApplyMode: "off" | "assisted" | "auto"` (default `assisted`), `dailyCaps.portal` (default 20), `portalPacingSeconds` (min 45, default 90 — minimum gap between two portal applications, plus 2–8 s random delays between in-page actions).
- D3 Practice mode: the adapter may open the page and read it; it never clicks Apply, never answers, never submits. The job is recorded `practiced` with a screenshot (via `chrome.tabs.captureVisibleTab` on the background tab's window is not possible — use the adapter's DOM snapshot of the questions instead; ruling: store the extracted question list as the practice evidence).
- D4 Task protocol (extension ↔ app, token-protected, same Origin/CORS rules as `/api/intake`): `GET /api/portal/next` → `{ taskId, url, mode, step }` or 204; `POST /api/portal/report` with `{ taskId, observation }` → `{ action }` where action ∈ `click_apply | answer { fields: [{ id, value }] } | submit | stop { reason } | done`. The app is the only decision maker; the extension executes one action and reports again. Each task has a 3-minute deadline; a stale task is failed `portal_timeout` and never re-run automatically.
- D5 Naukri adapter observations: apply button kind (`apply` = Naukri apply, `company_site` = "Apply on company site" → hand the URL to the career-form channel instead, `applied` = already applied → record `sent` with `alreadyApplied: true`, `login` = not logged in → needs_user), screening questions (the chat-style questionnaire: label, type, options) extracted into the existing `FieldDescriptor` shape so `planFields` can be reused, and the final confirmation ("Applied"/"successfully applied"). Selectors are kept in one table at the top of the adapter so they can be updated when Naukri changes its page; implementers verify them against current public open-source Naukri bots (e.g. github.com/lordzohar/Naukri-autoapply-bot, updated for the 2026 redesign) and record the source in a comment — they are not exercised against the live site in this plan.
- D6 Assisted mode: the adapter fills the screening answers it can (from `planFields`, claim-checked) and stops before the final click; the user finishes in the tab; the extension reports `user_finished` when it sees the confirmation (the job becomes `sent`), or the task times out after 30 minutes → `needs_user`.
- D7 Auto mode: clicks Apply / submits only when practice is off, the daily portal cap is not reached, pacing allows, and every planned answer passed the claim check; anything unknown → `needs_input` (Telegram/web) and the task stops without submitting.
- D8 Dedup/cap: the portal channel uses `dedupKey` + channel `portal` (sent/submitting/unconfirmed block; practiced only while practice is on), its own daily cap, and the same "record before the click" (`submitting`) pattern as forms. An already-applied job on Naukri is never applied again.
- D9 README must state plainly: portal automation may break Naukri's terms and can get the account restricted; `assisted` is the default; `auto` uses a low cap and slow pacing; the browser must be open.

## Global Constraints

- All Phase 1–3 constraints remain binding.
- Tests never open a real portal. Adapter tests run against local fixture pages that imitate the Naukri structures named in the selector table (served by the existing fixture server) in headless Chromium with the content script injected as a plain script; protocol tests run against the app with fake extension requests.
- The extension never acts on a portal page unless the app hands it a task for that exact URL, and never acts on any non-allowlisted origin.
- No LinkedIn, ever.

## Review Focus

1. **Practice mode or `off` mode clicks something on Naukri** → impossible: the decision function never returns click/answer/submit then; the adapter refuses actions without a matching live task. Tests in Tasks 3, 5.
2. **Applying twice** (re-paste, extension restarted mid-task, "already applied" page) → dedup on dedupKey+portal with `submitting` before the click; stale tasks never re-run. Tests in Tasks 2, 3.
3. **A web page or another extension drives the protocol** → token + extension-origin rules as `/api/intake`. Tests in Task 2.
4. **Invented screening answers** ("years of experience", CTC) → claim check / question to the user. Tests in Task 3.
5. **Naukri changes its page** → unknown structure → `needs_user` with the link, never a guess click. Tests in Task 5.

## Tasks

### Task 1: Settings and portal channel storage
**Files:** `src/config/settings.ts`, `src/db/jobs.ts`, `src/db/db.ts`, `src/web/setupForm.ts`, `src/web/views.ts` (+ tests).
**Produces:** `Settings.portalApplyMode` ("off"|"assisted"|"auto", default "assisted"), `dailyCaps.portal` (default 20), `portalPacingSeconds` (int ≥45, default 90). `ApplicationRow.channel` adds `"portal"`; repo dedup/cap helpers accept it. Migration (idempotent) for a `portal_tasks` table: `id, job_id, url, mode, step, status (open|done|failed|timeout), created_at, deadline_at, last_action_at`. Setup page "Portal applications" section with the D9 risk text (plain, escaped) and the three settings.
- [ ] Steps: failing tests (defaults; old settings load; channel "portal" in dedup/cap; migration on a Phase 3 DB; setup page renders risk text and saves settings) → RED → implement → GREEN → commit `feat: add portal apply settings and storage`.

### Task 2: Portal task queue and protocol endpoints
**Files:** `src/portal/tasks.ts`, `src/web/portalApi.ts`, `src/web/app.ts` (mount + guard exemption like `/api/intake`) (+ tests).
**Produces:** `PortalTaskRepo` (create for a job, next open task respecting pacing, mark done/failed/timeout, expire past-deadline tasks). `GET /api/portal/next` (bearer extension token, extension origin only, 204 when none or when `portalApplyMode` is off) → `{ taskId, url, mode, step }`; `POST /api/portal/report` `{ taskId, observation }` → `{ action }` via an injected `decide(task, observation)`; unknown/closed/expired task → `{ action: { type: "stop", reason: "task_closed" } }`. Deadline 3 min per step (30 min in assisted waiting-for-user). zod schemas for observations (D5) and actions (D4). Rate limit shared with `/api/intake`.
- [ ] Steps: failing tests (auth/origin/CORS like /api/intake; 204 when off; pacing respected; expired task → stop; schema rejects junk) → RED → implement → GREEN → commit `feat: add the portal task protocol for the extension`.

### Task 3: Decision logic
**Files:** `src/portal/decide.ts` (+ tests).
**Produces:** `decidePortalAction(task, observation, deps): Promise<PortalAction>` implementing D3, D5, D6, D7, D8: practice → read-only (record `practiced` with the extracted questions as evidence on the first observation, then `done`); off → stop; `applied` → record sent (alreadyApplied), done; `company_site` → hand URL to the form channel (create/continue the job's form channel), done; `login` → needs_user `portal_login_required`, stop; questions → `planFields` (claim-checked) → unknown → needs_input + stop, else `answer` (auto) / `answer` then wait for user (assisted); `click_apply`/`submit` only in auto, not practice, under cap and pacing, after writing the `submitting` application row; confirmation → update row to sent; anything unrecognised → needs_user `portal_unknown_page`, stop.
- [ ] Steps: failing tests for every branch incl. dedup (already sent elsewhere → stop before clicking), cap reached → stop + ready/daily_cap, claim-check failure → question → RED → implement → GREEN → commit `feat: decide portal actions from page observations`.

### Task 4: Pipeline integration
**Files:** `src/pipeline/portal.ts`, `src/pipeline/processJob.ts` (+ tests).
**Produces:** a portal channel run after email and form when the job URL/apply URL is on an allowlisted portal: creates a `portal_task` (unless dedup blocks), job waits in state `ready` reason `portal_queued`; task outcomes update the job via `decide`; aggregation and retry rules mirror forms (unconfirmed never auto-retried; "Retry portal once"); questions resume the portal channel; Telegram notifier picks up outcomes through the existing hook.
- [ ] Steps: failing tests → RED → implement → GREEN → commit `feat: run the portal channel in the pipeline`.

### Task 5: Naukri adapter
**Files:** `extension/portals/naukri.js`, `extension/portals/index.js` (allowlist + dispatch), fixtures `tests/fixtures/sites/naukri-*.html` (apply, already-applied, company-site, login, questionnaire, confirmation, unknown), `tests/extension/naukri.test.ts` (headless Chromium, fixture server, script injected).
**Produces:** `observe(document)` → observation (D5) and `act(document, action)` → performs exactly one action (click apply / fill answers by field id / submit) and returns a result; a SELECTORS table at the top with a source comment (verified against current public open-source Naukri automation — cite repo + commit). Refuses to run on non-allowlisted origins. Human-like 2–8 s random delays between in-page steps (injectable for tests).
- [ ] Steps: failing tests per fixture → RED → implement → GREEN → commit `feat: add the naukri portal adapter`.

### Task 6: Extension task runner
**Files:** `extension/background.js`, `extension/options.html/js`, `extension/manifest.json` (add `tabs` + `https://www.naukri.com/*` only), `extension/lib/portalRunner.js` (+ tests for the pure runner with fake chrome APIs).
**Produces:** opt-in toggle in options ("Let JobAutomate use this browser for portal applications", default off); when on, polls `/api/portal/next` every 60 s (alarm), opens the task URL in a background tab, injects the adapter, loops observe → report → act until done/stop, closes the tab, never runs two tasks at once, stops on any error. Manifest test updated (exact permission set).
- [ ] Steps: failing tests → RED → implement → GREEN → commit `feat: let the extension run portal tasks`.

### Task 7: Web UI and Telegram
**Files:** `src/web/app.ts`, `src/web/views.ts`, `src/telegram/notifier.ts` (+ tests).
**Produces:** portal results on the job page (questions asked, answers given — no secrets —, outcome), assisted hand-off text ("Finish in the Naukri tab"), "Retry portal once", notifier outcome/hand-off messages for portal jobs.
- [ ] Steps: failing tests → RED → implement → GREEN → commit `feat: show portal applications in the web ui and telegram`.

### Task 8: Wiring and README
**Files:** `src/wiring.ts`, `src/main.ts`, `README.md`, `extension/README.md` (+ tests).
**Produces:** portal decide/task repo wired; expiry sweep for stale tasks in the existing sweep; README per D9 (risk statement first, how to enable, assisted vs auto, cap/pacing, browser must stay open).
- [ ] Steps: wiring tests → implement → full suite + typecheck + boot check → commit `feat: wire portal applications into the app`.
