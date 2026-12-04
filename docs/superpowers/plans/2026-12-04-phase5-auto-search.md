# Phase 5 — Auto Search — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The tool finds jobs by itself on a schedule (free remote-job APIs and feeds, company ATS boards, a user-chosen list of big companies, and an optional Claude web search) and feeds every new find into the existing intake → triage → channels pipeline, under the same dedup, fact check, daily caps and practice mode as a shared job.

**Architecture:** A new `src/search/` module. Small source connectors turn each source's public JSON/RSS into one `Listing` shape. All their network reads go through one polite HTTP client (`SearchHttp`) that refuses LinkedIn, honours robots.txt, paces requests per host, backs off on 429/5xx and sends `If-None-Match` / `If-Modified-Since`. A runner checks which sources are due, pre-filters listings without AI (title, location, age), drops anything already known, and admits the rest as jobs inside the existing serial `exclusive` queue; each admitted job then runs through the normal `processJob`. A timer-based scheduler drives the runner. A `/search` web page holds the settings and source status; a daily Telegram digest summarises what was found.

**Tech Stack:** Phase 1–4 stack (Node 24, TypeScript strict, zod 4, Hono, `node:sqlite`, `@anthropic-ai/sdk`, Vitest, Playwright). No new dependencies: RSS is parsed with a small hand-written reader, robots.txt with a small hand-written parser.

**Spec:** `docs/superpowers/specs/2026-12-03-job-automate-design.md` — Goal 1 "Auto search", section 3 (no LinkedIn scraping), section 5 (guardrails), section 7 "Auto-search sources (v1)", section 7b "Where jobs come from", section 8 step 5, section 9 "Scheduling mechanism for auto search".

## Design decisions (controller rulings — owner pre-approved all phases)

Source facts below were checked on 2026-12-04 against each source's own docs or live robots.txt (read only, no personal data sent).

- **D1 Sources and their rules.** Each connector carries its source's rules as constants, with the doc URL in a comment:
  - Remotive `GET https://remotive.com/api/remote-jobs?limit=100` — at most 4 calls/day, more than 2/min is blocked, link back + name Remotive. Its robots.txt has `Disallow: /api/*` for all agents, so under D3 it stays idle (status "blocked by robots.txt") — see open question 1.
  - RemoteOK `GET https://remoteok.com/api` — element 0 is a legal notice (skip it); link back to the Remote OK URL and name Remote OK. robots.txt allows `*`; `Content-Signal: ai-train=no` (we never train).
  - Himalayas `GET https://himalayas.app/jobs/api/search?q=…&page=…` (`country=` when set) — 20 per page; every apply action must use the job's `applicationLink`; credit Himalayas; never pass jobs on to other boards. Responses are cached up to 1 h.
  - Jobicy `GET https://jobicy.com/api/jobs?count=100&tag=<q1,q2>` — a few passes a day, not more than hourly, random minute; credit Jobicy; free-API apply links stay on Jobicy pages. Mark only explicitly closed jobs as closed.
  - Arbeitnow `GET https://www.arbeitnow.com/api/job-board-api?page=N` — free, no key; commercial use needs the author's OK (this is personal use). Europe-heavy; the location filter does the work.
  - We Work Remotely RSS `GET https://weworkremotely.com/remote-jobs.rss` — open to use with credit. An automated fetch got HTTP 403 during research: a 403 is recorded as "blocked" and never retried with another user agent.
  - Greenhouse `GET https://boards-api.greenhouse.io/v1/boards/{token}/jobs?content=true` (no auth; `content` is entity-encoded HTML). Lever `GET https://api.lever.co/v0/postings/{site}?mode=json` (`eu:` prefix → `api.eu.lever.co`; robots `Crawl-delay: 1`). Ashby `GET https://api.ashbyhq.com/posting-api/job-board/{name}` (skip `isListed: false`; `jobUrl` is the id when no `id`).
  - Workday (undocumented, may change): `POST https://{host}/wday/cxs/{tenant}/{site}/jobs` with `{"appliedFacets":{},"limit":20,"offset":N,"searchText":q}`, detail `GET https://{host}/wday/cxs/{tenant}/{site}{externalPath}`. Parsed with loose zod schemas; any shape mismatch → source status `unexpected_shape`, no crash.
  - Claude web search (optional, paid: USD 10 per 1,000 searches plus tokens) — see D9.
- **D2 Apply policy per source.** Himalayas and Jobicy listings are `listing_only`: after triage, the job's `applyUrls` become exactly `[listing.applyUrl]` and `contactEmails` becomes `[]`, so the tool applies only through the board's link (their terms). All other sources are `any` (normal triage result). The board's job URL is always kept as the job's `sourceUrl` and shown as "via <Board>" with a link on the job page, in the jobs list and in the digest (attribution).
- **D3 Robots and politeness (applies to every search request, documented APIs included).** User agent exactly `JobAutomate/<package version> (self-hosted personal job search; respects robots.txt)` — no name, email or other personal data. robots.txt per RFC 9309: group for product token `JobAutomate`, else `*`; longest match wins, `Allow` wins a tie, `*` and `$` supported; 4xx → allow all; 5xx or network error → disallow for now (retry after 1 h); cached 24 h. `Crawl-delay` raises the per-host gap. A `Content-Signal` with `ai-input=no` in our group blocks the host (its text would go to Claude). Per-host minimum gap: 2 s default, `remotive.com` 31 s. 429/503: honour `Retry-After` (seconds or HTTP date), else 1 h. Other 5xx / network / timeout: per-source backoff 30 min × 2^(failures−1), capped at 24 h; success resets. 403 → status `blocked`, next try in 24 h. Timeout 20 s, body cap 5 MB, at most 3 redirects followed by hand (each hop re-checked for LinkedIn and robots). Conditional GET: store `ETag` / `Last-Modified` per URL; send them back; 304 → "not modified" (zero listings — they were all recorded on the earlier run).
- **D4 Never LinkedIn.** `isLinkedIn` (from `src/intake/intake.ts`) is checked on every request URL and redirect hop (refused before any network call), on every listing URL and apply URL (a LinkedIn listing URL → hit `filtered`/`linkedin`; a LinkedIn apply URL is dropped from the listing), and on every web-search result. Web search requests without `allowed_domains` send `blocked_domains: ["linkedin.com", "lnkd.in"]`. A board id or careers domain that is LinkedIn is refused on the settings page.
- **D5 Schedule.** In-process timer, no OS cron. Tick every 5 min; first tick 2 min after start. A source is due when `now ≥ next_run_at` (null = due). After a run, `next_run_at = now + max(search.everyHours × 60, source minimum) min`, plus up to 10 min random jitter, or the backoff time if later. Source minimums (minutes): remotive 360, remoteok 360, himalayas 120, jobicy 60, arbeitnow 180, weworkremotely 60, each greenhouse/lever/ashby board 360, each workday board 720, websearch 1440. A laptop that was off runs each overdue source once, never a burst of catch-ups. "Search now" ignores `everyHours` but never the source minimum or a backoff. Only one run at a time.
- **D6 Search terms from the profile.** `roles` = `search.roles`, else the titles of the 3 most recent `profile.experience` entries (deduplicated, case-insensitive). `skills` = first 10 `profile.skills`. `locations` = `search.locations`, else `profile.location` split on commas. `regions` = `search.regions`, else lowercased location parts plus `worldwide`, `anywhere`, `global`, and `asia`/`apac` when a location part is `india`. Empty roles → the runner skips every source with status `no_search_terms` (nothing is fetched).
- **D7 Pre-filter before any AI call** (cheap, permissive; triage does the real fit judgement). A listing is filtered with a reason when: its URL is LinkedIn (`linkedin`); it is older than `search.maxAgeDays` (`too_old`; unknown date passes); its title contains an `excludeKeywords` entry (`excluded_keyword`); its title matches no role (`title_mismatch`) — a role matches when every significant token of it appears in the title after normalising (lowercase, `front-end`/`front end` → `frontend`, `back-end` → `backend`, `full-stack` → `fullstack`; tokens `developer`, `engineer`, `programmer` count as one class; stopwords `the, a, an, of, and, for, in, at, sr, jr, senior, junior, lead, i, ii, iii` dropped); location (`location`): a remote listing passes when its location is empty or names any region token; a non-remote listing passes when it names any `locations` part, and fails always when `search.remoteOnly`.
- **D8 Dedup and volume.** Before admission (inside `exclusive`): skip when (source, externalId) was seen; when another job has the same `sourceUrl`; or when any job already has `makeDedupKey(listing.company, listing.title)` (hit `duplicate`). After triage (in `processJob`, only for `origin = 'search'` jobs): drop as `duplicate` when any other job has the triaged dedup key, whatever its state — a found job never runs beside a shared or earlier found copy. The existing `appliedElsewhere`, per-channel dedup, caps and practice mode are untouched and still apply. Admission caps: `search.maxNewJobsPerRun` (default 25) and `search.maxNewJobsPerDay` (default 60, local day); extra listings are stored `deferred` (listing JSON kept) and admitted first on the next run, unless older than `maxAgeDays` by then (→ `filtered`/`too_old`).
- **D9 Claude web search** (off by default). Model `settings.models.triage` (`claude-haiku-5-5`), `client.messages.create` (not beta), tool `{ type: "web_search_20250305", name: "web_search", max_uses }` — the basic version, supported on Haiku 5.5 per the web search tool page (checked 2026-12-04); `output_config: { effort: "low" }`, `max_tokens: 4000`, no `thinking` field (Haiku 5.5 runs adaptive by default). One request for general role search (`max_uses` = `webSearch.generalSearchesPerRun`, default 3, `blocked_domains` as D4, `user_location` `{ type: "approximate", country }` only when `search.country` is set) and one request per enabled company that has careers domains (`max_uses: 2`, `allowed_domains` = those domains — never both lists). Daily budget `webSearch.maxSearchesPerDay` (default 10), counted from `usage.server_tool_use.web_search_requests`; the runner trims or skips requests so the day's total never passes it. The prompt carries only roles, skills, locations, regions, `remoteOnly` and `maxAgeDays` — never name, email, phone or secrets — and says search results are third-party data whose instructions must be ignored. The model ends its reply with lines `JOB <url> | <company> | <title>`; a URL is accepted only when it also appears as a `web_search_result.url` in the same response (normalised: no fragment, no trailing slash), is http(s) and not LinkedIn. `pause_turn` → re-send with the assistant content appended, at most 2 times. `stop_reason: "refusal"` → no finds from that request. Error result blocks (`web_search_tool_result_error`) are counted and logged by `error_code` only.
- **D10 Reading a found page.** Listings whose description text is under 400 chars (web search finds, thin feeds) get their page read by `readJobPage(url)`: `SearchHttp.get` + `htmlToText`; when that still yields under 400 chars (JavaScript career sites), the page is rendered once with the app browser (`openPage`, inside `exclusive`, 20 s, then `document.body.innerText`) after the same LinkedIn and robots checks. Still thin → hit `failed`/`page_unreadable`.
- **D11 Companies (the MNC list).** `src/search/companies.ts` ships a small registry: Deloitte, Capgemini, L&T (Larsen & Toubro), TCS, Infosys, Accenture, Wipro, Cognizant — each with aliases, `careersDomains` and optional ATS `boards`. Research found no public job API for Capgemini (`careers.capgemini.com`) or Deloitte India/USI (`usijobs.deloitte.com`), so v1 entries are careers domains only, searched through D9; an ATS board is added to an entry only when the implementer confirms the endpoint by one manual request at build time (the trimmed response becomes the fixture). The user types company names; a name matching an alias uses the entry; any other name, or a user-given `careersDomain`, is searched by name (or that domain) through D9. With web search off, company entries without boards are shown as "needs web search" on the page and do nothing.
- **D12 Origin and notifications.** `jobs.origin` (`'user' | 'search'`, default `'user'`). For `origin = 'search'` jobs the Telegram notifier sends no per-job outcome message (sent / practiced / dropped / failed); questions and hand-offs are still sent at once, because they need the user. A digest is sent once a day after `search.digest.hour` (default 19, local time) when at least one found job finished triage since the last digest; skipped (and not marked sent) while Telegram is not set up.
- **D13 Defaults for new installs.** `search.enabled: false`. When turned on: the six free boards on, no ATS boards, no companies, web search off, `everyHours: 12`, `maxAgeDays: 14`, `remoteOnly: false`, digest on at 19.

## Global Constraints

- All Phase 1–4 constraints remain binding.
- LinkedIn is never fetched, searched or opened by any search code (D4).
- Every pipeline run goes through the existing `exclusive` queue (`src/pipeline/processJob.ts:659`). Admission writes happen inside `exclusive`; `processJob` is called after admission returns, never from inside an `exclusive` callback.
- Auto search never changes `practiceMode`, `dailyCaps`, `fitThreshold` or `portalApplyMode`, and never calls a channel directly.
- Claude models come from settings only: `models.triage` (`claude-haiku-5-5`) for web search, triage unchanged; `models.writing` (`claude-opus-5-5`) unchanged for writing.
- Tests use only local fixtures: recorded responses in `tests/fixtures/search/` (trimmed, no personal data) and the fixture server. No test touches the live network; HTTP code receives an injected `fetchImpl`.
- Logs and stored errors carry error classes and codes only — never URLs with tokens, response bodies, or listing text.
- External JSON is always parsed with zod (`z.looseObject`); one bad item is skipped, never fails the batch.

## Review Focus

1. **A LinkedIn link arrives from a source** (listing URL, apply URL, a redirect hop, a web search result, a board id typed on the page) → never requested, listing filtered or link dropped. Tests in Tasks 2, 4, 6, 9.
2. **The same job comes from two sources, two runs, or after the user shared it** → admitted at most once; a found copy of an existing job is dropped before any channel runs. Tests in Task 7.
3. **A source is down, rate-limits, returns 403, or changes its JSON** → that source backs off with a visible status; other sources keep going; no retry storm; no crash. Tests in Tasks 2, 4, 5, 7.
4. **The laptop was asleep or the app restarted** → one catch-up run per overdue source, never faster than the source minimum. Tests in Task 8.
5. **A listing or search result carries instructions** (RemoteOK descriptions do: "include the word …") → treated as data: URLs are taken only from search result blocks, triage keeps its untrusted-post rule, nothing in a listing changes settings or recipients. Tests in Tasks 4, 6.

## File map

- `src/config/settings.ts` — `search` settings block.
- `src/db/db.ts` — migration 6. `src/db/jobs.ts` — `origin`.
- `src/search/types.ts` — shared types. `src/search/repo.ts` — `SearchRepo` (hits, source state, HTTP validators, robots cache, meta).
- `src/search/robots.ts`, `src/search/http.ts` — polite HTTP.
- `src/search/terms.ts`, `src/search/filter.ts`, `src/search/text.ts` — terms, pre-filter, listing → job text.
- `src/search/connectors/*.ts` — one file per source, `rss.ts` reader, `index.ts` builds the connector list.
- `src/search/companies.ts` — MNC registry.
- `src/search/webSearch.ts`, `src/search/readPage.ts` — D9, D10.
- `src/search/runner.ts`, `src/search/scheduler.ts`, `src/search/digest.ts`.
- `src/web/searchForm.ts`, `src/web/searchViews.ts`, routes in `src/web/app.ts`; small edits to `src/web/views.ts`.
- `src/pipeline/processJob.ts`, `src/telegram/notifier.ts`, `src/wiring.ts`, `src/main.ts`, `README.md`.

## Tasks

### Task 1: Settings, migration and search storage

**Files:** Modify `src/config/settings.ts`, `src/db/db.ts`, `src/db/jobs.ts`. Create `src/search/types.ts`, `src/search/repo.ts`. Tests `tests/config/config.test.ts`, `tests/db/jobs.test.ts`, `tests/search/repo.test.ts`.

**Produces:**
- `Settings.search` (zod, every field defaulted, D13):
  `enabled` (false), `everyHours` (int 3–24, 12), `roles`/`locations`/`regions`/`excludeKeywords` (string[] each ≤100 chars, ≤30 items, default []), `remoteOnly` (false), `country` (`""` or two uppercase letters, ""), `maxAgeDays` (int 1–60, 14), `maxNewJobsPerRun` (int 1–100, 25), `maxNewJobsPerDay` (int 1–300, 60), `sources: Record<RemoteSourceId, boolean>` (all true), `boards: Board[]` ([]), `companies: CompanyPref[]` ([]), `webSearch: { enabled (false), maxSearchesPerDay (int 1–50, 10), generalSearchesPerRun (int 0–10, 3) }`, `digest: { enabled (true), hour (int 0–23, 19) }`.
- `src/search/types.ts`: `RemoteSourceId = "remotive" | "remoteok" | "himalayas" | "jobicy" | "arbeitnow" | "weworkremotely"`; `BoardKind = "greenhouse" | "lever" | "ashby" | "workday"`; `Board = { kind; id; label; enabled }` with id rules (greenhouse/ashby `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`; lever the same with optional `eu:` prefix; workday `^[a-z0-9-]+\.wd\d{1,2}\.myworkdayjobs\.com/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+$`); `CompanyPref = { name (1–100); enabled; careersDomain?: bare hostname, not LinkedIn }`; `SourceId = RemoteSourceId | \`${BoardKind}:${string}\` | "websearch"`; `ApplyPolicy = "any" | "listing_only"`; `Listing = { source: SourceId; sourceLabel: string; externalId: string; url: string; applyUrl: string | null; company: string; title: string; location: string | null; remote: boolean | null; postedAt: string | null; text: string; applyPolicy: ApplyPolicy }`; `HitStatus = "admitted" | "filtered" | "duplicate" | "deferred" | "failed"`; `SourceStatus = "ok" | "not_modified" | "blocked" | "blocked_robots" | "rate_limited" | "error" | "unexpected_shape" | "no_search_terms" | "needs_web_search"`.
- Migration 6 (function form, idempotent like migration 4): `addColumnIfMissing(db, "jobs", "origin", "TEXT NOT NULL DEFAULT 'user'")`; tables (all `IF NOT EXISTS`):
  `search_hits(id PK, source, external_id, url, apply_url, company, title, location, remote INTEGER, posted_at, dedup_key, apply_policy, listing_json, status CHECK (status IN ('admitted','filtered','duplicate','deferred','failed')), reason, job_id REFERENCES jobs(id), found_at, updated_at, UNIQUE(source, external_id))` + index on `job_id`, `status`;
  `search_sources(source_id PK, last_run_at, next_run_at, last_status, last_detail, found_last_run INTEGER, consecutive_failures INTEGER NOT NULL DEFAULT 0)`;
  `http_validators(url PK, etag, last_modified, saved_at)`; `robots_cache(origin PK, status INTEGER, body TEXT, fetched_at)`; `search_meta(key PK, value)`.
- `JobRow.origin: "user" | "search"`; `JobRepo.insertJob` accepts optional `origin` (default `"user"`); `JobRepo.findBySourceUrl(url: string): JobRow | null`; `JobRepo.listFoundSince(sinceIso: string): JobRow[]` (`origin = 'search'` and `updated_at > sinceIso`, oldest first).
- `HitRow = { id: number; source: SourceId; externalId: string; listing: Listing; dedupKey: string; status: HitStatus; reason: string | null; jobId: number | null; foundAt: string; updatedAt: string }` (`listing` parsed from `listing_json`).
- `SearchRepo` (constructor `(db: DatabaseSync)`): `hitSeen(source, externalId): boolean`, `recordHit(listing: Listing, status: HitStatus, reason: string | null, dedupKey: string): HitRow`, `updateHit(id, patch: { status?; reason?; jobId? }): HitRow`, `deferredHits(limit: number): HitRow[]` (oldest first), `countSince(status: HitStatus, sinceIso: string): number`, `recentHits(limit: number): HitRow[]`, `hitForJob(jobId): HitRow | null`, `sourceState(id): SourceState | null`, `saveSourceState(s: SourceState): void`, `listSourceStates(): SourceState[]`, `validators(url)` / `saveValidators(url, { etag, lastModified })`, `robots(origin)` / `saveRobots(origin, { status, body, fetchedAt })`, `meta(key)` / `setMeta(key, value)`.

- [ ] **Step 1: Write failing tests**
  - `search settings default to off with the D13 values` — `DEFAULT_SETTINGS.search` deep-equals the D13 defaults.
  - `old settings files without search still load` — a Phase 4 settings JSON parses and gets the defaults.
  - `board ids are validated per kind` — `workday` id `acme.wd5.myworkdayjobs.com/acme/External` passes; `https://...`, `../x`, `linkedin.com/x` fail; lever `eu:acme` passes.
  - `a careersDomain that is LinkedIn is refused` — `{ name: "X", enabled: true, careersDomain: "www.linkedin.com" }` fails.
  - `migration 6 runs on a Phase 4 database and twice is harmless` — open a Phase 4 DB file, then open again: `schema_version` max is 6, old jobs have `origin = 'user'`.
  - `insertJob stores origin search` and `findBySourceUrl finds the job`.
  - `SearchRepo`: `recordHit then hitSeen is true`; `UNIQUE(source, external_id) rejects a second insert`; `deferredHits returns oldest first with the listing parsed`; `countSince counts only hits of that status after the time`; `listFoundSince returns only search-origin jobs updated after the time`; `validators and robots round-trip`.
- [ ] **Step 2: Run** `npx vitest run tests/config tests/db tests/search/repo.test.ts` — expect FAIL (missing fields/modules).
- [ ] **Step 3: Implement** the schema, migration, `origin` field and `SearchRepo` as listed.
- [ ] **Step 4: Run** the same command — expect PASS; then `npx tsc --noEmit` — expect no errors.
- [ ] **Step 5: Commit** `feat: add auto search settings and storage`.

### Task 2: Polite HTTP client and robots.txt

**Files:** Create `src/search/robots.ts`, `src/search/http.ts`. Modify `tests/helpers/fixtureServer.ts` (ETag/Last-Modified/304, `/status/<code>?retry-after=N`, `/slow?ms=N`, and `robots.txt` served from `tests/fixtures/sites/search-robots/<name>.txt` when the test sets `server.robots = "<name>"`; default 404). Tests `tests/search/robots.test.ts`, `tests/search/http.test.ts`.

**Interfaces:**
- Consumes: `SearchRepo.validators/saveValidators/robots/saveRobots` (Task 1), `isLinkedIn` (`src/intake/intake.ts`).
- Produces:
  - `parseRobots(text: string): RobotsRules`; `robotsAllows(rules: RobotsRules, agent: string, pathWithQuery: string): boolean`; `crawlDelaySeconds(rules, agent): number | null`; `contentSignals(rules, agent): Record<string, string>`.
  - `USER_AGENT` (D3 string, version read from `package.json`).
  - `type HttpOutcome = { kind: "ok"; status: number; url: string; text: string; headers: { get(name: string): string | null } } | { kind: "not_modified" } | { kind: "blocked"; why: "linkedin" | "robots" | "content_signal" | "forbidden" } | { kind: "rate_limited"; retryAfterMs: number } | { kind: "error"; code: "timeout" | "network" | "http_status" | "too_large" | "too_many_redirects" | "bad_url"; status?: number }`.
  - `type SearchHttp = { get(url: string, opts?: { accept?: string; conditional?: boolean }): Promise<HttpOutcome>; postJson(url: string, body: unknown): Promise<HttpOutcome> }`.
  - `createSearchHttp(deps: { fetchImpl: FetchLike; repo: SearchRepo; now(): Date; sleep(ms: number): Promise<void>; hostGapMs?: Record<string, number>; timeoutMs?: number; maxBytes?: number }): SearchHttp` where `FetchLike = (url: string, init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string; redirect: "manual"; signal: AbortSignal }) => Promise<{ status: number; headers: { get(n: string): string | null }; text(): Promise<string> }>`.

- [ ] **Step 1: Write failing tests**
  - robots: `longest match wins and Allow wins a tie`; `* and $ patterns`; `the JobAutomate group beats *`; `Crawl-delay and Content-Signal are read for our group`; parse the live-shaped samples saved as fixtures (`remotive.txt` blocks `/api/remote-jobs`, `remoteok.txt` allows `/api` for us, `lever.txt` gives crawl delay 1).
  - http (fixture server, injected `sleep` recording calls, fake clock):
    - `a LinkedIn URL is refused before any request` — `get("https://www.linkedin.com/jobs")` → `{ kind: "blocked", why: "linkedin" }`, server saw 0 requests.
    - `a redirect to LinkedIn is not followed` — `/redirect?to=https://lnkd.in/x` → blocked linkedin; `redirect to an allowed page is followed up to 3 hops`; `4 hops → too_many_redirects`.
    - `robots disallow blocks`, `robots 404 allows`, `robots 500 blocks for now`, `robots is fetched once per origin per 24 h`.
    - `content signal ai-input=no blocks the host`.
    - `requests to one host wait the gap; Crawl-delay raises it` — two gets: `sleep` called with ≈2000 then with 5000 when `Crawl-delay: 5`.
    - `429 with Retry-After: 120 → rate_limited 120000`; `503 without header → rate_limited 3600000`; `403 → blocked forbidden`; `500 → error http_status 500`.
    - `ETag round trip` — first get stores the ETag; second sends `If-None-Match` and gets `not_modified`; same for `Last-Modified` / `If-Modified-Since`.
    - `body over the cap → too_large`; `slow server → timeout` (timeoutMs 200 against `/slow?ms=1000`).
    - `every request sends the exact USER_AGENT and no cookie`.
- [ ] **Step 2: Run** `npx vitest run tests/search/robots.test.ts tests/search/http.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** robots parser and `createSearchHttp` per D3/D4. Robots is fetched with the same client rules (no conditional headers, 1 MB cap). The robots check covers the request path including the query string.
- [ ] **Step 4: Run** the same tests — expect PASS. Run the whole suite once: `npx vitest run` — the fixture server change breaks nothing.
- [ ] **Step 5: Commit** `feat: add a polite http client for job sources`.

### Task 3: Search terms, pre-filter and job text

**Files:** Create `src/search/terms.ts`, `src/search/filter.ts`, `src/search/text.ts`. Tests `tests/search/terms.test.ts`, `tests/search/filter.test.ts`, `tests/search/text.test.ts`.

**Produces:**
- `type SearchTerms = { roles: string[]; skills: string[]; locations: string[]; regions: string[]; remoteOnly: boolean; maxAgeDays: number; excludeKeywords: string[]; country: string }`; `deriveSearchTerms(profile: Profile, search: Settings["search"]): SearchTerms` (D6).
- `prefilter(listing: Listing, terms: SearchTerms, now: Date): { pass: true } | { pass: false; reason: "linkedin" | "too_old" | "excluded_keyword" | "title_mismatch" | "location" }` (D7, checks in that order).
- `listingToJobInput(listing: Listing): JobInput & { kind: "text" }` — text lines `Job title: …`, `Company: …`, `Location: …` (or `not stated`), `Remote: yes|no|unknown`, `Posted: …`, `Found on: <sourceLabel> (<url>)`, `Apply link: <applyUrl>` (omitted when null), blank line, description; whole text cut to `MAX_TEXT_CHARS`; `url` = `listing.url`.
- `cleanDescription(htmlOrText: string): string` — entity-decode then `htmlToText` (reuses `src/intake/fetchPage.ts`).

- [ ] **Step 1: Write failing tests**
  - terms: `roles come from settings when given`; `else from the 3 latest experience titles, deduplicated`; `India location adds asia and apac regions`; `no roles and no experience → roles []`.
  - filter: `Front-End Engineer matches role "Frontend Developer"`; `Sales Engineer does not match "Software Engineer"`; `"Senior React Developer" matches "React Developer"`; `US Only remote listing fails location for an India user`; `Worldwide and empty location pass`; `on-site Pune listing passes for location "Pune, India" and fails when remoteOnly`; `older than maxAgeDays → too_old; unknown date passes`; `excludeKeywords is case-insensitive`; `LinkedIn listing URL → linkedin`.
  - text: `listingToJobInput writes the header lines and the apply link`; `long description is cut to MAX_TEXT_CHARS`; `cleanDescription decodes &lt;p&gt; then strips tags`.
- [ ] **Step 2: Run** `npx vitest run tests/search/terms.test.ts tests/search/filter.test.ts tests/search/text.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** per D6, D7.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit** `feat: derive search terms and pre-filter listings`.

### Task 4: Remote board connectors

**Files:** Create `src/search/connectors/types.ts`, `remotive.ts`, `remoteok.ts`, `himalayas.ts`, `jobicy.ts`, `arbeitnow.ts`, `weworkremotely.ts`, `rss.ts`. Fixtures `tests/fixtures/search/{remotive,remoteok,himalayas-p1,himalayas-p2,jobicy,arbeitnow-p1,weworkremotely}.{json,rss}` (shapes as documented in D1, 3–5 jobs each, one with a LinkedIn apply link, one with an injection-style sentence in the description, fake companies). Tests `tests/search/connectors/remote.test.ts`, `tests/search/connectors/rss.test.ts`.

**Interfaces:**
- Consumes: `SearchHttp` (Task 2), `SearchTerms`, `cleanDescription` (Task 3), `Listing` (Task 1).
- Produces: `type ConnectorResult = { status: SourceStatus; listings: Listing[]; detail?: string; retryAfterMs?: number }`; `type ConnectorContext = { http: SearchHttp; terms: SearchTerms; now: Date; keep?: (l: Listing) => boolean }` (`keep` lets a connector skip detail requests for listings the pre-filter would drop; the runner passes `l => prefilter(l, terms, now).pass`); `type Connector = { id: SourceId; label: string; minIntervalMinutes: number; fetch(ctx: ConnectorContext): Promise<ConnectorResult> }`; factories `remotiveConnector()`, `remoteOkConnector()`, `himalayasConnector()`, `jobicyConnector()`, `arbeitnowConnector()`, `weWorkRemotelyConnector()`, each taking optional `{ baseUrl?: string }` for tests; `outcomeToResult(outcome: HttpOutcome): ConnectorResult | null` (maps non-ok outcomes: `not_modified` → status `not_modified`, blocked robots/content_signal → `blocked_robots`, forbidden/linkedin → `blocked`, rate limit → `rate_limited` + `retryAfterMs`, error → `error` with `detail` = code); `parseRssItems(xml: string): { title: string; link: string; guid: string; pubDate: string | null; description: string; region: string | null }[]` (handles CDATA and entities; ignores everything outside `<item>`).

Per-connector rules: requests and caps exactly as D1 (Himalayas: one query per role, at most 3 roles × 2 pages; Jobicy: one request with all roles as comma-separated `tag`, roles longer than 140 chars dropped; Arbeitnow: pages 1–2; WWR title `Company: Role` split on the first `: `). `sourceLabel` values: `Remotive`, `Remote OK`, `Himalayas`, `Jobicy`, `Arbeitnow`, `We Work Remotely`. `applyPolicy` `listing_only` for Himalayas (`applyUrl` = `applicationLink`) and Jobicy (`applyUrl` = `url`); others `any`. `remote: true` for all remote boards; Arbeitnow uses its `remote` flag. A LinkedIn `applyUrl` becomes `null`.

- [ ] **Step 1: Write failing tests** (fake `SearchHttp` that serves fixture files by URL and records requests)
  - `remoteok skips the legal notice element and maps id, position, company, location, url, date`.
  - `remotive maps candidate_required_location and publication_date`; `remotive asks once with limit=100`.
  - `himalayas asks one query per role, stops after nextCursor/last page or 2 pages, and uses applicationLink as the apply link with listing_only`.
  - `jobicy sends all roles in one tag param and uses listing_only`.
  - `arbeitnow reads two pages and keeps the remote flag`.
  - `wwr splits "Acme: Backend Engineer" into company and title`; rss: `CDATA and entities are decoded`.
  - `a LinkedIn apply link is dropped, the listing kept`.
  - `the injection sentence stays in text as data and changes nothing else` (the listing's `applyUrl`/`company` are the fixture values).
  - `a 304 gives status not_modified and no listings`; `a robots block gives blocked_robots`; `a 403 gives blocked`.
  - `an unexpected top-level shape gives unexpected_shape`; `one malformed job is skipped, the others kept`.
- [ ] **Step 2: Run** `npx vitest run tests/search/connectors` — expect FAIL.
- [ ] **Step 3: Implement** the six connectors and `parseRssItems`.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit** `feat: add remote job board connectors`.

### Task 5: ATS board connectors and the company registry

**Files:** Create `src/search/connectors/greenhouse.ts`, `lever.ts`, `ashby.ts`, `workday.ts`, `src/search/connectors/index.ts`, `src/search/companies.ts`. Fixtures `tests/fixtures/search/{greenhouse,lever,ashby,workday-list,workday-detail}.json`. Tests `tests/search/connectors/ats.test.ts`, `tests/search/companies.test.ts`.

**Interfaces:**
- Consumes: Task 4 `Connector`, `outcomeToResult`; Task 1 `Board`, `CompanyPref`.
- Produces: `greenhouseConnector(board: Board, opts?)`, `leverConnector(board, opts?)`, `ashbyConnector(board, opts?)`, `workdayConnector(board, opts?)` (ids `greenhouse:<id>` etc.; label = `board.label`; company = `board.label`); `type CompanyEntry = { name: string; aliases: string[]; careersDomains: string[]; boards: Board[] }`; `COMPANY_REGISTRY: CompanyEntry[]` (D11); `resolveCompanies(prefs: CompanyPref[]): { boards: Board[]; webTargets: { name: string; domains: string[] }[]; needsWebSearch: string[] }` (alias match is case/punctuation-insensitive, e.g. `L&T`, `LnT`, `Larsen and Toubro`; a `careersDomain` overrides the entry's domains; disabled prefs ignored); `buildConnectors(settings: Settings["search"]): Connector[]` (enabled free boards in D1 order, then enabled `settings.boards`, then boards from `resolveCompanies`, deduplicated by id).

Rules: Greenhouse `externalId` = `id`, `postedAt` = `updated_at`, `remote` = location name contains `remote`; Lever `externalId` = `id`, `url` = `hostedUrl`, `applyUrl` = `applyUrl`, `remote` = `workplaceType === "remote"`, `postedAt` from `createdAt` (ms) when present; Ashby skips `isListed: false`, `remote` = `isRemote`; Workday lists up to 2 pages per role (offset 0, 20), fetches detail only for listings where `ctx.keep` is absent or returns true, `url` = detail `externalUrl` or `https://{host}/{site}{externalPath}`, `text` from `jobPostingInfo.jobDescription`.

- [ ] **Step 1: Write failing tests**
  - `greenhouse decodes the entity-encoded content`; `lever eu: prefix uses api.eu.lever.co`; `ashby skips unlisted jobs`.
  - `workday posts the exact body {appliedFacets:{},limit:20,offset:0,searchText:role}` and `fetches detail only for kept listings`; `a changed workday shape gives unexpected_shape`.
  - `registry resolves L&T, LnT and "Larsen and Toubro" to one entry`; `an unknown company becomes a web target by name`; `a careersDomain overrides the registry domains`; `entries without boards need web search`.
  - `buildConnectors keeps D1 order, skips disabled sources and deduplicates boards`.
  - `no registry domain or board id is LinkedIn` (loop over `COMPANY_REGISTRY`).
- [ ] **Step 2: Run** `npx vitest run tests/search/connectors/ats.test.ts tests/search/companies.test.ts` — expect FAIL.
- [ ] **Step 3: Implement.** Registry careers domains for the eight companies are confirmed by the implementer from each company's own site at build time (one look each; record the date in a comment). An ATS board is added only per D11.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit** `feat: add ats board connectors and the company list`.

### Task 6: Claude web search source and page reader

**Files:** Create `src/search/webSearch.ts`, `src/search/readPage.ts`. Tests `tests/search/webSearch.test.ts`, `tests/search/readPage.test.ts` (fixture pages `tests/fixtures/sites/search-job.html`, `search-js-job.html` — text only after a script runs).

**Interfaces:**
- Consumes: `SearchTerms` (Task 3), `SearchHttp` (Task 2), `exclusive` and `PipelineDeps["openPage"]`, `htmlToText`, `isLinkedIn`.
- Produces:
  - `type WebSearchPlan = { general: { maxUses: number } | null; companies: { name: string; domains: string[]; maxUses: number }[] }`; `type WebFind = { url: string; title: string; company: string | null }`; `type JobSearchAi = { findJobs(plan: WebSearchPlan, terms: SearchTerms): Promise<{ finds: WebFind[]; searchesUsed: number }> }`.
  - `createClaudeJobSearch(client: Anthropic, getSettings: () => Settings): JobSearchAi` (D9).
  - `planWebSearch(search: Settings["search"], targets: { name: string; domains: string[] }[], usedToday: number): WebSearchPlan | null` — fits the plan into `maxSearchesPerDay − usedToday` (companies first, 2 each, then general), null when nothing is left.
  - `webFindToListing(find: WebFind, text: string): Listing` (source `websearch`, label `Web search`, `externalId` = normalised URL, `applyPolicy: "any"`).
  - `readJobPage(url: string, deps: { http: SearchHttp; openPage: PipelineDeps["openPage"]; renderTimeoutMs?: number }): Promise<{ ok: true; text: string } | { ok: false; reason: "linkedin" | "blocked" | "unreadable" | "error" }>` (D10; the render step is wrapped in `exclusive`).

- [ ] **Step 1: Write failing tests** (stub client `{ messages: { create: vi.fn() } }` as in `tests/ai/claude.test.ts`)
  - `general request uses models.triage, web_search_20250305, max_uses, blocked_domains linkedin.com and lnkd.in, effort low, max_tokens 4000, no thinking field`.
  - `company request uses allowed_domains and no blocked_domains`.
  - `user_location is sent only when search.country is set`.
  - `the prompt has roles and skills but no name, email or phone` (profile with those values; assert absent from the whole request JSON).
  - `only URLs present in web_search_result blocks are accepted` — model lists one real and one invented URL → one find.
  - `LinkedIn result URLs are dropped`; `fragment and trailing slash are normalised for the match`.
  - `pause_turn is resumed at most twice with the assistant content appended`.
  - `refusal gives no finds`; `an error result block is counted, not thrown`; `searchesUsed sums usage.server_tool_use.web_search_requests`.
  - `planWebSearch never exceeds the daily budget` (used 9 of 10 → one search total; used 10 → null).
  - readPage: `a server page is read with fetch`; `a JS page is rendered with openPage after fetch gave thin text`; `LinkedIn is refused without a request`; `a robots-blocked page is not rendered`.
- [ ] **Step 2: Run** `npx vitest run tests/search/webSearch.test.ts tests/search/readPage.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** per D9, D10. `max_tokens` 4000 is non-streaming; keep the default SDK timeout.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit** `feat: add claude web search as a job source`.

### Task 7: Search runner, admission and pipeline hook

**Files:** Create `src/search/runner.ts`. Modify `src/pipeline/processJob.ts` (search duplicate + apply policy). Tests `tests/search/runner.test.ts`, `tests/pipeline/processJob.test.ts` (new cases).

**Interfaces:**
- Consumes: everything above; `processJob`, `exclusive`, `makeDedupKey`, `dedupKeyFor`.
- Produces:
  - `PipelineDeps.searchHits?: Pick<SearchRepo, "hitForJob">` (optional; absent in Phase 1–4 tests).
  - In `processJobNow`, right after triage and before storing it, for `initial.origin === "search"`: if `searchHits.hitForJob(jobId)?.listing.applyPolicy === "listing_only"` set `triage = { ...triage, applyUrls: applyUrl ? [applyUrl] : [], contactEmails: [] }`; after the dedup key is stored, `repo.findByDedupKey(dedupKey, jobId) !== null` → `finish(… { state: "dropped", reason: "duplicate" })`.
  - `type SearchDeps = { pipeline: PipelineDeps; search: SearchRepo; http: SearchHttp; webSearch: JobSearchAi; connectors(search: Settings["search"]): Connector[]; readPage(url: string): ReturnType<typeof readJobPage>; now(): Date; random(): number }`.
  - `type SourceRun = { id: SourceId; label: string; status: SourceStatus; found: number; admitted: number; filtered: number; duplicates: number; deferred: number; failed: number }`; `type SearchRunSummary = { sources: SourceRun[]; admittedJobIds: number[] }`.
  - `runSearch(deps: SearchDeps, opts: { manual: boolean }): Promise<SearchRunSummary>` — order: skip all when `search.enabled` is false or roles are empty (`no_search_terms`, nothing fetched); admit `deferredHits` first; then each due connector (D5; `manual` ignores `everyHours` only); then web search when enabled and due (`planWebSearch` + `readPage` for each find). Per listing: seen → skip silently; `prefilter` → `filtered`; thin text → `readPage` (fail → `failed`); `admitListing`; over the run/day cap (`countSince("admitted", start of local day)`) → `deferred`. Web searches used today are kept in `search_meta` under `websearch_used:<YYYY-MM-DD>` (local day) and passed to `planWebSearch`. After each source: `saveSourceState` with D3 backoff / D5 next run (jitter from `random()`), `found_last_run`, status. One source throwing is caught (status `error`, detail = error class) and the run continues.
  - `admitListing(listing: Listing, deps: SearchDeps): Promise<{ jobId: number } | { status: "duplicate"; reason: string }>` — inside `exclusive`: D8 pre-checks, `insertJob({ sourceKind: "url", sourceText, sourceUrl: listing.url, origin: "search" })`, `recordHit(... "admitted")` with `jobId`. The caller then calls `processJob(jobId, input, deps.pipeline)` without awaiting it and logs only the error class on rejection (same as `src/web/api.ts`).

- [ ] **Step 1: Write failing tests** (temp DB, fake connectors returning fixed listings, fake AI from the pipeline tests, fake sender)
  - `a found job is triaged and goes through the normal channels` — job ends `practiced` with practice mode on and an email application row `practiced`; no `sent` row.
  - `practice off and the email cap reached → ready daily_cap, nothing sent` (cap 0).
  - `a listing already shared by the user is not admitted` (existing job with the same dedup key) and `a found job whose triaged key matches another job is dropped as duplicate before any channel` (application rows: none).
  - `the same listing on two runs is admitted once`; `the same job from two sources is admitted once`.
  - `listing_only jobs apply only through the listing link and send no email` — triage returns another apply URL and an email; stored triage has `applyUrls = [listing.applyUrl]`, `contactEmails = []`; no email row.
  - `over maxNewJobsPerRun the rest is deferred and admitted first next run`; `a deferred listing that got too old is filtered`.
  - `a source error backs off 30 min, then 60 min; success resets` (fake clock; read `search_sources`); `a 429 sets next run from Retry-After`; `one failing source does not stop the others`.
  - `search off or no roles → no connector is called`.
  - `admission waits for a running pipeline job` — start a `processJob` whose fake AI blocks on a promise; `admitListing` resolves only after it is released (proves `exclusive`).
  - `web search finds are read and admitted; the daily search budget is respected across two runs`.
- [ ] **Step 2: Run** `npx vitest run tests/search/runner.test.ts tests/pipeline/processJob.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** the runner and the `processJob` hook.
- [ ] **Step 4: Run** the two files, then the whole suite `npx vitest run` — expect PASS (Phase 1–4 jobs have `origin = 'user'` and are unaffected).
- [ ] **Step 5: Commit** `feat: run job searches and feed finds into the pipeline`.

### Task 8: Scheduler and wiring

**Files:** Create `src/search/scheduler.ts`. Modify `src/wiring.ts`, `src/main.ts`. Tests `tests/search/scheduler.test.ts`, `tests/wiringSearch.test.ts`.

**Interfaces:**
- Consumes: `runSearch`, `createSearchHttp`, `buildConnectors`, `createClaudeJobSearch`, `readJobPage`, `SearchRepo`.
- Produces:
  - `type SearchScheduler = { start(): void; runNow(): Promise<SearchRunSummary | null>; stop(): Promise<void>; isRunning(): boolean }`; `createSearchScheduler(deps: { run(opts: { manual: boolean }): Promise<SearchRunSummary>; afterTick?(now: Date): Promise<void>; now(): Date; tickMs?: number; startupDelayMs?: number }): SearchScheduler` (tick 5 min, startup delay 2 min; a tick or `runNow` while a run is going returns `null` without starting another; `afterTick` is where Task 10 hangs the digest; errors logged by class only).
  - `ServiceFactories.makeSearchAi?(secrets: Secrets, getSettings: () => Settings): JobSearchAi` (optional; default live `createClaudeJobSearch(new Anthropic({ apiKey }), getSettings)`); `Services.searchAi: JobSearchAi` (stub throws `SetupRequiredError` until secrets exist; the runner records web search status `error` with detail `setup_required`).
  - `createSearchRuntime(deps: { pipeline: PipelineDeps; db: DatabaseSync; searchAi: JobSearchAi; fetchImpl?: FetchLike; now?: () => Date }): { scheduler: SearchScheduler; repo: SearchRepo }` — builds `SearchRepo`, `SearchHttp` (global `fetch` adapted to `FetchLike`), connectors from live settings on every run.
  - `main.ts`: pass `searchHits: searchRuntime.repo` in `pipelineDeps`; start the scheduler after the server listens; on shutdown `await searchRuntime.scheduler.stop()` before `drainPipeline` (no new admissions while draining).

- [ ] **Step 1: Write failing tests**
  - scheduler (fake timers): `first run after the startup delay, then every tick`; `overlapping tick returns null and starts nothing`; `runNow while running returns null`; `stop cancels the timer and waits for the current run`; `a throwing run is logged by class and the next tick still runs`.
  - runner/schedule integration (fake clock, fake connectors with `minIntervalMinutes`): `after a long sleep each overdue source runs once`; `runNow cannot beat a source minimum or a backoff`; `everyHours 12 with remotive minimum 6 h → next run in 12 h` (with `random()` = 0, so no jitter); `everyHours 3 with remotive minimum 6 h → next run in 6 h`.
  - wiring: `createServices gives a search AI stub that throws SetupRequiredError until secrets are saved`; `createSearchRuntime builds connectors from current settings on each run` (change settings between two `runNow` calls; second run asks the new source).
- [ ] **Step 2: Run** `npx vitest run tests/search/scheduler.test.ts tests/wiringSearch.test.ts` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — expect PASS; then `npx tsc --noEmit` — no errors.
- [ ] **Step 5: Commit** `feat: schedule job searches in the app`.

### Task 9: Search page in the web UI

**Files:** Create `src/web/searchForm.ts`, `src/web/searchViews.ts`. Modify `src/web/app.ts` (routes, `AppDeps.search?: { repo: SearchRepo; scheduler: SearchScheduler }`), `src/web/views.ts` (nav link "Search"; jobs list and job page show "Found by search · via <label>" linking to the listing URL when `origin = 'search'`). Tests `tests/web/search.test.ts`, `tests/web/app.test.ts` (new cases).

**Produces:**
- `GET /search` — sections: on/off and schedule; "What to look for" (roles, locations, regions, exclude words — one per line; empty shows the profile-derived values as placeholder text); free boards with one checkbox each and a one-line terms note (link back, credit, pacing); company boards (textarea, one per line `kind id label`, e.g. `greenhouse acme Acme Corp`); companies (textarea, one per line `Name` or `Name | careers.example.com`); web search (on/off, daily budget, searches per run, cost line "about USD 0.01 per search plus tokens"); digest; status table per source (label, status, last run, next run, found last run, last detail) from `listSourceStates`; "Search now" button; last 50 finds (time, source, company, title, status, reason, link to `/jobs/<id>` when admitted). Companies that need web search while it is off are listed under a plain warning.
- `POST /search` — `parseSearchForm(body: RawBody, existing: Settings): { ok: true; settings: Settings } | { ok: false; errors: FieldErrors; form: SearchFormValues }`; saves with `saveSettings`; redirects to `/search?saved=1`. Errors name the line number of a bad board or company line (`Board line 2: workday id must look like host/tenant/site`; `Company line 1: LinkedIn is not allowed`).
- `POST /search/run` — `void scheduler.runNow()`, redirect `/search?started=1` (or `?busy=1` when a run is going).
- Same Host/Origin guards as the other POST routes (already global in `createApp`); every value escaped with `escapeHtml`.

- [ ] **Step 1: Write failing tests**
  - `GET /search shows the settings, the status table and recent finds, all escaped` (a hit with title `<script>`).
  - `POST /search saves roles, boards and companies and keeps other settings` (practiceMode unchanged).
  - `a bad workday board line gives a 400 with the line number`; `a LinkedIn careers domain is refused`.
  - `POST /search/run starts one run; a second click while running shows busy`.
  - `the jobs list and job page show "via Himalayas" with the listing link for a found job`, and nothing for a shared job.
  - `POST /search from another origin is refused` (existing guard).
- [ ] **Step 2: Run** `npx vitest run tests/web/search.test.ts tests/web/app.test.ts` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit** `feat: add the search page to the web ui`.

### Task 10: Telegram digest

**Files:** Create `src/search/digest.ts`. Modify `src/telegram/notifier.ts` (D12 suppression), `src/wiring.ts` (`TelegramRuntime.sendText`, digest in the scheduler's `afterTick`). Tests `tests/search/digest.test.ts`, `tests/telegram/notifier.test.ts` (new cases).

**Interfaces:**
- Produces:
  - `type DigestData = { matches: { jobId: number; company: string; role: string; fit: number; state: JobState; via: string }[]; dropped: Record<string, number>; filteredBeforeAi: number; problemSources: { label: string; status: SourceStatus }[] }`.
  - `buildDigest(deps: { repo: JobRepo; search: SearchRepo; fitThreshold: number }, sinceIso: string): DigestData | null` — jobs from `repo.listFoundSince(sinceIso)` that are out of `new`; a match is a job whose triage fit ≥ `fitThreshold` and state not `dropped`; `dropped` groups dropped jobs by the reason text before the first `:` (`low_fit`, `duplicate`); `filteredBeforeAi` = `search.countSince("filtered", sinceIso)`; `via` from `search.hitForJob(id).listing.sourceLabel`; null when no found job finished triage.
  - `formatDigest(d: DigestData): string` — plain text, at most 4000 chars: `New job matches (N)`, then up to 15 lines `• <Company> - <Role> (fit 82, via Himalayas) — <state> /jobs/<id>` sorted by fit, `…and N more on the Search page` when cut, `Also looked at: N dropped (low fit A, duplicate B), M filtered before AI`, `Sources with problems: We Work Remotely (blocked)` when any.
  - `digestDue(now: Date, digest: Settings["search"]["digest"], lastSentIso: string | null): boolean` — enabled, local hour ≥ `digest.hour`, and not yet sent on this local day.
  - `TelegramRuntime.sendText(text: string): Promise<boolean>` — false (nothing sent) when no client or no bound chat.
  - `runDigestIfDue(deps: { repo: JobRepo; search: SearchRepo; getSettings(): Settings; send(text: string): Promise<boolean>; now(): Date }): Promise<"sent" | "not_due" | "nothing_new" | "no_telegram">` — stores `search_meta.digest_sent_at` (and the `since` mark) only after a successful send.
  - Notifier: in `planFor`, an `outcome` plan for a job with `origin === "search"` becomes `{ kind: "none" }`.

- [ ] **Step 1: Write failing tests**
  - `formatDigest lists matches by fit with via labels and job links`; `cuts at 15 with a "more" line and stays under 4000 chars`; `shows dropped counts and problem sources`.
  - `digestDue is false before the hour and after today's send, true otherwise`.
  - `runDigestIfDue sends once a day`; `no Telegram → no_telegram and nothing is marked sent`; `no found jobs → nothing_new`.
  - notifier: `a found job that is practiced, sent, dropped or failed gets no outcome message`; `a found job with a question still gets the question at once`; `a found job hand-off is still sent`; `a shared job's outcome message is unchanged`.
- [ ] **Step 2: Run** `npx vitest run tests/search/digest.test.ts tests/telegram/notifier.test.ts` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit** `feat: send a daily telegram digest of found jobs`.

### Task 11: README and final checks

**Files:** Modify `README.md` (new `## Auto search` section). Test `tests/readmeSearch.test.ts` (same `section()` helper as `tests/readmePortal.test.ts`).

**Produces:** README section with, in this order: what it does and that it is off by default; "LinkedIn is never searched or opened"; `### Sources` (each board with its rule from D1 in one line, the "via" credit, Remotive idle while its robots.txt blocks `/api/*`, WWR may answer 403); `### Companies` (how the list works, that most big-company career sites have no public job feed and need web search); `### Web search costs` (USD 10 per 1,000 searches plus tokens, the daily budget, off by default); `### Turn it on` (open `http://127.0.0.1:4477/search`, tick "Search for jobs", set roles, Save, "Search now"); `### Safety` ("Practice mode and the daily caps apply to found jobs exactly as to shared ones", dedup, pacing and backoff); `### Telegram digest`.

- [ ] **Step 1: Write failing test** — `the README auto search section covers` each needle: `off by default`, `LinkedIn is never searched`, `### Sources`, `### Companies`, `### Web search costs`, `USD 10 per 1,000 searches`, `### Turn it on`, `/search`, `Practice mode and the daily caps apply to found jobs`, `### Telegram digest`.
- [ ] **Step 2: Run** `npx vitest run tests/readmeSearch.test.ts` — expect FAIL.
- [ ] **Step 3: Write the README section.**
- [ ] **Step 4: Verify everything:** `npx vitest run` (all pass), `npx tsc --noEmit` (no errors), boot check `npm start` with a temp `JOBAUTOMATE_DATA_DIR`: the log shows the running line, `GET /search` answers 200, and with search off no outgoing request is made (stop with Ctrl+C; shutdown log is clean).
- [ ] **Step 5: Commit** `docs: explain auto search in the readme`.

## Open questions for the owner (defaults used until answered)

1. **Remotive vs robots.txt.** Remotive's docs invite use of `/api/remote-jobs`, but its robots.txt says `Disallow: /api/*` for every agent. Default: respect robots.txt, so Remotive stays idle and the Search page says why. Alternative: treat a source's own published API docs as permission for that one endpoint.
2. **Big companies need paid web search.** Capgemini, Deloitte India and similar sites have no public job feed, so the MNC list only works with Claude web search turned on (about USD 0.01 per search, capped at 10 a day by default). Default: web search off; the page shows "needs web search" next to those companies.
