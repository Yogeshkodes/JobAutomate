import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { HitRow, HitStatus, Listing, SourceId, SourceState, SourceStatus } from "./types.js";

type Raw = Record<string, unknown>;

type HitPatch = { status?: HitStatus; reason?: string | null; jobId?: number | null };

export type Validators = { etag: string | null; lastModified: string | null };
export type RobotsEntry = { status: number; body: string | null; fetchedAt: string };

// Loose on purpose: enough to keep a hand-edited or truncated row from crashing the runner or the Search page.
const StoredListingSchema = z.looseObject({
  source: z.string(),
  sourceLabel: z.string(),
  externalId: z.string(),
  url: z.string(),
  applyUrl: z.string().nullable(),
  company: z.string(),
  title: z.string(),
  location: z.string().nullable(),
  remote: z.boolean().nullable(),
  postedAt: z.string().nullable(),
  text: z.string(),
  applyPolicy: z.enum(["any", "listing_only"]),
});

function parseListing(json: unknown): Listing | null {
  if (typeof json !== "string") return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  const parsed = StoredListingSchema.safeParse(value);
  return parsed.success ? (parsed.data as Listing) : null;
}

/** Null when the stored listing is unreadable; callers skip such rows. */
function toHit(r: Raw): HitRow | null {
  const listing = parseListing(r["listing_json"]);
  if (listing === null) return null;
  return {
    id: r["id"] as number,
    source: r["source"] as SourceId,
    externalId: r["external_id"] as string,
    listing,
    dedupKey: r["dedup_key"] as string,
    status: r["status"] as HitStatus,
    reason: r["reason"] as string | null,
    jobId: r["job_id"] as number | null,
    foundAt: r["found_at"] as string,
    updatedAt: r["updated_at"] as string,
  };
}

function toSourceState(r: Raw): SourceState {
  return {
    sourceId: r["source_id"] as SourceId,
    lastRunAt: r["last_run_at"] as string | null,
    nextRunAt: r["next_run_at"] as string | null,
    lastStatus: r["last_status"] as SourceStatus | null,
    lastDetail: r["last_detail"] as string | null,
    foundLastRun: (r["found_last_run"] as number | null) ?? 0,
    consecutiveFailures: r["consecutive_failures"] as number,
  };
}

/** Storage for auto search: seen listings, per-source schedule, HTTP validators, robots.txt cache, small key/value state. */
export class SearchRepo {
  constructor(private readonly db: DatabaseSync) {}

  /** True when this (source, externalId) was recorded before, whatever happened to it. */
  hitSeen(source: SourceId, externalId: string): boolean {
    const row = this.db.prepare("SELECT 1 AS hit FROM search_hits WHERE source = ? AND external_id = ?").get(source, externalId);
    return row !== undefined;
  }

  /**
   * Runs `fn` in one transaction: everything it writes is kept, or nothing is. `fn` must be synchronous.
   * The job repo shares this database, so job rows written inside are covered too.
   */
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    let result: T;
    try {
      result = fn();
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.db.exec("COMMIT");
    return result;
  }

  /** Records a listing once; a second insert of the same (source, externalId) throws (UNIQUE). */
  recordHit(listing: Listing, status: HitStatus, reason: string | null, dedupKey: string, jobId: number | null = null): HitRow {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO search_hits (source, external_id, url, apply_url, company, title, location, remote, posted_at,
           dedup_key, apply_policy, listing_json, status, reason, job_id, found_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        listing.source,
        listing.externalId,
        listing.url,
        listing.applyUrl,
        listing.company,
        listing.title,
        listing.location,
        listing.remote === null ? null : listing.remote ? 1 : 0,
        listing.postedAt,
        dedupKey,
        listing.applyPolicy,
        JSON.stringify(listing),
        status,
        reason,
        jobId,
        now,
        now,
      );
    return this.mustGetHit(Number(res.lastInsertRowid));
  }

  /** Changes only the fields present in the patch (a `null` reason or job id is written as NULL). */
  updateHit(id: number, patch: HitPatch): HitRow {
    const current = this.db.prepare("SELECT status FROM search_hits WHERE id = ?").get(id);
    if (!current) throw new Error(`Search hit ${id} not found`);
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      values.push(patch.status);
    }
    if (patch.reason !== undefined) {
      sets.push("reason = ?");
      values.push(patch.reason);
    }
    if (patch.jobId !== undefined) {
      sets.push("job_id = ?");
      values.push(patch.jobId);
    }
    // updated_at means "when the status was last set": countSince relies on it for the daily cap.
    if (patch.status !== undefined && patch.status !== current["status"]) {
      sets.push("updated_at = ?");
      values.push(new Date().toISOString());
    }
    if (sets.length > 0) this.db.prepare(`UPDATE search_hits SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    return this.mustGetHit(id);
  }

  /**
   * Listings that were over a cap, oldest first, so they are admitted before newer finds.
   * A deferred row whose listing can't be read is marked failed so it never blocks the queue.
   */
  deferredHits(limit: number): HitRow[] {
    const out: HitRow[] = [];
    const broken: number[] = [];
    const rows = this.db.prepare("SELECT * FROM search_hits WHERE status = 'deferred' ORDER BY id ASC").iterate();
    for (const row of rows) {
      if (out.length >= limit) break;
      const hit = toHit(row);
      if (hit) out.push(hit);
      else broken.push(row["id"] as number);
    }
    // Written after the read finishes, so the open cursor never sees its own table change.
    for (const id of broken) this.markBroken(id);
    return out;
  }

  /**
   * Hits whose status was last set at or after `sinceIso`. It reads `updated_at`, not `found_at`, so a
   * listing deferred yesterday and admitted today counts toward today's admission cap.
   */
  countSince(status: HitStatus, sinceIso: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM search_hits WHERE status = ? AND updated_at >= ?")
      .get(status, sinceIso) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /** Newest first. */
  recentHits(limit: number): HitRow[] {
    const out: HitRow[] = [];
    for (const row of this.db.prepare("SELECT * FROM search_hits ORDER BY id DESC").iterate()) {
      if (out.length >= limit) break;
      const hit = toHit(row);
      if (hit) out.push(hit);
    }
    return out;
  }

  hitForJob(jobId: number): HitRow | null {
    const row = this.db.prepare("SELECT * FROM search_hits WHERE job_id = ? ORDER BY id ASC LIMIT 1").get(jobId);
    return row ? toHit(row) : null;
  }

  private markBroken(id: number): void {
    this.db
      .prepare("UPDATE search_hits SET status = 'failed', reason = 'bad_listing', updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
  }

  sourceState(id: SourceId): SourceState | null {
    const row = this.db.prepare("SELECT * FROM search_sources WHERE source_id = ?").get(id);
    return row ? toSourceState(row) : null;
  }

  saveSourceState(s: SourceState): void {
    this.db
      .prepare(
        `INSERT INTO search_sources (source_id, last_run_at, next_run_at, last_status, last_detail, found_last_run, consecutive_failures)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_id) DO UPDATE SET last_run_at = excluded.last_run_at, next_run_at = excluded.next_run_at,
           last_status = excluded.last_status, last_detail = excluded.last_detail,
           found_last_run = excluded.found_last_run, consecutive_failures = excluded.consecutive_failures`,
      )
      .run(s.sourceId, s.lastRunAt, s.nextRunAt, s.lastStatus, s.lastDetail, s.foundLastRun, s.consecutiveFailures);
  }

  listSourceStates(): SourceState[] {
    return this.db.prepare("SELECT * FROM search_sources ORDER BY source_id ASC").all().map(toSourceState);
  }

  validators(url: string): Validators | null {
    const row = this.db.prepare("SELECT etag, last_modified FROM http_validators WHERE url = ?").get(url);
    if (!row) return null;
    return { etag: row["etag"] as string | null, lastModified: row["last_modified"] as string | null };
  }

  saveValidators(url: string, v: Validators): void {
    this.db
      .prepare(
        `INSERT INTO http_validators (url, etag, last_modified, saved_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET etag = excluded.etag, last_modified = excluded.last_modified, saved_at = excluded.saved_at`,
      )
      .run(url, v.etag, v.lastModified, new Date().toISOString());
  }

  robots(origin: string): RobotsEntry | null {
    const row = this.db.prepare("SELECT status, body, fetched_at FROM robots_cache WHERE origin = ?").get(origin);
    if (!row) return null;
    return { status: row["status"] as number, body: row["body"] as string | null, fetchedAt: row["fetched_at"] as string };
  }

  saveRobots(origin: string, r: RobotsEntry): void {
    this.db
      .prepare(
        `INSERT INTO robots_cache (origin, status, body, fetched_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(origin) DO UPDATE SET status = excluded.status, body = excluded.body, fetched_at = excluded.fetched_at`,
      )
      .run(origin, r.status, r.body, r.fetchedAt);
  }

  meta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM search_meta WHERE key = ?").get(key);
    return row ? (row["value"] as string) : null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO search_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  private mustGetHit(id: number): HitRow {
    const row = this.db.prepare("SELECT * FROM search_hits WHERE id = ?").get(id);
    if (!row) throw new Error(`Search hit ${id} not found`);
    const hit = toHit(row);
    if (!hit) throw new Error(`Search hit ${id} has an unreadable listing`);
    return hit;
  }
}
