import type { DatabaseSync } from "node:sqlite";

export type Channel = "email" | "form" | "portal";

export type JobState =
  | "new"
  | "dropped"
  | "needs_input"
  | "needs_user"
  | "ready"
  | "sent"
  | "practiced"
  | "failed"
  | "expired";

export type JobRow = {
  id: number;
  sourceKind: "text" | "url" | "image";
  sourceText: string;
  sourceUrl: string | null;
  dedupKey: string | null;
  state: JobState;
  reason: string | null;
  triageJson: string | null;
  pendingQuestion: string | null;
  /** Machine-readable details of the pending question (JSON, see pipeline/processJob.ts); null otherwise. */
  pendingData: string | null;
  /** How many times this job's draft email failed the fact check. Never reset. */
  factCheckRounds: number;
  /**
   * When the user was last reminded about this job (Telegram sweep); null if never. Cleared by
   * `JobRepo.update` whenever the job starts waiting on something new (see `stateChangedAt`).
   */
  remindedAt: string | null;
  /**
   * When the job last started waiting on something new: set at insert and by `JobRepo.update` on a
   * real state change, or when a needs_input job is given a different question (so a user who is
   * answering a form question by question is not expired for the age of the first one). Null only
   * on rows that predate migration 4: readers use `waitingSince`, which falls back to `updatedAt`.
   */
  stateChangedAt: string | null;
  /** `search`: found by auto search; `user`: pasted, sent from the extension or from Telegram. */
  origin: "user" | "search";
  createdAt: string;
  updatedAt: string;
};

export type ApplicationRow = {
  id: number;
  jobId: number;
  channel: Channel;
  target: string;
  /**
   * `submitting`: written just before a real form click (I1). A crash leaves it behind, and the
   * next start turns it into an unconfirmed failure, because the application may have gone out.
   */
  status: "sent" | "practiced" | "failed" | "submitting";
  payloadJson: string;
  error: string | null;
  createdAt: string;
};

type ApplicationPatch = Partial<Pick<ApplicationRow, "status" | "payloadJson" | "error">>;

type JobPatch = Partial<
  Pick<
    JobRow,
    "state" | "reason" | "triageJson" | "pendingQuestion" | "pendingData" | "factCheckRounds" | "dedupKey" | "sourceText" | "remindedAt"
  >
>;

const PATCH_COLUMNS: Record<keyof JobPatch, string> = {
  state: "state",
  reason: "reason",
  triageJson: "triage_json",
  pendingQuestion: "pending_question",
  pendingData: "pending_data",
  factCheckRounds: "fact_check_rounds",
  dedupKey: "dedup_key",
  sourceText: "source_text",
  remindedAt: "reminded_at",
};

/** When the job started waiting on its current state; rows without `stateChangedAt` use `updatedAt`. */
export function waitingSince(job: Pick<JobRow, "stateChangedAt" | "updatedAt">): string {
  return job.stateChangedAt ?? job.updatedAt;
}

/** Same company + role written with different case, spacing or punctuation gives the same key. */
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();

// Legal-form suffixes vary between posts for the same employer ("Acme Inc." vs "Acme"),
// so they are dropped from the company part of the key.
const COMPANY_SUFFIX_RE =
  /(?:\s+(?:inc|incorporated|ltd|limited|llc|llp|plc|corp|corporation|co|company|pvt|private|gmbh|pte))+$/;

export function makeDedupKey(company: string, role: string): string {
  const companyKey = norm(company).replace(COMPANY_SUFFIX_RE, "").trim();
  return `${companyKey}|${norm(role)}`;
}

/** Whitespace- and case-insensitive form of a post, used to spot an exact re-paste. */
export function normaliseSourceText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

// Fixed literals, never user input, so interpolating them into SQL is safe.
const countedStatuses = (includePracticed: boolean): string =>
  includePracticed ? "'sent', 'practiced'" : "'sent'";

type Raw = Record<string, unknown>;

function toJob(r: Raw): JobRow {
  return {
    id: r["id"] as number,
    sourceKind: r["source_kind"] as JobRow["sourceKind"],
    sourceText: r["source_text"] as string,
    sourceUrl: r["source_url"] as string | null,
    dedupKey: r["dedup_key"] as string | null,
    state: r["state"] as JobState,
    reason: r["reason"] as string | null,
    triageJson: r["triage_json"] as string | null,
    pendingQuestion: r["pending_question"] as string | null,
    pendingData: r["pending_data"] as string | null,
    factCheckRounds: r["fact_check_rounds"] as number,
    remindedAt: (r["reminded_at"] as string | null | undefined) ?? null,
    stateChangedAt: (r["state_changed_at"] as string | null | undefined) ?? null,
    origin: (r["origin"] as JobRow["origin"] | null | undefined) ?? "user",
    createdAt: r["created_at"] as string,
    updatedAt: r["updated_at"] as string,
  };
}

function toApplication(r: Raw): ApplicationRow {
  return {
    id: r["id"] as number,
    jobId: r["job_id"] as number,
    channel: r["channel"] as ApplicationRow["channel"],
    target: r["target"] as string,
    status: r["status"] as ApplicationRow["status"],
    payloadJson: r["payload_json"] as string,
    error: r["error"] as string | null,
    createdAt: r["created_at"] as string,
  };
}

export class JobRepo {
  constructor(private readonly db: DatabaseSync) {}

  insertJob(input: {
    sourceKind: JobRow["sourceKind"];
    sourceText: string;
    sourceUrl: string | null;
    origin?: JobRow["origin"];
  }): JobRow {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO jobs (source_kind, source_text, source_url, origin, state, state_changed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'new', ?, ?, ?)`,
      )
      .run(input.sourceKind, input.sourceText, input.sourceUrl, input.origin ?? "user", now, now, now);
    return this.mustGet(Number(res.lastInsertRowid));
  }

  get(id: number): JobRow | null {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
    return row ? toJob(row) : null;
  }

  list(limit = 200): JobRow[] {
    return this.db.prepare("SELECT * FROM jobs ORDER BY id DESC LIMIT ?").all(limit).map(toJob);
  }

  /** Jobs in `state`, oldest first. Sweeps use this so an old parked job is never cut off by a row limit. */
  listByState(state: JobState): JobRow[] {
    return this.db.prepare("SELECT * FROM jobs WHERE state = ? ORDER BY id ASC").all(state).map(toJob);
  }

  update(id: number, patch: JobPatch): JobRow {
    const now = new Date().toISOString();
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const key of Object.keys(PATCH_COLUMNS) as (keyof JobPatch)[]) {
      const value = patch[key];
      if (value !== undefined) {
        sets.push(`${PATCH_COLUMNS[key]} = ?`);
        values.push(value);
      }
    }
    const newQuestion = typeof patch.pendingQuestion === "string";
    let restarted = false;
    if (patch.state !== undefined || newQuestion) {
      // Only a real change counts: re-saving the same state or question must not restart the clock.
      const current = this.db.prepare("SELECT state, pending_question FROM jobs WHERE id = ?").get(id) as
        | { state: string; pending_question: string | null }
        | undefined;
      if (current === undefined) throw new Error(`Job ${id} not found`);
      const stateChanged = patch.state !== undefined && current.state !== patch.state;
      const questionChanged = newQuestion && current.pending_question !== patch.pendingQuestion;
      if (stateChanged || questionChanged) {
        restarted = true;
        sets.push("state_changed_at = ?");
        values.push(now);
        // The job waits on something new, so an earlier reminder no longer covers it. A reminder
        // written in the same patch is the caller's choice and stays.
        if (patch.remindedAt === undefined) sets.push("reminded_at = NULL");
      }
    }
    // A row from before migration 4 has no state_changed_at and is aged by updated_at. Any write
    // bumps updated_at, so that age is pinned here first (SET reads the old row): writing a reminder
    // must not give an old job a fresh 7 days.
    if (!restarted) sets.push("state_changed_at = COALESCE(state_changed_at, updated_at)");
    sets.push("updated_at = ?");
    values.push(now);
    const res = this.db.prepare(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    if (res.changes === 0) throw new Error(`Job ${id} not found`);
    return this.mustGet(id);
  }

  /** Jobs that wait on the user (needs_input, needs_user): the ones the sweep reminds and expires. */
  listWaiting(): JobRow[] {
    return this.db
      .prepare("SELECT * FROM jobs WHERE state IN ('needs_input', 'needs_user') ORDER BY id ASC")
      .all()
      .map(toJob);
  }

  /** The oldest job with exactly this source URL, or null. */
  findBySourceUrl(url: string): JobRow | null {
    const row = this.db.prepare("SELECT * FROM jobs WHERE source_url = ? ORDER BY id ASC LIMIT 1").get(url);
    return row ? toJob(row) : null;
  }

  /** Jobs found by auto search that changed after `sinceIso` (strictly), oldest first: the daily digest's input. */
  listFoundSince(sinceIso: string): JobRow[] {
    return this.db
      .prepare("SELECT * FROM jobs WHERE origin = 'search' AND updated_at > ? ORDER BY updated_at ASC, id ASC")
      .all(sinceIso)
      .map(toJob);
  }

  findByDedupKey(key: string, excludeId: number): JobRow | null {
    const row = this.db
      .prepare("SELECT * FROM jobs WHERE dedup_key = ? AND id != ? ORDER BY id ASC LIMIT 1")
      .get(key, excludeId);
    return row ? toJob(row) : null;
  }

  /**
   * True when any other job with this dedup key already has a sent application, or a practiced one
   * when `includePracticed` is set (practice mode is on). With practice mode off, a practice run
   * must not block the real send. With `channel` set, only applications made through that channel
   * count; without it, any channel does (the Phase 1 behaviour).
   */
  appliedElsewhere(key: string, excludeId: number, includePracticed: boolean, channel?: Channel): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit FROM applications a JOIN jobs j ON j.id = a.job_id
         WHERE j.dedup_key = ? AND j.id != ? AND a.status IN (${countedStatuses(includePracticed)})
         AND (? IS NULL OR a.channel = ?) LIMIT 1`,
      )
      .get(key, excludeId, channel ?? null, channel ?? null);
    return row !== undefined;
  }

  /** True when another job with the same post text (ignoring case and spacing) was already applied to. */
  appliedWithSameSource(sourceText: string, excludeId: number, includePracticed: boolean): boolean {
    const target = normaliseSourceText(sourceText);
    if (target === "") return false;
    const rows = this.db
      .prepare(
        `SELECT DISTINCT j.source_text AS source_text FROM jobs j JOIN applications a ON a.job_id = j.id
         WHERE j.id != ? AND a.status IN (${countedStatuses(includePracticed)})`,
      )
      .all(excludeId) as { source_text: string }[];
    return rows.some((r) => normaliseSourceText(r.source_text) === target);
  }

  recordApplication(a: Omit<ApplicationRow, "id" | "createdAt">): ApplicationRow {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO applications (job_id, channel, target, status, payload_json, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(a.jobId, a.channel, a.target, a.status, a.payloadJson, a.error, now);
    const row = this.db.prepare("SELECT * FROM applications WHERE id = ?").get(Number(res.lastInsertRowid));
    if (!row) throw new Error("Application insert vanished");
    return toApplication(row);
  }

  /** Rewrites the outcome of one application row; used to finish a write-ahead `submitting` row. */
  updateApplication(id: number, patch: ApplicationPatch): ApplicationRow {
    const sets: string[] = [];
    const values: (string | null)[] = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      values.push(patch.status);
    }
    if (patch.payloadJson !== undefined) {
      sets.push("payload_json = ?");
      values.push(patch.payloadJson);
    }
    if (patch.error !== undefined) {
      sets.push("error = ?");
      values.push(patch.error);
    }
    if (sets.length > 0) {
      const res = this.db.prepare(`UPDATE applications SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
      if (res.changes === 0) throw new Error(`Application ${id} not found`);
    }
    const row = this.db.prepare("SELECT * FROM applications WHERE id = ?").get(id);
    if (!row) throw new Error(`Application ${id} not found`);
    return toApplication(row);
  }

  /** Rows a run wrote just before a real click and never finished (the process stopped). */
  submittingApplications(): ApplicationRow[] {
    return this.db
      .prepare("SELECT * FROM applications WHERE status = 'submitting' ORDER BY id ASC")
      .all()
      .map(toApplication);
  }

  /** True when this company+role was already applied to at this target (sent, or practiced if `includePracticed`). */
  hasApplication(dedupKey: string, channel: Channel, target: string, includePracticed: boolean): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit FROM applications a JOIN jobs j ON j.id = a.job_id
         WHERE j.dedup_key = ? AND a.channel = ? AND lower(a.target) = lower(?) AND a.status IN (${countedStatuses(includePracticed)})
         LIMIT 1`,
      )
      .get(dedupKey, channel, target);
    return row !== undefined;
  }

  /**
   * True when any job with this dedup key has a sent form application, or a practiced one when
   * `includePracticed` is set. The apply address is not part of the key: the same role posted with
   * another link (company page vs. hiring platform) is the same application.
   */
  hasFormApplication(dedupKey: string, includePracticed: boolean): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit FROM applications a JOIN jobs j ON j.id = a.job_id
         WHERE j.dedup_key = ? AND a.channel = 'form' AND a.status IN (${countedStatuses(includePracticed)})
         LIMIT 1`,
      )
      .get(dedupKey);
    return row !== undefined;
  }

  /**
   * True when any job with this dedup key has a portal application that blocks a new one: sent,
   * still submitting, or failed unconfirmed (it may have gone through, and a portal task is never
   * re-run by itself); a practiced one counts only when `includePracticed` is set. The job itself is
   * included unless `excludeJobId` names it: a portal application is never retried automatically.
   * An unconfirmed row that the user's one "Retry portal once" took over (`retryTaskId` in its
   * payload) no longer blocks: the user checked that it did not go through.
   */
  hasPortalApplication(dedupKey: string, includePracticed: boolean, excludeJobId?: number): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit FROM applications a JOIN jobs j ON j.id = a.job_id
         WHERE j.dedup_key = ? AND (? IS NULL OR j.id != ?) AND a.channel = 'portal'
         AND (a.status IN (${countedStatuses(includePracticed)}) OR a.status = 'submitting' OR (a.status = 'failed'
           AND CASE WHEN json_valid(a.payload_json)
             THEN json_extract(a.payload_json, '$.outcome') = 'unconfirmed' AND json_extract(a.payload_json, '$.retryTaskId') IS NULL
             ELSE 0 END))
         LIMIT 1`,
      )
      .get(dedupKey, excludeJobId ?? null, excludeJobId ?? null);
    return row !== undefined;
  }

  /**
   * True when another job with this dedup key has a form submit, at any apply address, that ended
   * unconfirmed (status failed, payload outcome "unconfirmed") or never finished (status
   * submitting): it may well have gone through, so it blocks the form like a sent one. The job
   * itself is left out; its one manual retry is decided by the form channel from its own rows.
   */
  unconfirmedFormElsewhere(dedupKey: string, excludeJobId: number): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit FROM applications a JOIN jobs j ON j.id = a.job_id
         WHERE j.dedup_key = ? AND j.id != ? AND a.channel = 'form'
         AND (a.status = 'submitting' OR (a.status = 'failed'
           AND CASE WHEN json_valid(a.payload_json) THEN json_extract(a.payload_json, '$.outcome') = 'unconfirmed' ELSE 0 END))
         LIMIT 1`,
      )
      .get(dedupKey, excludeJobId);
    return row !== undefined;
  }

  /**
   * Counts real sends (not practice runs or failures) inside the local calendar day of `now`.
   * A row the user marked as done by hand ({ "markedByUser": true }) is not a send by the tool, so
   * it stays out of the daily cap; dedup (hasApplication, appliedElsewhere) still counts it. The
   * same goes for a portal row recorded because the portal showed the role as applied to before
   * ({ "alreadyApplied": true }).
   */
  countSentToday(channel: Channel, now: Date): number {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM applications
         WHERE channel = ? AND status = 'sent' AND created_at >= ? AND created_at < ?
         AND CASE WHEN json_valid(payload_json)
           THEN json_extract(payload_json, '$.markedByUser') IS NOT 1 AND json_extract(payload_json, '$.alreadyApplied') IS NOT 1
           ELSE 1 END`,
      )
      .get(channel, start.toISOString(), end.toISOString()) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  applicationsFor(jobId: number): ApplicationRow[] {
    return this.db
      .prepare("SELECT * FROM applications WHERE job_id = ? ORDER BY id ASC")
      .all(jobId)
      .map(toApplication);
  }

  private mustGet(id: number): JobRow {
    const job = this.get(id);
    if (!job) throw new Error(`Job ${id} not found`);
    return job;
  }
}
