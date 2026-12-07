import { SetupRequiredError } from "../ai/types.js";
import type { Settings } from "../config/settings.js";
import { makeDedupKey } from "../db/jobs.js";
import { isLinkedIn } from "../intake/intake.js";
import { PipelineClosedError, exclusive, processJob, type PipelineDeps } from "../pipeline/processJob.js";
import { resolveCompanies } from "./companies.js";
import type { Connector, ConnectorResult } from "./connectors/types.js";
import { prefilter } from "./filter.js";
import type { SearchHttp } from "./http.js";
import { MIN_DESCRIPTION_CHARS, type readJobPage } from "./readPage.js";
import type { SearchRepo } from "./repo.js";
import { deriveSearchTerms, type SearchTerms } from "./terms.js";
import { listingToJobInput } from "./text.js";
import type { HitRow, Listing, SourceId, SourceState, SourceStatus } from "./types.js";
import { planWebSearch, searchesUsedBy, webFindToListing, type JobSearchAi } from "./webSearch.js";

export type SearchDeps = {
  pipeline: PipelineDeps;
  search: SearchRepo;
  http: SearchHttp;
  webSearch: JobSearchAi;
  connectors(search: Settings["search"]): Connector[];
  /** Must be called outside `exclusive`: its render step enters the pipeline queue itself. */
  readPage(url: string): ReturnType<typeof readJobPage>;
  now(): Date;
  random(): number;
};

export type SourceRun = {
  id: SourceId;
  label: string;
  status: SourceStatus;
  found: number;
  admitted: number;
  filtered: number;
  duplicates: number;
  deferred: number;
  failed: number;
};

export type SearchRunSummary = { sources: SourceRun[]; admittedJobIds: number[] };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** D3: the longest any source waits, whatever a backoff or a Retry-After asks for. */
const BACKOFF_CEILING_MS = 24 * HOUR_MS;
const FIRST_BACKOFF_MS = 30 * MINUTE_MS;
/** D3: a 403 is not retried for a day. */
const BLOCKED_WAIT_MS = 24 * HOUR_MS;
/** A listing whose page keeps failing for a passing reason is given up this long after it was first found. */
const PAGE_RETRY_WINDOW_MS = 3 * 24 * HOUR_MS;
const MAX_JITTER_MS = 10 * MINUTE_MS;
/** D5: web search runs at most once a day. */
const WEB_SEARCH_MIN_MINUTES = 1440;
const WEB_SEARCH_ID: SourceId = "websearch";
const WEB_SEARCH_LABEL = "Web search";

type Counts = Omit<SourceRun, "id" | "label" | "status">;
type HitOutcome = "seen" | "admitted" | "filtered" | "duplicate" | "deferred" | "failed";

function emptyCounts(): Counts {
  return { found: 0, admitted: 0, filtered: 0, duplicates: 0, deferred: 0, failed: 0 };
}

function count(counts: Counts, outcome: HitOutcome): void {
  if (outcome === "admitted") counts.admitted += 1;
  else if (outcome === "filtered") counts.filtered += 1;
  else if (outcome === "duplicate") counts.duplicates += 1;
  else if (outcome === "deferred") counts.deferred += 1;
  else if (outcome === "failed") counts.failed += 1;
}

function errorClass(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

function httpUrl(raw: string | null): URL | null {
  if (raw === null) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** An apply link that is not a fetchable http(s) URL, or is LinkedIn (D4), is dropped. */
function cleanApplyUrl(listing: Listing): Listing {
  const url = httpUrl(listing.applyUrl);
  const applyUrl = url && !isLinkedIn(url) ? listing.applyUrl : null;
  return applyUrl === listing.applyUrl ? listing : { ...listing, applyUrl };
}

function listingKey(listing: Listing): string {
  return makeDedupKey(listing.company, listing.title);
}

function localDayStart(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function localDayKey(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** D8 checks before a listing becomes a job; null when it may be admitted. */
function duplicateReason(listing: Listing, repo: PipelineDeps["repo"]): string | null {
  if (repo.findBySourceUrl(listing.url) !== null) return "same_url";
  const key = listingKey(listing);
  // Without a company (a web find that did not name one) the key would match unrelated jobs.
  if (!key.startsWith("|") && !key.endsWith("|") && repo.findByDedupKey(key, -1) !== null) return "same_job";
  return null;
}

/**
 * Turns a listing into a found job (D8), inside the pipeline queue so no run reads or writes jobs at
 * the same time. The job row and its hit are written in one transaction, so a failed hit write never
 * leaves a job without its hit (the next run would call that listing a duplicate of the orphan). A
 * deferred listing passes its stored hit, which is updated in one write (status and job id together:
 * the daily cap counts by the time the status was set); a fresh hit is inserted with its job id.
 */
async function admit(
  listing: Listing,
  deps: SearchDeps,
  existing: HitRow | null,
): Promise<{ jobId: number } | { status: "duplicate"; reason: string }> {
  return exclusive(async () => {
    const key = listingKey(listing);
    const reason = duplicateReason(listing, deps.pipeline.repo);
    if (reason !== null) {
      if (existing) deps.search.updateHit(existing.id, { status: "duplicate", reason });
      else deps.search.recordHit(listing, "duplicate", reason, key);
      return { status: "duplicate" as const, reason };
    }
    const input = listingToJobInput(listing);
    const jobId = deps.search.transaction(() => {
      const job = deps.pipeline.repo.insertJob({
        sourceKind: "url",
        sourceText: input.text,
        sourceUrl: listing.url,
        origin: "search",
      });
      if (existing) deps.search.updateHit(existing.id, { status: "admitted", reason: null, jobId: job.id });
      else deps.search.recordHit(listing, "admitted", null, key, job.id);
      return job.id;
    });
    return { jobId };
  });
}

/**
 * Admits one listing as a found job (inside `exclusive`). The caller starts `processJob` afterwards,
 * outside the queue callback.
 */
export function admitListing(
  listing: Listing,
  deps: SearchDeps,
): Promise<{ jobId: number } | { status: "duplicate"; reason: string }> {
  return admit(cleanApplyUrl(listing), deps, null);
}

/** Starts the pipeline for an admitted job without waiting; only the error class is ever logged. */
function startPipeline(jobId: number, listing: Listing, deps: SearchDeps): void {
  processJob(jobId, listingToJobInput(listing), deps.pipeline).catch((err: unknown) => {
    console.error(`Processing a found job failed (${errorClass(err)}).`);
  });
}

type RunContext = {
  deps: SearchDeps;
  search: Settings["search"];
  terms: SearchTerms;
  now: Date;
  dayStartIso: string;
  admittedThisRun: number;
  admittedJobIds: number[];
};

function overCap(ctx: RunContext): "over_run_cap" | "over_day_cap" | null {
  if (ctx.admittedThisRun >= ctx.search.maxNewJobsPerRun) return "over_run_cap";
  if (ctx.deps.search.countSince("admitted", ctx.dayStartIso) >= ctx.search.maxNewJobsPerDay) return "over_day_cap";
  return null;
}

/**
 * One listing through the runner's steps: seen, URL check, pre-filter, caps, page read, admission.
 * `existing` is the stored hit of a deferred listing; a fresh listing has none.
 */
async function handleListing(raw: Listing, ctx: RunContext, existing: HitRow | null): Promise<HitOutcome> {
  const { deps } = ctx;
  if (!existing && deps.search.hitSeen(raw.source, raw.externalId)) return "seen";
  let listing = cleanApplyUrl(raw);
  const key = listingKey(listing);

  const settle = (status: "filtered" | "failed" | "deferred", reason: string): HitOutcome => {
    if (existing) {
      if (existing.status !== status || existing.reason !== reason) deps.search.updateHit(existing.id, { status, reason });
    } else {
      deps.search.recordHit(listing, status, reason, key);
    }
    return status;
  };

  // An unparseable or non-web URL can be neither fetched nor shown as a link.
  if (httpUrl(listing.url) === null) return settle("failed", "bad_url");

  const filtered = prefilter(listing, ctx.terms, ctx.now);
  if (!filtered.pass) return settle("filtered", filtered.reason);

  const cap = overCap(ctx);
  if (cap !== null) return settle("deferred", cap);

  if (listing.text.trim().length < MIN_DESCRIPTION_CHARS) {
    // Outside the queue on purpose (D10): the browser fallback enters it by itself.
    const page = await deps.readPage(listing.url);
    if (!page.ok) {
      if (page.reason !== "transient") return settle("failed", `page_${page.reason}`);
      // A timeout or network blip is tried again on later runs, but not for ever: many listings have no
      // posting date for the age filter to retire them, and each failed render holds the browser queue.
      const givenUp = existing !== null && ctx.now.getTime() - Date.parse(existing.foundAt) >= PAGE_RETRY_WINDOW_MS;
      return settle(givenUp ? "failed" : "deferred", "page_transient");
    }
    listing = { ...listing, text: page.text };
  }

  const result = await admit(listing, deps, existing);
  if ("status" in result) return "duplicate";
  ctx.admittedThisRun += 1;
  ctx.admittedJobIds.push(result.jobId);
  startPipeline(result.jobId, listing, deps);
  return "admitted";
}

/** A deferred hit that threw is taken out of the queue; if even that write fails, the run still goes on. */
function markFailed(hit: HitRow, deps: SearchDeps): void {
  try {
    deps.search.updateHit(hit.id, { status: "failed", reason: "admit_error" });
  } catch (err) {
    console.error(`Marking a search result failed did not work (${errorClass(err)}).`);
  }
}

/** Listings that were over a cap on an earlier run go first, oldest first (D8). */
async function admitDeferred(ctx: RunContext): Promise<void> {
  const tried = new Set<number>();
  for (;;) {
    if (overCap(ctx) !== null) return;
    const room = ctx.search.maxNewJobsPerRun - ctx.admittedThisRun;
    const batch = ctx.deps.search.deferredHits(room + tried.size).filter((hit) => !tried.has(hit.id));
    if (batch.length === 0) return;
    for (const hit of batch) {
      tried.add(hit.id);
      let outcome: HitOutcome;
      try {
        outcome = await handleListing(hit.listing, ctx, hit);
      } catch (err) {
        if (err instanceof PipelineClosedError) throw err;
        // This hit is first in line on every run: left deferred, one bad row would stop every later search.
        console.error(`Admitting a deferred search result failed (${errorClass(err)}).`);
        markFailed(hit, ctx.deps);
        continue;
      }
      // Stop only when a cap is reached; a page that could not be read this time must not hold up the hits behind it.
      if (outcome === "deferred" && overCap(ctx) !== null) return;
    }
  }
}

function backoffMs(failures: number): number {
  return Math.min(FIRST_BACKOFF_MS * 2 ** Math.max(failures - 1, 0), BACKOFF_CEILING_MS);
}

/**
 * D3 and D5: when a source may run again. A good run waits max(everyHours, source minimum); a failed
 * one waits for its backoff (never less than the source minimum). Jitter spreads runs out.
 */
function nextState(
  previous: SourceState | null,
  id: SourceId,
  minIntervalMinutes: number,
  result: { status: SourceStatus; detail: string | null; retryAfterMs?: number; found: number },
  ctx: RunContext,
  // When this source's own answer came back: a long run must not shorten its Retry-After or minimum gap.
  answeredAt: Date,
): SourceState {
  const nowMs = answeredAt.getTime();
  const minimumMs = minIntervalMinutes * MINUTE_MS;
  const normalMs = Math.max(ctx.search.everyHours * HOUR_MS, minimumMs);
  let failures = previous?.consecutiveFailures ?? 0;
  let waitMs: number;
  switch (result.status) {
    case "ok":
    case "not_modified":
      failures = 0;
      waitMs = normalMs;
      break;
    case "error":
    case "unexpected_shape":
      failures += 1;
      waitMs = Math.max(backoffMs(failures), minimumMs);
      break;
    case "rate_limited":
      waitMs = Math.max(Math.min(result.retryAfterMs ?? HOUR_MS, BACKOFF_CEILING_MS), minimumMs);
      break;
    case "blocked":
      waitMs = Math.max(BLOCKED_WAIT_MS, minimumMs);
      break;
    default:
      // blocked_robots and the rest: the robots.txt cache decides when a request is tried again.
      waitMs = normalMs;
  }
  const jitter = Math.floor(ctx.deps.random() * MAX_JITTER_MS);
  return {
    sourceId: id,
    lastRunAt: answeredAt.toISOString(),
    nextRunAt: new Date(nowMs + waitMs + jitter).toISOString(),
    lastStatus: result.status,
    lastDetail: result.detail,
    foundLastRun: result.found,
    consecutiveFailures: failures,
  };
}

/** True while a failure or a server's request to wait still holds the source back. */
function holdingBack(state: SourceState): boolean {
  return state.consecutiveFailures > 0 || state.lastStatus === "rate_limited" || state.lastStatus === "blocked";
}

/** D5: due when next_run_at has passed. "Search now" ignores everyHours, never the source minimum or a backoff. */
function isDue(state: SourceState | null, minIntervalMinutes: number, ctx: RunContext, manual: boolean): boolean {
  if (state === null || state.nextRunAt === null) return true;
  // Read the clock now, not at run start: earlier sources may have taken a long time.
  const nowMs = ctx.deps.now().getTime();
  if (nowMs >= Date.parse(state.nextRunAt)) return true;
  if (!manual || holdingBack(state) || state.lastRunAt === null) return false;
  return nowMs >= Date.parse(state.lastRunAt) + minIntervalMinutes * MINUTE_MS;
}

/**
 * The HTTP client saves a URL's ETag / Last-Modified as soon as the answer arrives, before the
 * connector has read it. When the connector then cannot read the answer, or the runner stops before
 * every listing is recorded (shutdown, a write error), those validators are wiped, or every later run
 * would get "304 not modified" and never see the listings.
 */
function trackingHttp(http: SearchHttp): { http: SearchHttp; forget(repo: SearchRepo): void } {
  const asked = new Set<string>();
  return {
    http: {
      get: (url, opts) => {
        if (opts?.conditional === true) asked.add(url);
        return http.get(url, opts);
      },
      postJson: (url, body) => http.postJson(url, body),
    },
    forget: (repo) => {
      // Called on failure paths: a write error here must not hide the error (or the shutdown) being handled.
      try {
        for (const url of asked) repo.saveValidators(url, { etag: null, lastModified: null });
      } catch (err) {
        console.error(`Forgetting search validators failed (${errorClass(err)}).`);
      }
    },
  };
}

async function runConnector(connector: Connector, ctx: RunContext): Promise<SourceRun> {
  const { deps } = ctx;
  const counts = emptyCounts();
  const tracked = trackingHttp(deps.http);
  let result: ConnectorResult;
  let threw = false;
  try {
    result = await connector.fetch({
      http: tracked.http,
      terms: ctx.terms,
      now: ctx.now,
      // Detail requests (Workday) are only made for listings that would get past the pre-filter and are new.
      keep: (listing) =>
        prefilter(listing, ctx.terms, ctx.now).pass && !deps.search.hitSeen(listing.source, listing.externalId),
    });
  } catch (err) {
    if (err instanceof PipelineClosedError) {
      tracked.forget(deps.search);
      throw err;
    }
    console.error(`A search source failed (${errorClass(err)}).`);
    threw = true;
    result = { status: "error", listings: [], detail: errorClass(err) };
  }
  const answeredAt = deps.now();
  if (threw || result.status === "unexpected_shape") tracked.forget(deps.search);

  // A late failure still hands back what it read before it stopped; those listings are kept.
  counts.found = result.listings.length;
  let status = result.status;
  let detail = result.detail ?? null;
  try {
    for (const listing of result.listings) count(counts, await handleListing(listing, ctx, null));
  } catch (err) {
    // The listings after this one were never recorded. With the validators kept, the next run would get
    // "304 not modified" and never see them again, so they are wiped and the next run reads everything.
    tracked.forget(deps.search);
    if (err instanceof PipelineClosedError) throw err;
    console.error(`Recording search results failed (${errorClass(err)}).`);
    status = "error";
    detail = errorClass(err);
  }

  const previous = deps.search.sourceState(connector.id);
  deps.search.saveSourceState(
    nextState(
      previous,
      connector.id,
      connector.minIntervalMinutes,
      { status, detail, ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}), found: counts.found },
      ctx,
      answeredAt,
    ),
  );
  return { id: connector.id, label: connector.label, status, ...counts };
}

async function runWebSearch(ctx: RunContext, manual: boolean): Promise<SourceRun | null> {
  const { deps, search } = ctx;
  if (!search.webSearch.enabled) return null;
  const previous = deps.search.sourceState(WEB_SEARCH_ID);
  if (!isDue(previous, WEB_SEARCH_MIN_MINUTES, ctx, manual)) return null;

  const usedKey = `websearch_used:${localDayKey(ctx.now)}`;
  const usedToday = Number(deps.search.meta(usedKey) ?? "0") || 0;
  const plan = planWebSearch(search, resolveCompanies(search.companies).webTargets, usedToday);
  // Today's budget is spent: nothing is asked, and the source stays due for tomorrow.
  if (plan === null) return null;

  const counts = emptyCounts();
  let status: SourceStatus = "ok";
  let detail: string | null = null;
  let answeredAt: Date | null = null;
  try {
    const { finds, searchesUsed } = await deps.webSearch.findJobs(plan, ctx.terms);
    answeredAt = deps.now();
    deps.search.setMeta(usedKey, String(usedToday + searchesUsed));
    counts.found = finds.length;
    // Finds carry no description, so each page is read (D10) before admission.
    for (const find of finds) count(counts, await handleListing(webFindToListing(find, ""), ctx, null));
  } catch (err) {
    if (err instanceof PipelineClosedError) throw err;
    // Searches billed before the failure still count, so the daily budget is never under-counted.
    const billed = searchesUsedBy(err);
    if (billed > 0) deps.search.setMeta(usedKey, String(usedToday + billed));
    status = "error";
    detail = err instanceof SetupRequiredError ? "setup_required" : errorClass(err);
    console.error(`Web search failed (${errorClass(err)}).`);
  }
  deps.search.saveSourceState(nextState(previous, WEB_SEARCH_ID, WEB_SEARCH_MIN_MINUTES, { status, detail, found: counts.found }, ctx, answeredAt ?? deps.now()));
  return { id: WEB_SEARCH_ID, label: WEB_SEARCH_LABEL, status, ...counts };
}

/** Records that a source was skipped for lack of search terms, without touching its schedule. */
function markNoTerms(id: SourceId, label: string, deps: SearchDeps): SourceRun {
  const previous = deps.search.sourceState(id);
  deps.search.saveSourceState({
    sourceId: id,
    lastRunAt: previous?.lastRunAt ?? null,
    nextRunAt: previous?.nextRunAt ?? null,
    lastStatus: "no_search_terms",
    lastDetail: null,
    foundLastRun: 0,
    consecutiveFailures: previous?.consecutiveFailures ?? 0,
  });
  return { id, label, status: "no_search_terms", ...emptyCounts() };
}

/**
 * One search run (D5–D8): deferred listings first, then every due source, then web search. Sources
 * run one after another, so the HTTP client never has two requests to one site in flight. Found jobs
 * go through the same pipeline (triage, fact check, caps, practice mode) as shared ones.
 */
export async function runSearch(deps: SearchDeps, opts: { manual: boolean }): Promise<SearchRunSummary> {
  const search = deps.pipeline.getSettings().search;
  if (!search.enabled) return { sources: [], admittedJobIds: [] };

  const connectors = deps.connectors(search);
  const terms = deriveSearchTerms(deps.pipeline.getProfile(), search);
  if (terms.roles.length === 0) {
    const sources = connectors.map((c) => markNoTerms(c.id, c.label, deps));
    if (search.webSearch.enabled) sources.push(markNoTerms(WEB_SEARCH_ID, WEB_SEARCH_LABEL, deps));
    return { sources, admittedJobIds: [] };
  }

  const now = deps.now();
  const ctx: RunContext = {
    deps,
    search,
    terms,
    now,
    dayStartIso: localDayStart(now).toISOString(),
    admittedThisRun: 0,
    admittedJobIds: [],
  };
  const sources: SourceRun[] = [];
  try {
    await admitDeferred(ctx);
    for (const connector of connectors) {
      if (!isDue(deps.search.sourceState(connector.id), connector.minIntervalMinutes, ctx, opts.manual)) continue;
      sources.push(await runConnector(connector, ctx));
    }
    const web = await runWebSearch(ctx, opts.manual);
    if (web) sources.push(web);
  } catch (err) {
    // The app is shutting down: stop here, nothing more is admitted.
    if (!(err instanceof PipelineClosedError)) throw err;
  }
  return { sources, admittedJobIds: ctx.admittedJobIds };
}
