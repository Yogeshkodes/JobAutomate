import { DatabaseSync } from "node:sqlite";

const MIGRATIONS: string[] = [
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
];

/** Opens (or creates) the database and applies any migrations that have not run yet. */
export function openDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
  const row = db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number | null } | undefined;
  const current = row?.v ?? 0;
  for (let i = current; i < MIGRATIONS.length; i++) {
    const sql = MIGRATIONS[i];
    if (sql === undefined) continue;
    db.exec("BEGIN");
    try {
      db.exec(sql);
      db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(i + 1);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  return db;
}
