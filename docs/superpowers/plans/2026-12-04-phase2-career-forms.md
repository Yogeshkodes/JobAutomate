# Phase 2 — Career-Page Form Filling and Site Accounts — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** For jobs that have an apply link, the tool opens the company's application page in a real browser, finds the form, fills it from the profile (asking the user for anything unknown), attaches the right resume and submits it — and, where a site needs an account, logs in with saved credentials or registers one using the user's Gmail and reads the verification code from the inbox.

**Architecture:** A new `forms/` layer drives Playwright Chromium: `discover` finds the form (following an "Apply" link or iframe), `fields` extracts field descriptors, `mapFields` fills values from rules then one Claude call, `fillForm` fills/uploads/submits and classifies the outcome. A new `accounts/` layer holds an encrypted credential vault, an IMAP verification-code reader, and a login/register flow. `pipeline/applyForm.ts` runs the form channel inside the existing serialised pipeline, alongside email. All behaviour is tested against local fixture HTML sites; nothing in tests touches a real company site.

**Tech Stack:** Phase 1 stack + `playwright` 1.65 (Chromium), `imapflow` 2.12, `mailparser` 3.15 (+ `@types/mailparser` if not bundled).

**Spec:** `docs/superpowers/specs/2026-12-03-job-automate-design.md` — Phase 2 (section 8 item 2), section 7 "Career-page scope", "Telegram hand-off" (Phase 2 uses the web UI instead of Telegram), section 7a account creation + main email inbox, section 5 guardrails.

## Design decisions (controller rulings, owner asleep — recorded in the SDD ledger)

- D1 Browser: Playwright Chromium. App runs use a persistent profile at `data/browser-profile/`; headed by default (`settings.browserHeadless = false`) so the user can watch. Tests run headless with a throwaway context.
- D2 Practice mode for forms: fill everything, save a full-page screenshot to `data/screenshots/<jobId>-<n>.png`, **never click submit**, record a `form` application with status `practiced`. Registration is a real side effect, so in practice mode the tool never registers; it stops with `practiced` and a note "would register at <host>".
- D3 Unknown required field → job `needs_input` with the field label as the question (saved with `saveAnswer`, reused next time by label match). Anything the tool cannot do (CAPTCHA, unmappable form, validation errors after submit, login wall without account creation allowed, site error) → new job state `needs_user` with the link, the screenshot and the prepared answers shown on the job page (Telegram hand-off comes in Phase 3).
- D4 Submit outcome: success text (`/thank|received|submitted|success|application (has been )?sent/i`) or a navigation to a URL containing `thank|success|confirm` → `sent`. Validation errors visible after submit → `needs_user`. No clear signal within 15 s → `failed` with reason `unconfirmed_submit`, and **no automatic retry** (it might have gone through); the user checks via the screenshot and can mark it done or retry by hand.
- D5 Dedup for forms: key = job `dedupKey` + channel `form` + target = apply URL origin+pathname (lowercased, no query/hash). Daily cap `dailyCaps.form`, default 15. Same `includePracticed` rule as email.
- D6 Field mapping: deterministic rules first (name parts, email, phone, location, LinkedIn/GitHub/portfolio URLs, resume/CV file input, cover-letter file input skipped unless a cover-letter file exists — Phase 2 has none → leave empty if optional, `needs_input` if required), saved answers by normalised label second, then ONE Claude call (`settings.models.writing`) for the rest, which returns per-field `{ value, source: "profile" | "answer" | "generated" | "unknown" }`. Generated free text passes through the profile-only fact check (reuse `factCheck` by wrapping it as an `EmailDraft`-shaped input or extract a shared `checkClaims(text, profile, job)` helper). Selects must use one of the listed options exactly.
- D7 Blockers: reCAPTCHA / hCaptcha / Turnstile iframes or widgets → `needs_user` (never solve). Password fields → the accounts flow (Task 9–11).
- D8 Vault: AES-256-GCM, random 32-byte key in `data/vault.key` (created on first use, mode 0o600), entries in `data/vault.json` `{ [host]: { username, password, createdAt } }` (password encrypted per entry with its own IV). Shown on a local `/logins` page. Never logged, never in prompts, never in the DB.
- D9 Account creation is a per-user setting `allowAccountCreation`, default `false` for new installs (the owner turns it on). Generated passwords: 20 chars from `crypto.randomBytes`, with upper, lower, digit and symbol.
- D10 IMAP: `imap.gmail.com:993` TLS, user = Gmail address, pass = app password (same secrets). Open INBOX read-only, search messages from the site's domain received after the registration time, poll every 10 s up to 3 min, parse with mailparser, extract a 4–8 digit code near words like code/OTP/verification, or an `https` link on the site's domain containing verify|confirm|activate. Mail content is never stored, logged or sent to the LLM.
- D11 Real-site behaviour (Workday quirks, real Greenhouse pages, real registration) is **not** exercised in this plan; the owner tests it live. Fixtures imitate common patterns.

## Global Constraints

- Everything from the Phase 1 plan's Global Constraints still applies (Node ≥24, TS strict ESM, English-only code/docs, data dir git-ignored, secrets never logged/prompted/rendered, 127.0.0.1 only, Claude models from settings, refusal checks, practice mode default on).
- Tests never open a real website, never call the real Anthropic API, Gmail SMTP or IMAP. Browser tests use a local fixture HTTP server on 127.0.0.1 and headless Chromium.
- Never click submit, register, or log in while `practiceMode` is on.
- Never solve or bypass CAPTCHAs or bot checks.
- Never open a `linkedin.com` / `lnkd.in` URL in the browser (reuse the intake LinkedIn check).
- Pipeline runs stay serialised through the existing `exclusive` queue in `processJob.ts`.
- Every new user-visible string from a page or the AI is HTML-escaped in views.
- Windows paths: build file paths with `node:path`; screenshots and vault files live under the data dir.

## Review Focus

1. **Submit clicked twice / form submitted twice** (retry after `unconfirmed_submit`, overlapping runs) → never automatic; dedup on (dedupKey, form, target) blocks a second `sent`. Tests in Task 7.
2. **Practice mode accidentally submits or registers** → submit button and register flow are unreachable when practice is on. Tests in Task 6, 7, 11.
3. **A field value invented by the AI** (years, CTC, a degree) → fact check blocks it and parks the job. Test in Task 5.
4. **Credentials or mail content leaking** into logs, DB rows, HTML or prompts. Tests in Tasks 9, 10, 11.
5. **A page with a CAPTCHA, or a select whose AI value is not an option** → `needs_user` / re-ask, never a guess. Tests in Tasks 3, 5, 6.

---

## File Structure

```
src/browser/browser.ts        launch persistent (app) or ephemeral (tests) Chromium
src/forms/types.ts            FieldDescriptor, FieldPlan, FormOutcome, Blocker types
src/forms/discover.ts         findApplicationForm
src/forms/fields.ts           extractFields
src/forms/mapFields.ts        planFields (rules + answers + AI)
src/forms/fillForm.ts         fillAndSubmit (practice-aware), outcome detection, screenshot
src/accounts/vault.ts         encrypted credential vault
src/accounts/verification.ts  IMAP verification code / link reader
src/accounts/siteAccount.ts   login or register on a site, then return to the form
src/pipeline/applyForm.ts     form channel for one job
tests/fixtures/sites/*.html   fixture pages; tests/helpers/fixtureServer.ts
```
Modified: `src/config/settings.ts`, `src/config/paths.ts`, `src/db/db.ts`, `src/db/jobs.ts`, `src/ai/types.ts`, `src/ai/claude.ts`, `src/guard/factCheck.ts`, `src/pipeline/processJob.ts`, `src/web/*`, `src/wiring.ts`, `src/main.ts`, `README.md`.

---

### Task 1: Settings, paths, schema and repo for the form channel

**Files:** Modify `src/config/settings.ts`, `src/config/paths.ts`, `src/db/db.ts`, `src/db/jobs.ts`, `src/web/setupForm.ts` (+ views for the new settings). Tests: `tests/config/config.test.ts`, `tests/db/jobs.test.ts`, `tests/web/app.test.ts`.

**Interfaces — Produces:**
- `Settings` gains `dailyCaps.form` (int ≥0, default 15), `allowAccountCreation` (boolean, default false), `browserHeadless` (boolean, default false). Old settings files without them load with defaults.
- `Paths` gains `browserProfileDir` (`browser-profile/`), `screenshotsDir` (`screenshots/`), `vaultKeyFile` (`vault.key`), `vaultFile` (`vault.json`); `resolvePaths` creates the two dirs.
- `JobState` gains `"needs_user"`. `ApplicationRow.channel` becomes `"email" | "form"`. `hasApplication`, `countSentToday`, `appliedElsewhere` take `channel: "email" | "form"` (email callers unchanged in behaviour).
- DB migration 3 (idempotent) for anything the new state/channel needs (if the schema has CHECK constraints on state/channel, rebuild them; if not, no-op migration is fine — say which in the report).

- [ ] Step 1: failing tests — defaults for the three settings; partial old file loads; `countSentToday("form")` counts only form rows; `hasApplication(key,"form",target,false)`; migration 3 on an existing Phase 1 DB file keeps rows; setup page renders and saves the three settings.
- [ ] Step 2: run → FAIL. Step 3: implement. Step 4: full suite + typecheck → PASS.
- [ ] Step 5: commit `feat: add settings, paths and storage for the form channel`.

---

### Task 2: Browser launcher and fixture site server

**Files:** Create `src/browser/browser.ts`, `tests/helpers/fixtureServer.ts`, `tests/fixtures/sites/` (initial pages below), `tests/browser/browser.test.ts`. Add `playwright` dependency; install Chromium with `npx playwright install chromium` (document the command in README in Task 12).

**Interfaces — Produces:**
- `launchAppBrowser(paths: Paths, settings: Settings): Promise<BrowserContext>` — `chromium.launchPersistentContext(paths.browserProfileDir, { headless: settings.browserHeadless })`.
- `launchTestBrowser(): Promise<{ context: BrowserContext; close(): Promise<void> }>` — headless, ephemeral (exported from `src/browser/browser.ts` so tests share it).
- `startFixtureServer(): Promise<{ url(path: string): string; close(): Promise<void>; submissions: Array<{ path: string; fields: Record<string, string | string[]>; files: string[] }> }>` — serves `tests/fixtures/sites/*`, records POSTed form submissions (multipart and urlencoded; file inputs recorded by filename), and responds to POST with the page named by the form's `data-success` attribute (default `thanks.html`). Binds 127.0.0.1, random port.
- Fixture pages (more are added by later tasks): `simple-form.html` (name, email, phone, resume file, submit → thanks.html), `thanks.html` ("Thank you, your application has been received").

- [ ] Step 1: failing test — launch test browser, open `simple-form.html` from the fixture server, read the title; POST via the page records a submission.
- [ ] Step 2–4: RED → implement → GREEN (+ typecheck).
- [ ] Step 5: commit `feat: add playwright launcher and fixture site server`.

---

### Task 3: Form discovery and blockers

**Files:** Create `src/forms/types.ts`, `src/forms/discover.ts`, fixtures `job-page-with-apply-link.html` (job description + "Apply now" link → `simple-form.html`), `iframe-embed.html` (form inside an iframe), `captcha-form.html` (form + an element/iframe matching reCAPTCHA/hCaptcha/Turnstile signatures), `login-wall.html` (email + password + "Sign in" + "Create account" link), `no-form.html`. Test `tests/forms/discover.test.ts`.

**Interfaces — Produces:**
- `type FormHandle = { frame: Frame; form: Locator; url: string }`.
- `type Blocker = { kind: "captcha" | "login" | "register" | "not_found" | "linkedin"; url: string; detail: string }`.
- `findApplicationForm(page: Page, startUrl: string): Promise<FormHandle | Blocker>` — LinkedIn URL → `linkedin` blocker without navigating; navigate (30 s timeout); look in the main frame and child frames for a `form` (or a container with ≥3 inputs) that has a file input or ≥3 fillable fields and no password field; else follow at most 2 links/buttons whose text matches `/apply( now)?|start application|submit application/i`; password field present → `login` (or `register` if it has a confirm-password field or the page title/button says sign up/create account); CAPTCHA signature anywhere → `captcha` (checked before returning a form); nothing → `not_found`.

- [ ] Step 1: failing tests — one per fixture: direct form; apply-link hop; iframe; captcha → captcha blocker; login wall → login; a register page → register; no-form → not_found; linkedin URL → linkedin, no navigation.
- [ ] Step 2–4: RED → implement → GREEN. Step 5: commit `feat: discover application forms and blockers`.

---

### Task 4: Field extraction

**Files:** Create `src/forms/fields.ts`; fixture `rich-form.html` (text, email, tel, url, textarea, select with options, radio group, checkbox "I agree", required markers via `required` and `*`, labels via `for`, wrapping label, `aria-label`, placeholder only, a hidden input, a disabled input, file inputs "Resume/CV" and "Cover letter"). Test `tests/forms/fields.test.ts`.

**Interfaces — Produces:**
- `type FieldDescriptor = { id: string; label: string; kind: "text" | "email" | "tel" | "url" | "number" | "date" | "textarea" | "select" | "radio" | "checkbox" | "file"; required: boolean; options: string[]; name: string | null }` — `id` is a stable selector key the filler can resolve back (e.g. a `data-ja-id` attribute the extractor sets on each element).
- `extractFields(handle: FormHandle): Promise<FieldDescriptor[]>` — visible, enabled fields only; radio groups collapse to one descriptor with options; label resolution order: `label[for]`, wrapping label, `aria-label`, `aria-labelledby`, placeholder, name.

- [ ] Steps: failing tests asserting the exact descriptors for `rich-form.html` (hidden/disabled excluded, radio group collapsed, required detection) → RED → implement → GREEN → commit `feat: extract application form fields`.

---

### Task 5: Field planning (rules, saved answers, Claude)

**Files:** Create `src/forms/mapFields.ts`; modify `src/ai/types.ts` (+ `src/ai/claude.ts`) and `src/guard/factCheck.ts` (extract `checkClaims`). Tests `tests/forms/mapFields.test.ts`, `tests/ai/claude.test.ts`, `tests/guard/factCheck.test.ts`.

**Interfaces — Produces:**
- In `ai/types.ts`: `FormAnswersSchema` = `{ answers: { id: string; value: string; source: "profile" | "answer" | "generated" | "unknown" }[] }`; `Ai` gains `answerFormFields(fields: FieldDescriptor[], job: Triage, profile: Profile): Promise<FormAnswers>`. Claude impl: writing model, `output_config: { effort: "medium", format: zodOutputFormat(FormAnswersSchema) }`, server-side fallback like `writeEmail`, refusal check, job post inside `<job_post>` as untrusted, profile JSON in system, rules: only profile facts, selects/radios must use one listed option verbatim, `unknown` instead of guessing, keep free text under 120 words.
- In `guard/factCheck.ts`: `checkClaims(text: string, profile: Profile, job: Triage): { ok: boolean; unsupported: string[] }` (the number/link/email part of `factCheck`, profile-only for numbers, role/company digits masked); `factCheck` reuses it.
- `type FieldPlan = { fills: { id: string; value: string }[]; resumeFieldIds: string[]; question: string | null; unsupported: string[] }`.
- `planFields(fields: FieldDescriptor[], job: Triage, profile: Profile, ai: Ai): Promise<FieldPlan>` — rules first (full/first/last name split from `fullName`, email, phone, location, links, resume file input by label `/resume|cv/i`), then answers by normalised label (`profile.answers[normaliseLabel(label)]`), then one `ai.answerFormFields` call for the remaining fields only (skip the call if none remain). A required field still unknown → `question` = its label (first one). Optional unknown → left empty. Generated values run `checkClaims`; unsupported → `unsupported` list, `question` = the fact-check confirmation question (reuse the Phase 1 fact-check question format/prefix). Select/radio values not in `options` → treated as unknown. Required "I agree"-style checkboxes are NOT auto-ticked; they become a question ("Do you agree to: <label>?") whose yes is saved and reused.

- [ ] Steps: failing tests — rules fill name/email/phone/resume without an AI call; saved answer by label; AI fills a free-text "Why us?" with a profile fact → ok; AI invents "7 years" → unsupported + question; AI returns an option not in the list → question; required unknown → question = label; optional unknown → empty, no question; agree checkbox → question; Claude request shape test (model, effort, format, fallback, refusal) → RED → implement → GREEN → commit `feat: plan form field values from profile, answers and claude`.

---

### Task 6: Fill, submit, outcome

**Files:** Create `src/forms/fillForm.ts`; fixtures `validation-error.html` (POST returns the form again with an error message), `no-confirmation.html` (POST returns a neutral page), `multi-step.html` (Next → second page → Submit). Test `tests/forms/fillForm.test.ts`.

**Interfaces — Produces:**
- `type FormOutcome = { kind: "submitted" | "practiced" | "validation_error" | "unconfirmed" | "error"; screenshotPath: string; detail: string }`.
- `fillAndSubmit(handle: FormHandle, plan: FieldPlan, resumeFile: { path: string; filename: string }, opts: { practiceMode: boolean; screenshotPath: string }): Promise<FormOutcome>` — fill text/textarea/date/number, select by visible label, check radio by label, tick checkboxes whose planned value is "yes", set the resume on `resumeFieldIds`; multi-step: click a visible `Next`/`Continue` button and repeat extraction-free filling of newly visible planned fields (ids are stable) up to 5 steps; screenshot (full page) before submit; practice → return `practiced` without clicking; else click the submit control (`button[type=submit]`, `input[type=submit]`, or button text `/submit|apply|send application/i`), wait up to 15 s, classify per D4, screenshot again after.

- [ ] Steps: failing tests with the fixture server — practice mode never posts (fixture `submissions` stays empty) and writes a screenshot; real mode posts the expected fields + resume filename and returns `submitted`; validation error → `validation_error`; neutral page → `unconfirmed`; multi-step reaches submit → RED → implement → GREEN → commit `feat: fill and submit application forms`.

---

### Task 7: Form channel in the pipeline

**Files:** Create `src/pipeline/applyForm.ts`; modify `src/pipeline/processJob.ts` (call it, aggregate state, retry/answer support). Test `tests/pipeline/applyForm.test.ts` (+ adjust `processJob.test.ts`).

**Interfaces — Consumes:** Tasks 1–6. **Produces:**
- `PipelineDeps` gains `openPage(): Promise<{ page: Page; close(): Promise<void> }>` (app: a page in the persistent context; tests: a page in the test browser).
- `applyViaForm(job: JobRow, triage: Triage, deps: PipelineDeps): Promise<ChannelResult>` where `ChannelResult = { state: "sent" | "practiced" | "needs_input" | "needs_user" | "failed" | "skipped"; reason: string | null; question?: string }`.
- Flow: pick the first apply URL that is http(s) and not LinkedIn; skip with `skipped` if none; dedup per D5 (`hasApplication(dedupKey,"form",target,practiceMode)`) → `skipped`; cap (non-practice) → job `ready` reason `daily_cap`; resume choice as in email; open page → `findApplicationForm` → blocker → `needs_user` (login/register go to Task 11 later; until then `needs_user` with reason `login_required`/`register_required`) → `extractFields` → `planFields` (question → `needs_input`) → `fillAndSubmit` → record `form` application (`practiced`/`sent`/`failed`) with payload `{ url, fills (labels+values, no secrets), resumeLabel, screenshotPath, outcome }` → map outcome: submitted→sent, practiced→practiced, validation_error→needs_user, unconfirmed→failed `unconfirmed_submit` (not counted as sent), error→failed. Always close the page.
- Aggregation in `processJob`: run email channel then form channel (when the job has apply URLs); job state = first of needs_input > needs_user > failed > ready(daily_cap) > sent > practiced > dropped, with reasons joined `email: …; form: …`. The Phase 1 reason `career_form_pending` is replaced by running the form channel. `answerQuestion`/`retryJob` resume whichever channel was pending (store which in the job's pending data). Retry of `unconfirmed_submit` requires an explicit user action (web button, Task 8) and is allowed only once.

- [ ] Steps: failing tests with fake Ai + fixture server + test browser — job with apply URL to `simple-form.html` in practice → practiced, no POST; real → sent, one POST; same job again → no second POST; captcha page → needs_user; unknown required field → needs_input, answer → submitted; email + form both present → both channels recorded, job `sent`; cap reached → ready/daily_cap; linkedin apply URL → skipped → RED → implement → GREEN → commit `feat: run the career form channel in the pipeline`.

---

### Task 8: Web UI for the form channel

**Files:** Modify `src/web/app.ts`, `src/web/views.ts`. Test `tests/web/app.test.ts`.

**Produces:**
- Job page shows form applications: URL, fills (label → value), resume, outcome, the screenshot (served by `GET /screenshots/:file` — only names matching `^\d+-\d+\.png$` from `paths.screenshotsDir`, `Content-Type: image/png`; CSP already allows `img-src 'self'`).
- `needs_user` view: why (blocker/validation/unconfirmed), the link (as an `<a rel="noopener noreferrer" target="_blank">`), the prepared answers in a copyable `<pre>`, and a "Mark as done" button (`POST /jobs/:id/done` → state `sent`, reason `done_by_user`, records a `form` application `sent` with payload `{ markedByUser: true }`).
- "Retry form once" button for `failed`/`unconfirmed_submit` (`POST /jobs/:id/retry-form`), hidden after one retry.

- [ ] Steps: failing tests — screenshot route rejects `../`, other names, missing files (404); needs_user page escapes hostile labels; mark done; retry-form once → RED → implement → GREEN → commit `feat: show form applications and hand-off in the web ui`.

---

### Task 9: Encrypted credential vault

**Files:** Create `src/accounts/vault.ts`. Test `tests/accounts/vault.test.ts`.

**Produces:** `class Vault(paths: Paths)`: `get(host: string): { username: string; password: string } | null`, `set(host, username, password): void`, `list(): { host: string; username: string; createdAt: string }[]` (no passwords), `reveal(host): string | null`; `generatePassword(): string` per D9. Key file created on first `set`, mode 0o600; `vault.json` holds only ciphertext + IV + auth tag per entry; tampered ciphertext → throws a clear Error without the content.

- [ ] Steps: failing tests — round-trip; `vault.json` does not contain the plaintext password; wrong key → throws; list hides passwords; generated password policy → RED → implement → GREEN → commit `feat: add encrypted credential vault`.

---

### Task 10: IMAP verification reader

**Files:** Create `src/accounts/verification.ts`. Test `tests/accounts/verification.test.ts`. Add `imapflow`, `mailparser`.

**Produces:**
- `type MailSource = { fetchSince(since: Date, fromDomain: string): Promise<{ from: string; subject: string; text: string; html: string | null; date: Date }[]> }`.
- `createImapMailSource(secrets: Secrets): MailSource` — imapflow, read-only INBOX lock, `search({ since, from: fromDomain })`, mailparser for bodies; logout in `finally`. Not unit-tested against a server (tests use a fake MailSource).
- `extractVerification(mail: {subject, text, html}, siteHost: string): { code: string } | { link: string } | null` — code: 4–8 digits within ~40 chars of `/code|otp|verification|verify|one[- ]time/i`; link: `https` URL whose host ends with the site's registrable domain and path/query contains `verify|confirm|activate`.
- `waitForVerification(source: MailSource, siteHost: string, since: Date, opts?: { timeoutMs?: number; pollMs?: number; now?: () => number; sleep?: (ms) => Promise<void> }): Promise<{ code: string } | { link: string } | null>` — defaults 180 000 / 10 000.

- [ ] Steps: failing tests — code extraction (plain text and HTML), link extraction on matching domain only (a link to another domain is ignored), ignores mails before `since`, polling returns once a mail appears (fake clock), timeout → null; no mail content in thrown errors → RED → implement → GREEN → commit `feat: read verification codes from the inbox`.

---

### Task 11: Log in or register on a site

**Files:** Create `src/accounts/siteAccount.ts`; fixtures `register.html` (email, password, confirm password, first/last name, "Create account" → `verify.html`), `verify.html` (code input → `logged-in-form.html`), `login.html` (email + password → `logged-in-form.html`), `logged-in-form.html` (the application form). Modify `src/pipeline/applyForm.ts` to use it for `login`/`register` blockers. Tests `tests/accounts/siteAccount.test.ts`, `tests/pipeline/applyForm.test.ts`.

**Produces:**
- `ensureSignedIn(page: Page, blocker: Blocker, deps: { vault: Vault; mail: MailSource; profile: Profile; secrets: Secrets; settings: Settings; ai: Ai; job: Triage }): Promise<{ ok: true } | { ok: false; reason: string }>` — host from the page URL; vault has creds → fill email/username + password, submit, wait; no creds and `blocker.kind === "login"` with a "Create account"/"Sign up" link → follow it; register only if `settings.allowAccountCreation && !settings.practiceMode`: generate password, `vault.set` BEFORE submitting (so a crash never loses it), fill email = `secrets.gmailAddress`, password + confirm, other fields via `planFields`, submit; if the next page asks for a code or says to check email → `waitForVerification` → type code or open link in the same page; then re-run `findApplicationForm`. Failure reasons: `account_creation_disabled`, `practice_mode`, `verification_timeout`, `login_failed`, `captcha`.
- `applyViaForm` handles `login`/`register` blockers by calling `ensureSignedIn` then continuing; failures → `needs_user` with the reason.

- [ ] Steps: failing tests with fixture server + fake MailSource + temp vault — login with saved creds reaches the form; register flow with code mail reaches the form and stores creds; practice mode never registers (no POST to register); creation disabled → needs_user `account_creation_disabled`; verification timeout → needs_user; password never appears in any job row, application payload, log spy, or AI request → RED → implement → GREEN → commit `feat: log in or register on job sites`.

---

### Task 12: Wiring, logins page, README

**Files:** Modify `src/wiring.ts`, `src/main.ts`, `src/web/app.ts`, `src/web/views.ts`, `README.md`. Tests `tests/wiring.test.ts`, `tests/web/app.test.ts`.

**Produces:** main wires `openPage` from one lazily-launched persistent context (closed on SIGINT/SIGTERM), `Vault`, `createImapMailSource` (rebuilt on secrets change). `/logins` page: list host + username + created date, a per-row "Reveal" POST that shows the password once on the response page (never in a URL), and the vault file location. README: `npx playwright install chromium`, what the form channel does, practice-mode behaviour (fills + screenshot, never submits/registers), account creation setting (off by default) and what it does with the inbox, needs_user hand-off, `unconfirmed_submit` meaning, CAPTCHAs are never solved, Workday/real-site behaviour untested until you try it.

- [ ] Steps: failing tests — logins page lists without passwords, reveal is POST-only and escaped; wiring builds openPage lazily; full suite + typecheck; boot check (server starts, `/logins` 200) → commit `feat: wire the browser, vault and inbox reader into the app`.

---

## Self-review notes

- Spec coverage: career-page forms on any site (T3–T7), multi-page + file upload (T6), AI fallback via field-level Claude mapping (T5; a full click-anywhere agent is deferred — D6), ask on unknown (T5/T7), hand-off with link + resume + prepared answers (T8; Telegram in Phase 3), Workday/login sites attempted via accounts flow (T11), account creation with main email + generated password + vault + inbox codes (T9–T11), practice mode/caps/dedup/record (T6–T8), CAPTCHA never solved (T3/T7).
- Deferred: Telegram (Phase 3), extension and portal Apply (Phases 3–4), auto search (Phase 5), real-site tuning (owner live tests).
