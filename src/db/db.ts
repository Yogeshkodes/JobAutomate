import { DatabaseSync } from "node:sqlite";

type Migration = string | ((db: DatabaseSync) => void);

/** Adds a column only when the table does not have it yet, so a rerun (or a half-applied run) is harmless. */
function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  const existing = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (existing.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

const MIGRATIONS: Migration[] = [
  `
  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_kind TEXT NOT NULL,
    source_text TEXT NOT NULL,
    source_url TEXT,
    dedup_key TEXT,
    state TEXT NOT NULL DEFAULT 'new',
    reason TEXT,
    triage_json TEXT,
    pending_question TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX idx_jobs_dedup_key ON jobs(dedup_key);
  CREATE TABLE applications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL REFERENCES jobs(id),
    channel TEXT NOT NULL,
    target TEXT NOT NULL,
    status TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_applications_job_id ON applications(job_id);
  `,
  `
  ALTER TABLE jobs ADD COLUMN pending_data TEXT;
  ALTER TABLE jobs ADD COLUMN fact_check_rounds INTEGER NOT NULL DEFAULT 0;
  `,
  // Phase 2: the "needs_user" job state and the "form" application channel need no schema change,
  // because jobs.state and applications.channel are plain TEXT columns without CHECK constraints.
  // The version bump marks databases that have been opened by Phase 2 code.
  `SELECT 1;`,
  // Phase 3: reminders and expiry for jobs that wait on the user. Old rows keep NULL here (unknown);
  // readers fall back to updated_at. The "expired" state needs no change (plain TEXT column).
  (db) => {
    addColumnIfMissing(db, "jobs", "reminded_at", "TEXT");
    addColumnIfMissing(db, "jobs", "state_changed_at", "TEXT");
  },
  // Phase 4: one row per browser-extension portal task. The "portal" application channel needs no
  // change (applications.channel is a plain TEXT column).
  `
  CREATE TABLE IF NOT EXISTS portal_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL REFERENCES jobs(id),
    url TEXT NOT NULL,
    mode TEXT NOT NULL,
    step TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'failed', 'timeout')),
    created_at TEXT NOT NULL,
    deadline_at TEXT NOT NULL,
    last_action_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_portal_tasks_job_id ON portal_tasks(job_id);
  CREATE INDEX IF NOT EXISTS idx_portal_tasks_status ON portal_tasks(status);
  `,
  // Phase 5: auto search. jobs.origin tells found jobs from pasted ones; the tables hold every listing
  // seen (so it is judged once), per-source schedule/backoff, HTTP validators, and the robots.txt cache.
  (db) => {
    addColumnIfMissing(db, "jobs", "origin", "TEXT NOT NULL DEFAULT 'user'");
    db.exec(`
      CREATE TABLE IF NOT EXISTS search_hits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        external_id TEXT NOT NULL,
        url TEXT NOT NULL,
        apply_url TEXT,
        company TEXT NOT NULL,
        title TEXT NOT NULL,
        location TEXT,
        remote INTEGER,
        posted_at TEXT,
        dedup_key TEXT NOT NULL,
        apply_policy TEXT NOT NULL,
        listing_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('admitted', 'filtered', 'duplicate', 'deferred', 'failed')),
        reason TEXT,
        job_id INTEGER REFERENCES jobs(id),
        found_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (source, external_id)
      );
      CREATE INDEX IF NOT EXISTS idx_search_hits_job_id ON search_hits(job_id);
      CREATE INDEX IF NOT EXISTS idx_search_hits_status ON search_hits(status);
      CREATE TABLE IF NOT EXISTS search_sources (
        source_id TEXT PRIMARY KEY,
        last_run_at TEXT,
        next_run_at TEXT,
        last_status TEXT,
        last_detail TEXT,
        found_last_run INTEGER,
        consecutive_failures INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS http_validators (
        url TEXT PRIMARY KEY,
        etag TEXT,
        last_modified TEXT,
        saved_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS robots_cache (
        origin TEXT PRIMARY KEY,
        status INTEGER NOT NULL,
        body TEXT,
        fetched_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS search_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  },
];

/** Opens (or creates) the database and applies any migrations that have not run yet. */
export function openDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
  const row = db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number | null } | undefined;
  const current = row?.v ?? 0;
  for (let i = current; i < MIGRATIONS.length; i++) {
    const migration = MIGRATIONS[i];
    if (migration === undefined) continue;
    db.exec("BEGIN");
    try {
      if (typeof migration === "string") db.exec(migration);
      else migration(db);
      db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(i + 1);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  return db;
}
