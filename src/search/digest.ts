import { TriageSchema } from "../ai/types.js";
import { DEFAULT_SETTINGS, type Settings } from "../config/settings.js";
import type { JobRepo, JobRow, JobState } from "../db/jobs.js";
import { buildConnectors } from "./connectors/index.js";
import type { SearchRepo } from "./repo.js";
import { REMOTE_SOURCE_IDS, type SourceId, type SourceStatus } from "./types.js";

/**
 * The daily Telegram digest of jobs found by auto search (D12). Found jobs get no per-job outcome
 * message; instead, once a day after `search.digest.hour` (local time), one plain-text message lists
 * the found jobs that finished triage since the last digest. It is marked sent only after Telegram
 * took it, so a digest that could not go out (no bot, no bound chat) is tried again on a later tick.
 *
 * The message carries company, role, fit, state, the board's name and the local job page path:
 * never the job post, an apply link with tokens, or anything secret.
 */

export type DigestData = {
  matches: { jobId: number; company: string; role: string; fit: number; state: JobState; via: string }[];
  /** Dropped found jobs by reason code (the reason text before its first `:`, such as `low_fit`). */
  dropped: Record<string, number>;
  filteredBeforeAi: number;
  problemSources: { label: string; status: SourceStatus }[];
};

export type DigestDeps = {
  repo: JobRepo;
  search: SearchRepo;
  fitThreshold: number;
  /**
   * The name a source is shown under, or null for a source the settings no longer use (it is left
   * out). Without it, the free boards and web search get their own names and others show their id.
   */
  sourceLabel?(id: SourceId): string | null;
};

export type DigestResult = "sent" | "not_due" | "nothing_new" | "no_telegram";

export const DIGEST_SENT_KEY = "digest_sent_at";
/** The newest `updated_at` the last sent digest covered; the next one lists only jobs changed after it. */
export const DIGEST_SINCE_KEY = "digest_since";
/**
 * Set (to the send time) for every job a sent digest counted, as a match or as dropped. A job changes
 * state after it was listed (parked for the daily cap today, sent tomorrow), which moves its
 * `updated_at` past the mark; this keeps it out of every later digest.
 */
export function digestListedKey(jobId: number): string {
  return `digest_listed:${jobId}`;
}

const EPOCH = new Date(0).toISOString();
const MAX_CHARS = 4000;
const MAX_LINES = 15;
const WEB_SEARCH_LABEL = "Web search";

const PROBLEM_STATUSES: ReadonlySet<SourceStatus> = new Set(["blocked", "blocked_robots", "rate_limited", "error", "unexpected_shape"]);

const STATUS_TEXT: Partial<Record<SourceStatus, string>> = {
  blocked_robots: "blocked by robots.txt",
  rate_limited: "rate limited",
  unexpected_shape: "unexpected response",
};

// Shown first, in this order; any other reason code follows alphabetically.
const DROP_ORDER = ["low_fit", "duplicate"];

function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function readTriage(job: JobRow): { company: string; role: string; fitScore: number } | null {
  if (job.triageJson === null) return null;
  try {
    const parsed = TriageSchema.safeParse(JSON.parse(job.triageJson));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function dropCode(reason: string | null): string {
  const code = (reason ?? "").split(":")[0]?.trim() ?? "";
  return code === "" ? "other" : code;
}

/** Names for every free board (on by default or not) and web search, taken from the connectors themselves. */
function defaultLabels(): Map<string, string> {
  const allBoards = Object.fromEntries(REMOTE_SOURCE_IDS.map((id) => [id, true])) as Settings["search"]["sources"];
  const labels = new Map<string, string>(
    buildConnectors({ ...DEFAULT_SETTINGS.search, sources: allBoards }).map((c) => [c.id, c.label]),
  );
  labels.set("websearch", WEB_SEARCH_LABEL);
  return labels;
}

/** Labels of the sources the current settings use; any other source is left out of the digest. */
export function sourceLabelsFrom(search: Settings["search"]): (id: SourceId) => string | null {
  const labels = new Map<string, string>(buildConnectors(search).map((c) => [c.id.toLowerCase(), c.label]));
  if (search.webSearch.enabled) labels.set("websearch", WEB_SEARCH_LABEL);
  return (id) => labels.get(id.toLowerCase()) ?? null;
}

/** The digest, and the ids of the jobs it counts (marked listed once it is sent). */
function digestOf(jobs: JobRow[], deps: DigestDeps, sinceIso: string): { data: DigestData; counted: number[] } | null {
  const triaged = jobs
    .filter((job) => job.state !== "new" && deps.search.meta(digestListedKey(job.id)) === null)
    .map((job) => ({ job, triage: readTriage(job) }));
  if (!triaged.some((t) => t.triage !== null)) return null;

  const matches: DigestData["matches"] = [];
  const dropped: Record<string, number> = {};
  const counted: number[] = [];
  for (const { job, triage } of triaged) {
    if (job.state === "dropped") {
      const code = dropCode(job.reason);
      dropped[code] = (dropped[code] ?? 0) + 1;
      counted.push(job.id);
      continue;
    }
    if (triage === null || triage.fitScore < deps.fitThreshold) continue;
    counted.push(job.id);
    matches.push({
      jobId: job.id,
      company: triage.company,
      role: triage.role,
      fit: triage.fitScore,
      state: job.state,
      via: deps.search.hitForJob(job.id)?.listing.sourceLabel ?? "auto search",
    });
  }
  matches.sort((a, b) => b.fit - a.fit || a.jobId - b.jobId);

  const fallback = deps.sourceLabel === undefined ? defaultLabels() : null;
  const labelOf = (id: SourceId): string | null => (deps.sourceLabel ? deps.sourceLabel(id) : (fallback?.get(id) ?? id));
  const problemSources: DigestData["problemSources"] = [];
  for (const source of deps.search.listSourceStates()) {
    if (source.lastStatus === null || !PROBLEM_STATUSES.has(source.lastStatus)) continue;
    const label = labelOf(source.sourceId);
    if (label !== null) problemSources.push({ label, status: source.lastStatus });
  }

  return { data: { matches, dropped, filteredBeforeAi: deps.search.countSince("filtered", sinceIso), problemSources }, counted };
}

/**
 * What the digest would say about found jobs that changed after `sinceIso` and that no sent digest
 * counted yet. Null when none of them finished triage (jobs still `new` wait for a later digest).
 */
export function buildDigest(deps: DigestDeps, sinceIso: string): DigestData | null {
  return digestOf(deps.repo.listFoundSince(sinceIso), deps, sinceIso)?.data ?? null;
}

function dropLabel(code: string): string {
  return code.replace(/_/g, " ");
}

/** The digest as one plain-text Telegram message, at most 4000 characters. */
export function formatDigest(d: DigestData): string {
  const lines = [`New job matches (${d.matches.length})`];
  const ordered = [...d.matches].sort((a, b) => b.fit - a.fit || a.jobId - b.jobId);
  for (const m of ordered.slice(0, MAX_LINES)) {
    lines.push(
      `• ${oneLine(m.company, 60)} - ${oneLine(m.role, 60)} (fit ${Math.round(m.fit)}, via ${oneLine(m.via, 40)}) — ${m.state} /jobs/${m.jobId}`,
    );
  }
  if (ordered.length > MAX_LINES) lines.push(`…and ${ordered.length - MAX_LINES} more on the Search page`);

  const codes = Object.keys(d.dropped)
    .filter((code) => (d.dropped[code] ?? 0) > 0)
    .sort((a, b) => {
      const ia = DROP_ORDER.indexOf(a);
      const ib = DROP_ORDER.indexOf(b);
      if (ia !== -1 || ib !== -1) return (ia === -1 ? DROP_ORDER.length : ia) - (ib === -1 ? DROP_ORDER.length : ib);
      return a.localeCompare(b);
    });
  const droppedTotal = codes.reduce((sum, code) => sum + (d.dropped[code] ?? 0), 0);
  if (droppedTotal > 0 || d.filteredBeforeAi > 0) {
    const detail = codes.length > 0 ? ` (${codes.map((code) => `${dropLabel(code)} ${d.dropped[code] ?? 0}`).join(", ")})` : "";
    lines.push(`Also looked at: ${droppedTotal} dropped${detail}, ${d.filteredBeforeAi} filtered before AI`);
  }

  if (d.problemSources.length > 0) {
    const list = d.problemSources.map((p) => `${oneLine(p.label, 60)} (${STATUS_TEXT[p.status] ?? p.status})`).join(", ");
    lines.push(`Sources with problems: ${list}`);
  }

  const text = lines.join("\n");
  return text.length <= MAX_CHARS ? text : `${text.slice(0, MAX_CHARS - 1)}…`;
}

/** Due when the digest is on, the local hour has reached `digest.hour`, and none was sent yet this local day. */
export function digestDue(now: Date, digest: Settings["search"]["digest"], lastSentIso: string | null): boolean {
  if (!digest.enabled || now.getHours() < digest.hour) return false;
  if (lastSentIso === null) return true;
  const last = Date.parse(lastSentIso);
  if (Number.isNaN(last)) return true;
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return last < startOfToday;
}

/**
 * Sends the digest when it is due and there is something to say. The sent time, the `since` mark and
 * the per-job "listed" marks are stored only after `send` reports success, so a digest Telegram could
 * not take stays due and lists the same jobs next time. A `send` that throws (a network error) is
 * passed on, also with nothing marked.
 */
export async function runDigestIfDue(deps: {
  repo: JobRepo;
  search: SearchRepo;
  getSettings(): Settings;
  send(text: string): Promise<boolean>;
  now(): Date;
}): Promise<DigestResult> {
  const now = deps.now();
  const settings = deps.getSettings();
  if (!digestDue(now, settings.search.digest, deps.search.meta(DIGEST_SENT_KEY))) return "not_due";

  const since = deps.search.meta(DIGEST_SINCE_KEY) ?? EPOCH;
  // Read once: the mark below covers exactly the rows this digest was built from.
  const jobs = deps.repo.listFoundSince(since);
  const digest = digestOf(
    jobs,
    { repo: deps.repo, search: deps.search, fitThreshold: settings.fitThreshold, sourceLabel: sourceLabelsFrom(settings.search) },
    since,
  );
  if (digest === null) return "nothing_new";
  // `updated_at` comes from the database clock, not `now`, so the mark is taken from the rows themselves.
  const mark = jobs.reduce((max, job) => (job.updatedAt > max ? job.updatedAt : max), since);

  if (!(await deps.send(formatDigest(digest.data)))) return "no_telegram";
  const sentAt = now.toISOString();
  deps.search.transaction(() => {
    for (const jobId of digest.counted) deps.search.setMeta(digestListedKey(jobId), sentAt);
    deps.search.setMeta(DIGEST_SENT_KEY, sentAt);
    deps.search.setMeta(DIGEST_SINCE_KEY, mark);
  });
  return "sent";
}
