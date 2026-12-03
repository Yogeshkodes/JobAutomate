import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { openDb } from "../../src/db/db.js";
import { JobRepo, makeDedupKey } from "../../src/db/jobs.js";

function newRepo() {
  const db = openDb(":memory:");
  return { db, repo: new JobRepo(db) };
}

function newJob(repo: JobRepo, text = "Hiring a React dev") {
  return repo.insertJob({ sourceKind: "text", sourceText: text, sourceUrl: null });
}

describe("makeDedupKey", () => {
  test("makeDedupKey drops company legal suffixes", () => {
    expect(makeDedupKey("Acme Pvt. Ltd.", "React Dev")).toBe(makeDedupKey("acme", "react dev"));
    expect(makeDedupKey("Acme Inc", "React Dev")).toBe("acme|react dev");
    expect(makeDedupKey("Infosys Limited", "QA")).toBe("infosys|qa");
  });

  test("makeDedupKey ignores case, spacing and punctuation", () => {
    expect(makeDedupKey(" Acme Corp. ", "Senior  React Developer")).toBe(
      makeDedupKey("acme corp", "senior react developer"),
    );
    expect(makeDedupKey("Acme Labs", "Senior React Developer")).toBe("acme labs|senior react developer");
  });
});

describe("JobRepo", () => {
  test("insertJob stores a new job and list returns newest first", () => {
    const { repo } = newRepo();
    const a = newJob(repo, "first");
    const b = newJob(repo, "second");
    expect(a.state).toBe("new");
    expect(a.sourceUrl).toBeNull();
    expect(a.dedupKey).toBeNull();
    expect(repo.get(a.id)).toEqual(a);
    expect(repo.get(999)).toBeNull();
    expect(repo.list().map((j) => j.id)).toEqual([b.id, a.id]);
    expect(repo.list(1).map((j) => j.id)).toEqual([b.id]);
  });

  test("update patches only the given fields", () => {
    const { repo } = newRepo();
    const job = newJob(repo);
    const updated = repo.update(job.id, { state: "needs_input", pendingQuestion: "Notice period?" });
    expect(updated.state).toBe("needs_input");
    expect(updated.pendingQuestion).toBe("Notice period?");
    expect(updated.reason).toBeNull();
    expect(repo.update(job.id, { reason: "r" }).state).toBe("needs_input");
    expect(() => repo.update(12345, { state: "dropped" })).toThrow();
  });

  test("a new job has no pending data and zero fact-check rounds, both can be patched", () => {
    const { repo } = newRepo();
    const job = newJob(repo);
    expect(job.pendingData).toBeNull();
    expect(job.factCheckRounds).toBe(0);
    const updated = repo.update(job.id, { pendingData: '{"kind":"fact_check"}', factCheckRounds: 2 });
    expect(updated.pendingData).toBe('{"kind":"fact_check"}');
    expect(updated.factCheckRounds).toBe(2);
    expect(repo.update(job.id, { pendingData: null }).pendingData).toBeNull();
  });

  test("findByDedupKey finds an earlier job but not the job itself", () => {
    const { repo } = newRepo();
    const key = makeDedupKey("Acme", "React Dev");
    const first = newJob(repo);
    repo.update(first.id, { dedupKey: key });
    const second = newJob(repo);
    repo.update(second.id, { dedupKey: key });
    expect(repo.findByDedupKey(key, second.id)?.id).toBe(first.id);
    expect(repo.findByDedupKey(key, first.id)?.id).toBe(second.id);
    const lone = newJob(repo);
    repo.update(lone.id, { dedupKey: "other|role" });
    expect(repo.findByDedupKey("other|role", lone.id)).toBeNull();
  });

  test("hasApplication is true after a sent email, false for a failed one", () => {
    const { repo } = newRepo();
    const job = newJob(repo);
    const base = { jobId: job.id, channel: "email" as const, target: "hr@acme.com", payloadJson: "{}", error: null };
    repo.recordApplication({ ...base, status: "failed", error: "smtp down" });
    expect(repo.hasApplication("k", "email", "hr@acme.com", false)).toBe(false);
    repo.update(job.id, { dedupKey: "k" });
    expect(repo.hasApplication("k", "email", "hr@acme.com", false)).toBe(false);
    repo.recordApplication({ ...base, status: "sent" });
    expect(repo.hasApplication("k", "email", "hr@acme.com", false)).toBe(true);
    expect(repo.hasApplication("k", "email", "other@acme.com", false)).toBe(false);
    expect(repo.hasApplication("nope", "email", "hr@acme.com", false)).toBe(false);
  });

  test("practiced applications count for dedup only when includePracticed is true", () => {
    const { repo } = newRepo();
    const practiceJob = newJob(repo, "practised post");
    repo.update(practiceJob.id, { dedupKey: "p" });
    repo.recordApplication({
      jobId: practiceJob.id, channel: "email", target: "hr@acme.com", status: "practiced", payloadJson: "{}", error: null,
    });
    const other = newJob(repo, "another job");

    expect(repo.hasApplication("p", "email", "hr@acme.com", true)).toBe(true);
    expect(repo.hasApplication("p", "email", "hr@acme.com", false)).toBe(false);
    expect(repo.appliedElsewhere("p", other.id, true)).toBe(true);
    expect(repo.appliedElsewhere("p", other.id, false)).toBe(false);
    expect(repo.appliedWithSameSource("  PRACTISED   post ", other.id, true)).toBe(true);
    expect(repo.appliedWithSameSource("  PRACTISED   post ", other.id, false)).toBe(false);

    repo.recordApplication({
      jobId: practiceJob.id, channel: "email", target: "hr@acme.com", status: "sent", payloadJson: "{}", error: null,
    });
    expect(repo.hasApplication("p", "email", "hr@acme.com", false)).toBe(true);
    expect(repo.appliedElsewhere("p", other.id, false)).toBe(true);
    expect(repo.appliedWithSameSource("practised post", other.id, false)).toBe(true);
  });

  test("hasApplication ignores the case of the email address", () => {
    const { repo } = newRepo();
    const job = newJob(repo);
    repo.update(job.id, { dedupKey: "k" });
    repo.recordApplication({ jobId: job.id, channel: "email", target: "hr@acme.com", status: "sent", payloadJson: "{}", error: null });
    expect(repo.hasApplication("k", "email", "HR@Acme.com", false)).toBe(true);
  });

  test("applicationsFor returns applications of one job", () => {
    const { repo } = newRepo();
    const a = newJob(repo);
    const b = newJob(repo);
    const rec = repo.recordApplication({
      jobId: a.id, channel: "email", target: "x@y.com", status: "sent", payloadJson: "{\"s\":1}", error: null,
    });
    expect(rec.id).toBeGreaterThan(0);
    expect(rec.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(repo.applicationsFor(a.id)).toEqual([rec]);
    expect(repo.applicationsFor(b.id)).toEqual([]);
  });

  test("countSentToday counts only today's sent emails", () => {
    const { db, repo } = newRepo();
    const job = newJob(repo);
    const mk = (status: "sent" | "practiced" | "failed") =>
      repo.recordApplication({ jobId: job.id, channel: "email", target: "a@b.com", status, payloadJson: "{}", error: null });
    const now = new Date(2026, 5, 15, 12, 0, 0); // local noon
    const stamp = (id: number, d: Date) =>
      db.prepare("UPDATE applications SET created_at = ? WHERE id = ?").run(d.toISOString(), id);

    stamp(mk("sent").id, new Date(2026, 5, 15, 0, 0, 0)); // start of today
    stamp(mk("sent").id, new Date(2026, 5, 15, 23, 59, 59)); // end of today
    stamp(mk("sent").id, new Date(2026, 5, 14, 23, 59, 59)); // yesterday
    stamp(mk("sent").id, new Date(2026, 5, 16, 0, 0, 0)); // tomorrow
    stamp(mk("practiced").id, new Date(2026, 5, 15, 9, 0, 0));
    stamp(mk("failed").id, new Date(2026, 5, 15, 9, 0, 0));

    expect(repo.countSentToday("email", now)).toBe(2);
  });
});

describe("openDb", () => {
  test("openDb is idempotent on an existing file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-db-"));
    const file = path.join(dir, "t.sqlite");
    try {
      const db1 = openDb(file);
      const job = new JobRepo(db1).insertJob({ sourceKind: "url", sourceText: "x", sourceUrl: "https://e.com/j" });
      db1.close();
      const db2 = openDb(file);
      const repo2 = new JobRepo(db2);
      expect(repo2.get(job.id)?.sourceUrl).toBe("https://e.com/j");
      const versions = db2.prepare("SELECT COUNT(*) AS n FROM schema_version").get() as { n: number };
      expect(versions.n).toBe(2);
      db2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
