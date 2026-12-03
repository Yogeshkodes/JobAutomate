# Phase 1 — Profile, AI Triage and Email Apply — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local app where a user sets up their profile, resumes, Claude API key and Gmail once, pastes a job post (text, URL or screenshot), and the tool extracts the job, scores fit, picks a resume, writes a tailored email and sends it from the user's Gmail — with dedup, daily caps, a fact check, practice mode and a full record.

**Architecture:** One Node process (`src/main.ts`) runs a Hono web server on `127.0.0.1` that serves the setup wizard, the intake page, the record page and the "needs input" page. A pipeline (`src/pipeline/processJob.ts`) moves each job through states, calling an `Ai` interface (Claude via `@anthropic-ai/sdk`), a deterministic fact check, and an `EmailSender` (nodemailer over Gmail SMTP). All state lives in a per-install data folder (SQLite + JSON files + resume files), git-ignored.

**Tech Stack:** Node 24 (built-in `node:sqlite`), TypeScript 7 strict ESM, pnpm, Vitest 5, Zod 4, `@anthropic-ai/sdk` 1.x, Hono 4 + `@hono/node-server` 2, nodemailer 10.

**Spec:** `docs/superpowers/specs/2026-12-03-job-automate-design.md` (Phase 1 of section 8). Later phases (career forms, Telegram, extension, portal apply, auto search) get their own plans.

## Global Constraints

- Node `>=24`; TypeScript `strict: true`, `"module": "nodenext"`, ESM (`"type": "module"`). Use `import.meta.url`, never `__dirname`.
- All code, comments, logs, docs and commit messages in English.
- Self-hosted, one user per install. Nothing user-specific is hardcoded. All user data lives in the data dir: `JOBAUTOMATE_DATA_DIR` env var, default `<repo>/data` (already in `.gitignore`).
- Secrets (Anthropic API key, Gmail app password) never appear in logs, error messages shown in the UI, the database, or any LLM prompt.
- Email: Gmail only, one address per user, Gmail SMTP (`smtp.gmail.com`, port 465, secure) with a Google app password.
- Models (exact IDs): triage `claude-haiku-5-5`, writing `claude-opus-5-5`. Both stored in settings so a user can change them.
- Writing calls on `claude-opus-5-5` send the server-side refusal fallback: beta `server-side-fallback-2026-07-01`, `fallbacks: "default"`. Every call checks `stop_reason === "refusal"` before reading content.
- Defaults for new installs: `practiceMode: true`, `fitThreshold: 60` (0–100), `dailyCaps.email: 20`.
- Never send an email to an address that does not appear verbatim (case-insensitive) in the job's source text.
- Never fetch a `linkedin.com` URL. Ask for text or a screenshot instead.
- Generated text may only use facts from the profile or the job text (deterministic check in Task 5).
- Server binds to `127.0.0.1` only, default port `4477` (`JOBAUTOMATE_PORT` overrides).
- Commits: per project rules, each commit needs the owner's go-ahead; the executor asks once at the start whether per-task commits are approved.

## Review Focus

1. **Same post submitted twice** (re-pasted, extra whitespace, different case) → second submission is recognised as the same job; no second email. Test in Task 2 and Task 8.
2. **AI returns a contact email that is not in the post** → that address is dropped; if none remain, the email channel is skipped with reason `no_valid_recipient`. Test in Task 6.
3. **Wrong Gmail app password / SMTP failure** → job state `failed` with a readable reason that contains no secret, the send does not count toward the daily cap, and the job can be retried from the record page. Test in Task 7 and Task 8.
4. **Post with no email and no apply URL** → job is triaged and recorded with reason `no_apply_path`; nothing crashes. Test in Task 8.
5. **Bare LinkedIn URL pasted** → intake rejects it with a message asking for the post text or a screenshot; no network call. Test in Task 3.

---

## File Structure

```
package.json, tsconfig.json, vitest.config.ts, .env.example, README.md
src/
  main.ts                    wires everything, starts server
  config/paths.ts            data dir resolution and sub-paths
  config/secrets.ts          Secrets schema + load/save (data/secrets.json)
  config/settings.ts         Settings schema + defaults + load/save
  profile/schema.ts          Profile zod schema and type
  profile/store.ts           load/save profile, resume file storage, saveAnswer
  db/db.ts                   open SQLite, run migrations
  db/jobs.ts                 JobRepo: jobs + applications tables, dedup, caps
  intake/intake.ts           normalise text / URL / screenshot into JobInput
  intake/fetchPage.ts        fetch a public URL and reduce HTML to text
  ai/types.ts                Ai interface + zod schemas for Triage and EmailDraft
  ai/claude.ts               createClaudeAi(client, settings): Ai
  guard/factCheck.ts         deterministic fact check
  apply/emailSender.ts       EmailSender interface + nodemailer Gmail impl
  pipeline/processJob.ts     state machine for one job
  web/app.ts                 Hono app factory (routes)
  web/views.ts               small HTML render helpers (no framework)
tests/  (mirrors src/, one *.test.ts per module)
```

---

### Task 1: Project scaffold, paths, secrets, settings, profile

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.env.example`
- Create: `src/config/paths.ts`, `src/config/secrets.ts`, `src/config/settings.ts`, `src/profile/schema.ts`, `src/profile/store.ts`
- Test: `tests/config/config.test.ts`, `tests/profile/store.test.ts`

**Interfaces:**
- Produces:
  - `resolvePaths(dataDir?: string): Paths` where `Paths = { dataDir, dbFile, secretsFile, settingsFile, profileFile, resumesDir }` (files: `jobautomate.sqlite`, `secrets.json`, `settings.json`, `profile.json`, dir `resumes/`). Creates `dataDir` and `resumesDir` if missing.
  - `SecretsSchema` / `type Secrets = { anthropicApiKey: string; gmailAddress: string; gmailAppPassword: string }`; `loadSecrets(p: Paths): Secrets | null`; `saveSecrets(p: Paths, s: Secrets): void`.
  - `SettingsSchema` / `type Settings = { practiceMode: boolean; fitThreshold: number; dailyCaps: { email: number }; models: { triage: string; writing: string } }`; `DEFAULT_SETTINGS`; `loadSettings(p): Settings` (returns defaults when file missing, merges partial files over defaults); `saveSettings(p, s): void`.
  - `ProfileSchema` / `type Profile`:
    `{ fullName, email, phone, location, links: { linkedin?, github?, portfolio? }, summary, education: { degree, field, institution, startYear, endYear, score? }[], experience: { company, title, start, end?, highlights: string[] }[], skills: string[], answers: Record<string, string>, resumes: { id, label, fileName }[] }`
  - `loadProfile(p): Profile | null`; `saveProfile(p, profile): void`; `addResume(p, label: string, fileName: string, bytes: Uint8Array): Profile` (stores file as `resumes/<id>-<sanitised fileName>`, id = `crypto.randomUUID()`); `resumePath(p, resumeId): string`; `saveAnswer(p, question: string, answer: string): Profile` (key = question lowercased and trimmed).

- [ ] **Step 1: Scaffold.** `package.json` with `"type": "module"`, `"engines": {"node": ">=24"}`, scripts `dev` (`tsx watch src/main.ts`), `start` (`tsx src/main.ts`), `test` (`vitest run`), `typecheck` (`tsc --noEmit`). Dependencies: `@anthropic-ai/sdk`, `zod`, `hono`, `@hono/node-server`, `nodemailer`. Dev: `typescript`, `tsx`, `vitest`, `@types/node`, `@types/nodemailer`. `.env.example` lists `JOBAUTOMATE_DATA_DIR=` and `JOBAUTOMATE_PORT=4477` only (no secrets). Run `pnpm install`.

- [ ] **Step 2: Write failing tests** (each test uses a fresh `fs.mkdtempSync` dir):

```ts
test("loadSettings returns defaults when file missing", () => {
  expect(loadSettings(resolvePaths(tmp))).toEqual({
    practiceMode: true, fitThreshold: 60, dailyCaps: { email: 20 },
    models: { triage: "claude-haiku-5-5", writing: "claude-opus-5-5" },
  });
});
test("loadSettings merges a partial file over defaults", () => {
  fs.writeFileSync(p.settingsFile, JSON.stringify({ practiceMode: false }));
  expect(loadSettings(p).practiceMode).toBe(false);
  expect(loadSettings(p).dailyCaps.email).toBe(20);
});
test("secrets round-trip and loadSecrets is null when missing", () => { ... });
test("saveSecrets rejects an invalid gmail address", () => {
  expect(() => saveSecrets(p, { ...valid, gmailAddress: "not-an-email" })).toThrow();
});
test("addResume stores the file and lists it on the profile", () => {
  const prof = addResume(p, "Frontend", "my cv.pdf", new Uint8Array([1, 2]));
  expect(prof.resumes).toHaveLength(1);
  expect(fs.readFileSync(resumePath(p, prof.resumes[0].id))).toEqual(Buffer.from([1, 2]));
});
test("saveAnswer stores under a normalised key", () => {
  expect(saveAnswer(p, "  Notice Period ", "30 days").answers["notice period"]).toBe("30 days");
});
```

- [ ] **Step 3: Run** `pnpm vitest run tests/config tests/profile` → FAIL (modules missing).
- [ ] **Step 4: Implement** the five modules. JSON files written with `fs.writeFileSync` (`secrets.json` with mode `0o600`). Every load parses through the zod schema; a corrupt file throws an `Error` naming the file but not its contents.
- [ ] **Step 5: Run** the same tests and `pnpm typecheck` → PASS, no type errors.
- [ ] **Step 6: Commit** `feat: scaffold project with config, secrets, settings and profile store`.

---

### Task 2: Database, job repo, dedup and caps

**Files:**
- Create: `src/db/db.ts`, `src/db/jobs.ts`
- Test: `tests/db/jobs.test.ts`

**Interfaces:**
- Consumes: `Paths` (Task 1).
- Produces:
  - `openDb(file: string): DatabaseSync` — runs migrations idempotently.
  - `type JobState = "new" | "dropped" | "needs_input" | "ready" | "sent" | "practiced" | "failed"`.
  - `type JobRow = { id: number; sourceKind: "text" | "url" | "image"; sourceText: string; sourceUrl: string | null; dedupKey: string | null; state: JobState; reason: string | null; triageJson: string | null; pendingQuestion: string | null; createdAt: string; updatedAt: string }`.
  - `type ApplicationRow = { id: number; jobId: number; channel: "email"; target: string; status: "sent" | "practiced" | "failed"; payloadJson: string; error: string | null; createdAt: string }`.
  - `class JobRepo(db)`: `insertJob(input: { sourceKind; sourceText; sourceUrl: string | null }): JobRow`, `get(id): JobRow | null`, `list(limit = 200): JobRow[]` (newest first), `update(id, patch: Partial<Pick<JobRow, "state" | "reason" | "triageJson" | "pendingQuestion" | "dedupKey">>): JobRow`, `findByDedupKey(key: string, excludeId: number): JobRow | null`, `recordApplication(a: Omit<ApplicationRow, "id" | "createdAt">): ApplicationRow`, `hasApplication(dedupKey: string, channel: "email", target: string): boolean` (true only for status `sent` or `practiced`), `countSentToday(channel: "email", now: Date): number` (status `sent` only, local calendar day), `applicationsFor(jobId): ApplicationRow[]`.
  - `makeDedupKey(company: string, role: string): string` — lowercase, collapse whitespace, strip punctuation, then `${company}|${role}`.

- [ ] **Step 1: Write failing tests** (`openDb(":memory:")`):

```ts
test("makeDedupKey ignores case, spacing and punctuation", () => {
  expect(makeDedupKey(" Acme Corp. ", "Senior  React Developer"))
    .toBe(makeDedupKey("acme corp", "senior react developer"));
});
test("hasApplication is true after a sent email, false for a failed one", () => { ... });
test("countSentToday counts only today's sent emails", () => { ... });
test("findByDedupKey finds an earlier job but not the job itself", () => { ... });
test("openDb is idempotent on an existing file", () => { /* open twice on a temp file */ });
```

- [ ] **Step 2: Run** `pnpm vitest run tests/db` → FAIL.
- [ ] **Step 3: Implement.** Tables `jobs`, `applications`, `schema_version`; index on `jobs(dedup_key)` and `applications(job_id)`. Timestamps ISO strings. Map snake_case columns to the camelCase row types in the repo.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: add sqlite job repo with dedup and daily caps`.

---

### Task 3: Intake (text, URL, screenshot)

**Files:**
- Create: `src/intake/intake.ts`, `src/intake/fetchPage.ts`
- Test: `tests/intake/intake.test.ts`

**Interfaces:**
- Produces:
  - `type JobInput = { kind: "text"; text: string; url: string | null } | { kind: "image"; mediaType: "image/png" | "image/jpeg" | "image/webp"; base64: string; note: string }`.
  - `class IntakeError extends Error { code: "linkedin_url" | "empty" | "fetch_failed" | "unsupported_image" }`.
  - `type FetchFn = (url: string) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>` (matches global `fetch`).
  - `htmlToText(html: string): string` — drop `script`/`style`/`noscript`, strip tags, decode common entities, collapse whitespace.
  - `normaliseIntake(raw: { text?: string; image?: { mediaType: string; bytes: Uint8Array } }, fetchFn: FetchFn): Promise<JobInput>`.

- [ ] **Step 1: Write failing tests:**

```ts
test("plain text becomes a text input", async () => {
  expect(await normaliseIntake({ text: "  Hiring React dev, mail hr@x.com " }, failFetch))
    .toEqual({ kind: "text", text: "Hiring React dev, mail hr@x.com", url: null });
});
test("a bare LinkedIn URL is rejected without fetching", async () => {
  const fetchFn = vi.fn();
  await expect(normaliseIntake({ text: "https://www.linkedin.com/posts/abc" }, fetchFn))
    .rejects.toMatchObject({ code: "linkedin_url" });
  expect(fetchFn).not.toHaveBeenCalled();
});
test("text that contains a LinkedIn URL plus the post body is accepted as text", ...);
test("a bare non-LinkedIn URL is fetched and reduced to text", async () => {
  const input = await normaliseIntake({ text: "https://jobs.example.com/1" },
    async () => ({ ok: true, status: 200, text: async () => "<h1>React Dev</h1><script>x</script>" }));
  expect(input).toEqual({ kind: "text", text: "React Dev", url: "https://jobs.example.com/1" });
});
test("fetch failure gives fetch_failed", ...);
test("empty input gives empty", ...);
test("image with unsupported type gives unsupported_image", ...);
```

- [ ] **Step 2: Run** `pnpm vitest run tests/intake` → FAIL.
- [ ] **Step 3: Implement.** "Bare URL" = trimmed text is a single `http(s)://` token. LinkedIn check = hostname is `linkedin.com` or ends with `.linkedin.com`. Fetch with a 15 s `AbortSignal.timeout`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: add job intake for text, urls and screenshots`.

---

### Task 4: Claude AI — triage and email writing

**Files:**
- Create: `src/ai/types.ts`, `src/ai/claude.ts`
- Test: `tests/ai/claude.test.ts`

**Interfaces:**
- Consumes: `Profile`, `Settings` (Task 1), `JobInput` (Task 3).
- Produces (in `types.ts`):
  - `TriageSchema` / `type Triage = { company: string; role: string; location: string | null; isRemote: boolean; contactEmails: string[]; applyUrls: string[]; requirements: string[]; fitScore: number; fitReason: string; resumeId: string | null; postText: string }` (`postText` = the job text as read; for screenshots, the transcribed text).
  - `EmailDraftSchema` / `type EmailDraft = { subject: string; body: string; factsUsed: string[]; unknownQuestion: string | null }` (`factsUsed` = verbatim snippets from profile/job the email relies on; `unknownQuestion` = set when the post asks for something the profile cannot answer, e.g. "current CTC" missing).
  - `interface Ai { triage(input: JobInput, profile: Profile): Promise<Triage>; writeEmail(job: Triage, profile: Profile, resumeLabel: string): Promise<EmailDraft> }`.
  - `class AiRefusalError extends Error {}`.
  - `createClaudeAi(client: Anthropic, settings: Settings): Ai`.

- [ ] **Step 1: Write failing tests** with a stub client (`{ messages: { parse: vi.fn() }, beta: { messages: { parse: vi.fn() } } }` cast to `Anthropic`):

```ts
test("triage uses the triage model with low effort and a structured output format", async () => {
  await ai.triage({ kind: "text", text: "post", url: null }, profile);
  const req = stub.messages.parse.mock.calls[0][0];
  expect(req.model).toBe("claude-haiku-5-5");
  expect(req.output_config.effort).toBe("low");
  expect(req.output_config.format).toBeDefined();
});
test("triage sends a screenshot as a base64 image block", ...);
test("triage prompt contains profile facts but no secrets", () => {
  // assert JSON.stringify(req) has profile.fullName and not "sk-ant" / app password
});
test("writeEmail uses the writing model with the server-side fallback", async () => {
  const req = stub.beta.messages.parse.mock.calls[0][0];
  expect(req.model).toBe("claude-opus-5-5");
  expect(req.betas).toContain("server-side-fallback-2026-07-01");
  expect(req.fallbacks).toBe("default");
});
test("a refusal stop_reason throws AiRefusalError", ...);
test("a null parsed_output throws an Error", ...);
```

- [ ] **Step 2: Run** `pnpm vitest run tests/ai` → FAIL.
- [ ] **Step 3: Implement.** Triage: `client.messages.parse({ model: settings.models.triage, max_tokens: 4000, output_config: { effort: "low", format: zodOutputFormat(TriageSchema) }, system, messages })`. Writing: `client.beta.messages.parse({ model: settings.models.writing, max_tokens: 8000, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default", output_config: { effort: "medium", format: zodOutputFormat(EmailDraftSchema) }, ... })` (if the installed SDK lacks `beta.messages.parse`, use `beta.messages.create` with the same `output_config` and parse the text block with `EmailDraftSchema`). Profile goes in the system prompt as JSON (cache-friendly, stable first). Prompt rules to include: triage — score 0–100 against skills/experience, pick `resumeId` from `profile.resumes` by label fit, copy emails/URLs exactly as written; writing — under 180 words, professional Indian-English tone, name the role and company, mention the attached resume, sign with `fullName`, `phone`, `email`, use only facts present in the profile or post, never invent numbers, put every fact relied on into `factsUsed` verbatim, set `unknownQuestion` instead of guessing.
- [ ] **Step 4: Run** → PASS; `pnpm typecheck` → clean.
- [ ] **Step 5: Commit** `feat: add claude triage and email writing`.

---

### Task 5: Deterministic fact check

**Files:**
- Create: `src/guard/factCheck.ts`
- Test: `tests/guard/factCheck.test.ts`

**Interfaces:**
- Consumes: `Profile`, `EmailDraft`, `Triage`.
- Produces: `factCheck(draft: EmailDraft, profile: Profile, job: Triage): { ok: boolean; unsupported: string[] }`.

Rules: build a corpus = normalised (lowercase, collapsed whitespace) `JSON.stringify(profile)` + `job.postText`. Unsupported if (a) any `factsUsed` snippet is not a substring of the corpus, (b) any number token in `subject`+`body` (regex `\d+(?:[.,]\d+)*`) is not in the corpus, (c) any email address or URL in the body is not in the corpus.

- [ ] **Step 1: Write failing tests:**

```ts
test("passes when every number and fact comes from the profile", ...);
test("flags a CTC figure that is not in the profile", () => {
  const r = factCheck({ ...draft, body: "My expected CTC is 18 LPA." }, profileWith12Lpa, job);
  expect(r.ok).toBe(false);
  expect(r.unsupported).toContain("18");
});
test("flags a factsUsed snippet that is not in the profile", ...);
test("allows numbers that appear in the job post (e.g. '3+ years' asked)", ...);
test("flags an email address not in profile or post", ...);
```

- [ ] **Step 2: Run** `pnpm vitest run tests/guard` → FAIL.
- [ ] **Step 3: Implement** `factCheck`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: add deterministic fact check for generated text`.

---

### Task 6: Recipient validation

**Files:**
- Modify: `src/guard/factCheck.ts` (add export)
- Test: `tests/guard/recipients.test.ts`

**Interfaces:**
- Produces: `validRecipients(job: Triage, sourceText: string): string[]` — returns `job.contactEmails` that appear (case-insensitive) in `sourceText` or `job.postText`, lowercased, deduplicated, syntactically valid.

- [ ] **Step 1: Write failing tests:** keeps `HR@Acme.com` when the post has `hr@acme.com`; drops `jobs@acme.com` when the post never mentions it; returns `[]` when no emails; dedupes repeats.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: only email addresses published in the post`.

---

### Task 7: Gmail email sender

**Files:**
- Create: `src/apply/emailSender.ts`
- Test: `tests/apply/emailSender.test.ts`

**Interfaces:**
- Consumes: `Secrets`, `Profile`.
- Produces:
  - `type OutgoingEmail = { to: string; subject: string; body: string; attachment: { filename: string; path: string } }`.
  - `interface EmailSender { send(mail: OutgoingEmail): Promise<{ messageId: string }> }`.
  - `class EmailSendError extends Error { code: "auth" | "network" | "rejected" }` — message is human readable and never contains the password.
  - `createGmailSender(secrets: Secrets, fromName: string, transportFactory = nodemailer.createTransport): EmailSender` — transport `{ host: "smtp.gmail.com", port: 465, secure: true, auth: { user, pass } }`, `from: "<fromName> <gmailAddress>"`.

- [ ] **Step 1: Write failing tests:** with a fake `transportFactory` returning `{ sendMail: vi.fn() }`: sends from the configured address with the attachment; maps an error with `code: "EAUTH"` to `EmailSendError` code `auth` whose message does not include the app password; maps `ECONNECTION`/`ETIMEDOUT` to `network`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: add gmail smtp sender`.

---

### Task 8: Pipeline state machine

**Files:**
- Create: `src/pipeline/processJob.ts`
- Test: `tests/pipeline/processJob.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `type PipelineDeps = { repo: JobRepo; ai: Ai; sender: EmailSender; paths: Paths; getProfile(): Profile; getSettings(): Settings; now(): Date }`.
  - `processJob(jobId: number, input: JobInput, deps: PipelineDeps): Promise<JobRow>`.
  - `answerQuestion(jobId: number, answer: string, deps: PipelineDeps): Promise<JobRow>` — saves the answer with `saveAnswer(paths, job.pendingQuestion, answer)`, clears `pendingQuestion`, re-runs the email step from the stored triage.
  - `retryJob(jobId: number, deps): Promise<JobRow>` — for `failed` jobs, re-runs the email step from the stored triage.

Flow (one job):
1. `ai.triage` → store `triageJson`, `dedupKey`. If another job has the same key and already has a `sent`/`practiced` email application → state `dropped`, reason `duplicate`.
2. `fitScore < settings.fitThreshold` → `dropped`, reason `low_fit: <fitReason>`.
3. `validRecipients` empty and `applyUrls` empty → `dropped`, reason `no_apply_path`. Empty recipients but URLs present → `ready`, reason `career_form_pending` (Phase 2 picks these up).
4. For each valid recipient without an existing application: if `countSentToday` ≥ `dailyCaps.email` (and not practice mode) → state `ready`, reason `daily_cap` (retried by the next-day sweep in Task 9). Else `ai.writeEmail`; if `unknownQuestion` → `needs_input` with `pendingQuestion`. Else `factCheck`; not ok → `needs_input`, `pendingQuestion` = `"Please confirm: " + unsupported.join(", ")`. Else practice mode → record `practiced` application with the full payload, state `practiced`; otherwise `sender.send` → record `sent`, state `sent`.
5. `AiRefusalError` or `EmailSendError` → record `failed` application (email errors only), state `failed`, reason = error message. Never count failed sends.
6. No resume chosen (`resumeId` null or unknown) → use the first resume; no resumes at all → `needs_input` with question `"Upload at least one resume"`.

- [ ] **Step 1: Write failing tests** using `openDb(":memory:")`, a temp `Paths`, a fake `Ai` and a fake `EmailSender`:

```ts
test("good fit with a published email is sent and recorded", ...);           // state sent, 1 application
test("practice mode records the email but never calls the sender", ...);      // state practiced
test("the same post processed twice sends only one email", ...);              // Review Focus 1
test("low fit score is dropped with the reason", ...);
test("no email and no url is dropped as no_apply_path", ...);                 // Review Focus 4
test("hallucinated recipient is not emailed", ...);                           // Review Focus 2
test("unknown question parks the job and the answer resumes it", ...);        // answerQuestion -> sent, answer saved to profile
test("fact check failure parks the job as needs_input", ...);
test("daily cap reached leaves the job ready with reason daily_cap", ...);
test("smtp auth failure marks failed, does not count toward the cap, retryJob sends", ...); // Review Focus 3
```

- [ ] **Step 2: Run** `pnpm vitest run tests/pipeline` → FAIL.
- [ ] **Step 3: Implement** `processJob`, `answerQuestion`, `retryJob`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: add job pipeline with practice mode, caps and needs-input`.

---

### Task 9: Local web UI — wizard, intake, record, needs-input

**Files:**
- Create: `src/web/app.ts`, `src/web/views.ts`
- Test: `tests/web/app.test.ts`

**Interfaces:**
- Consumes: `PipelineDeps`, stores from Task 1, `normaliseIntake`.
- Produces: `createApp(deps: PipelineDeps & { fetchFn: FetchFn; onSecretsChanged(s: Secrets): void }): Hono`, plus `runDailySweep(deps): Promise<number>` (re-runs `retryJob` on `ready` jobs with reason `daily_cap`; returns count).

Routes (server-rendered HTML forms, no client framework):
- `GET /` → redirect to `/setup` if secrets or profile missing, else `/jobs`.
- `GET|POST /setup` → form: Anthropic API key, Gmail address, Gmail app password (password inputs; existing values never echoed back, blank = keep), profile fields (education/experience as repeatable groups), skills (comma list), common answers (notice period, current CTC, expected CTC, relocation, work authorisation — free-form key/value rows), settings (practice mode, fit threshold, daily email cap). Validates with the zod schemas and re-renders with field errors.
- `POST /resumes` (multipart: `label`, `file`, PDF/DOCX only) → `addResume`; `POST /resumes/:id/delete`.
- `GET /jobs` → table of jobs newest first: created, company, role, fit, state, reason; link to detail. Form on top to submit a post: textarea + optional screenshot upload.
- `POST /jobs` → `normaliseIntake` → `repo.insertJob` → `processJob` → redirect to `/jobs/:id`. `IntakeError` re-renders the form with a friendly message (`linkedin_url`: "LinkedIn links can't be opened by the tool. Paste the post text or upload a screenshot.").
- `GET /jobs/:id` → triage details, every application with full payload (to, subject, body, resume), errors. If `needs_input`: question + answer form → `POST /jobs/:id/answer`. If `failed`: retry button → `POST /jobs/:id/retry`.

- [ ] **Step 1: Write failing tests** with `app.request(...)`:

```ts
test("GET / redirects to /setup when not configured", ...);
test("POST /setup saves secrets and never renders the api key back", async () => {
  const html = await (await app.request("/setup")).text();
  expect(html).not.toContain("sk-ant-test");
});
test("POST /jobs with a LinkedIn URL shows the paste-text message", ...);   // Review Focus 5
test("POST /jobs runs the pipeline and redirects to the job page", ...);
test("POST /jobs/:id/answer resumes a needs_input job", ...);
test("runDailySweep retries daily_cap jobs", ...);
test("server only accepts requests to 127.0.0.1 host header", ...);         // reject other Host values with 403
```

- [ ] **Step 2: Run** `pnpm vitest run tests/web` → FAIL.
- [ ] **Step 3: Implement.** HTML-escape every user/AI string in `views.ts` (`escapeHtml`). Host-header check middleware allows `127.0.0.1:<port>` and `localhost:<port>` only.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat: add local web ui for setup, intake and job record`.

---

### Task 10: Entry point, README, smoke test

**Files:**
- Create: `src/main.ts`, `README.md`
- Test: manual smoke (below)

**Interfaces:**
- Consumes: all of the above.

- [ ] **Step 1: Implement `main.ts`.** Resolve paths, open DB, load settings/profile/secrets; build `Anthropic` client with `apiKey` from secrets (rebuild on `onSecretsChanged`); `serve({ fetch: app.fetch, hostname: "127.0.0.1", port })`; run `runDailySweep` at start and every hour via `setInterval`; log the URL `http://127.0.0.1:4477`. Before secrets exist, AI and sender are stubs that throw "Finish setup first".
- [ ] **Step 2: Write `README.md`** (English): what the tool does in Phase 1; requirements (Node 24+, pnpm); install (`git clone`, `pnpm install`, `pnpm start`); getting a Claude API key (Console → API keys) and setting a monthly spend limit; creating a Gmail app password (Google Account → Security → 2-Step Verification → App passwords) — verify the current Google steps when writing; where data lives and that it is never committed; what is sent to Claude (profile facts + job text, never secrets); practice mode and how to turn it off; disclaimer about job-portal terms.
- [ ] **Step 3: Run** `pnpm test` and `pnpm typecheck` → all PASS, no type errors.
- [ ] **Step 4: Manual smoke** with a throwaway data dir (`JOBAUTOMATE_DATA_DIR=./data-smoke pnpm start`): open `http://127.0.0.1:4477`, finish setup with a real key and Gmail app password, upload a resume, keep practice mode on, paste a sample post containing the owner's own second address as the "hr" email → job shows `practiced` with a sensible subject/body. Turn practice mode off, re-run with a new post → email arrives in that inbox with the resume attached. Paste the same post again → `dropped: duplicate`.
- [ ] **Step 5: Commit** `feat: add entry point and setup readme`.

---

## Self-review notes

- Spec coverage (Phase 1): profile + multiple labelled resumes (T1, T9), AI triage + fit + resume pick (T4), email with resume from the one Gmail (T4, T7), guardrails — unsure-means-stop (T8), practice mode default on (T1, T8), daily caps with next-day wait (T2, T8, T9), dedup per (job, channel) (T2, T8), full record (T2, T9), never fabricate deterministic check (T5), only post-published emails (T6), LinkedIn never fetched (T3), screenshots (T3, T4), secrets never logged/prompted (T1, T4, T7, T9), dropped jobs kept with reason (T8, T9).
- Deferred to later phases by the spec: Telegram questions and 24 h reminder / 7-day expiry (Phase 3 — in Phase 1 the UI is the only place to answer), career forms (Phase 2, jobs left `ready`/`career_form_pending`), encrypted site-credential store and IMAP code reading (Phase 2), extension and portal apply (Phases 3–4), auto search (Phase 5).
