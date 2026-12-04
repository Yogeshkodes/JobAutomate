import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { openDb } from "../../src/db/db.js";
import { JobRepo, makeDedupKey, waitingSince, type JobRow } from "../../src/db/jobs.js";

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

  test("countSentToday counts each channel separately", () => {
    const { repo } = newRepo();
    const job = newJob(repo);
    const now = new Date();
    repo.recordApplication({ jobId: job.id, channel: "email", target: "a@b.com", status: "sent", payloadJson: "{}", error: null });
    repo.recordApplication({ jobId: job.id, channel: "form", target: "https://acme.com/jobs/1", status: "sent", payloadJson: "{}", error: null });
    repo.recordApplication({ jobId: job.id, channel: "form", target: "https://acme.com/jobs/2", status: "sent", payloadJson: "{}", error: null });
    repo.recordApplication({ jobId: job.id, channel: "form", target: "https://acme.com/jobs/3", status: "practiced", payloadJson: "{}", error: null });
    expect(repo.countSentToday("form", now)).toBe(2);
    expect(repo.countSentToday("email", now)).toBe(1);
  });

  test("countSentToday skips applications the user marked as done by hand, but dedup still sees them", () => {
    const { repo } = newRepo();
    const job = repo.insertJob({ sourceKind: "url", sourceText: "x", sourceUrl: "https://acme.com/jobs/1" });
    repo.update(job.id, { dedupKey: "acme|dev" });
    const other = newJob(repo, "another");
    const rec = (payloadJson: string, target = "https://acme.com/jobs/1") =>
      repo.recordApplication({ jobId: job.id, channel: "form", target, status: "sent", payloadJson, error: null });
    rec(JSON.stringify({ markedByUser: true }));
    expect(repo.countSentToday("form", new Date())).toBe(0);

    rec(JSON.stringify({ markedByUser: false }), "https://acme.com/jobs/2");
    rec("not json at all", "https://acme.com/jobs/3");
    rec("{}", "https://acme.com/jobs/4");
    expect(repo.countSentToday("form", new Date())).toBe(3);

    expect(repo.hasApplication("acme|dev", "form", "https://acme.com/jobs/1", false)).toBe(true);
    expect(repo.appliedElsewhere("acme|dev", other.id, false)).toBe(true);
  });

  test("hasApplication, and appliedElsewhere, work for the form channel", () => {
    const { repo } = newRepo();
    const job = repo.insertJob({ sourceKind: "url", sourceText: "x", sourceUrl: "https://acme.com/jobs/1" });
    repo.update(job.id, { dedupKey: "acme|dev" });
    const other = newJob(repo, "another");
    repo.recordApplication({ jobId: job.id, channel: "form", target: "https://acme.com/jobs/1", status: "practiced", payloadJson: "{}", error: null });

    expect(repo.hasApplication("acme|dev", "form", "https://acme.com/jobs/1", true)).toBe(true);
    expect(repo.hasApplication("acme|dev", "form", "https://acme.com/jobs/1", false)).toBe(false);
    expect(repo.hasApplication("acme|dev", "form", "https://ACME.com/jobs/1", true)).toBe(true);
    // The email channel does not see a form application.
    expect(repo.hasApplication("acme|dev", "email", "https://acme.com/jobs/1", true)).toBe(false);
    expect(repo.hasApplication("acme|dev", "form", "https://acme.com/jobs/2", true)).toBe(false);
    expect(repo.appliedElsewhere("acme|dev", other.id, true)).toBe(true);
    expect(repo.appliedElsewhere("acme|dev", other.id, false)).toBe(false);
    expect(repo.appliedElsewhere("acme|dev", other.id, true, "form")).toBe(true);
    expect(repo.appliedElsewhere("acme|dev", other.id, true, "email")).toBe(false);
  });

  test("unconfirmedFormElsewhere sees a possibly sent form of another job with the same key, at any target", () => {
    const { repo } = newRepo();
    const first = newJob(repo, "first");
    const second = newJob(repo, "second");
    repo.update(first.id, { dedupKey: "acme|dev" });
    repo.update(second.id, { dedupKey: "acme|dev" });
    const rec = (status: "failed" | "sent", payloadJson: string, target = "https://acme.com/jobs/1", channel: "form" | "email" = "form") =>
      repo.recordApplication({ jobId: first.id, channel, target, status, payloadJson, error: null });

    rec("failed", JSON.stringify({ outcome: "error" }));
    rec("failed", "not json at all");
    rec("failed", JSON.stringify({ outcome: "unconfirmed" }), "hr@acme.com", "email");
    expect(repo.unconfirmedFormElsewhere("acme|dev", second.id)).toBe(false);

    rec("failed", JSON.stringify({ outcome: "unconfirmed" }), "https://acme.com/jobs/1/apply");
    expect(repo.unconfirmedFormElsewhere("acme|dev", second.id)).toBe(true);
    // Its own job keeps the one manual retry; other keys are not blocked.
    expect(repo.unconfirmedFormElsewhere("acme|dev", first.id)).toBe(false);
    expect(repo.unconfirmedFormElsewhere("acme|qa", second.id)).toBe(false);
  });

  test("the portal channel has its own dedup and daily count", () => {
    const { repo } = newRepo();
    const job = repo.insertJob({ sourceKind: "url", sourceText: "x", sourceUrl: "https://www.naukri.com/job-listings-1" });
    repo.update(job.id, { dedupKey: "acme|dev" });
    const other = newJob(repo, "another");
    const rec = (status: "sent" | "practiced" | "failed" | "submitting", payloadJson = "{}", channel: "portal" | "form" | "email" = "portal") =>
      repo.recordApplication({ jobId: job.id, channel, target: "https://www.naukri.com/job-listings-1", status, payloadJson, error: null });

    rec("practiced");
    expect(repo.hasApplication("acme|dev", "portal", "https://www.naukri.com/job-listings-1", true)).toBe(true);
    expect(repo.hasApplication("acme|dev", "portal", "https://www.naukri.com/job-listings-1", false)).toBe(false);
    expect(repo.hasApplication("acme|dev", "form", "https://www.naukri.com/job-listings-1", true)).toBe(false);
    expect(repo.appliedElsewhere("acme|dev", other.id, true, "portal")).toBe(true);
    expect(repo.appliedElsewhere("acme|dev", other.id, false, "portal")).toBe(false);
    expect(repo.appliedElsewhere("acme|dev", other.id, true, "form")).toBe(false);

    rec("sent");
    rec("sent", JSON.stringify({ markedByUser: true }));
    rec("sent", "{}", "form");
    expect(repo.countSentToday("portal", new Date())).toBe(1);
    expect(repo.countSentToday("form", new Date())).toBe(1);
    expect(repo.hasApplication("acme|dev", "portal", "https://www.naukri.com/job-listings-1", false)).toBe(true);
  });

  test("hasPortalApplication blocks on sent, submitting and unconfirmed rows, and on practiced ones only in practice mode", () => {
    const { repo } = newRepo();
    const job = newJob(repo, "first");
    repo.update(job.id, { dedupKey: "acme|dev" });
    const rec = (status: "sent" | "practiced" | "failed" | "submitting", payloadJson = "{}", channel: "portal" | "form" = "portal") =>
      repo.recordApplication({ jobId: job.id, channel, target: "https://www.naukri.com/j/1", status, payloadJson, error: null });

    expect(repo.hasPortalApplication("acme|dev", true)).toBe(false);
    rec("failed", JSON.stringify({ outcome: "error" }));
    rec("failed", "not json");
    rec("sent", "{}", "form");
    expect(repo.hasPortalApplication("acme|dev", true)).toBe(false);

    rec("practiced");
    expect(repo.hasPortalApplication("acme|dev", true)).toBe(true);
    expect(repo.hasPortalApplication("acme|dev", false)).toBe(false);

    const sub = rec("submitting");
    expect(repo.hasPortalApplication("acme|dev", false)).toBe(true);
    repo.updateApplication(sub.id, { status: "failed", payloadJson: JSON.stringify({ outcome: "unconfirmed" }) });
    expect(repo.hasPortalApplication("acme|dev", false)).toBe(true);
    expect(repo.hasPortalApplication("acme|qa", true)).toBe(false);
  });

  test("countSentToday leaves out portal rows recorded for a role that was already applied to", () => {
    const { repo } = newRepo();
    const job = newJob(repo, "first");
    const rec = (payloadJson: string) =>
      repo.recordApplication({ jobId: job.id, channel: "portal", target: "https://www.naukri.com/j/1", status: "sent", payloadJson, error: null });
    rec(JSON.stringify({ alreadyApplied: true }));
    expect(repo.countSentToday("portal", new Date())).toBe(0);
    rec(JSON.stringify({ alreadyApplied: false }));
    rec(JSON.stringify({ byUser: true }));
    expect(repo.countSentToday("portal", new Date())).toBe(2);
  });

  test("hasPortalApplication can leave one job out, and skips unconfirmed rows a portal retry took over", () => {
    const { repo } = newRepo();
    const first = newJob(repo, "first");
    const second = newJob(repo, "second");
    repo.update(first.id, { dedupKey: "acme|dev" });
    repo.update(second.id, { dedupKey: "acme|dev" });
    const unconfirmed = repo.recordApplication({
      jobId: first.id,
      channel: "portal",
      target: "https://www.naukri.com/j/1",
      status: "failed",
      payloadJson: JSON.stringify({ outcome: "unconfirmed" }),
      error: "unconfirmed_submit",
    });
    expect(repo.hasPortalApplication("acme|dev", false)).toBe(true);
    expect(repo.hasPortalApplication("acme|dev", false, first.id)).toBe(false);
    expect(repo.hasPortalApplication("acme|dev", false, second.id)).toBe(true);

    repo.updateApplication(unconfirmed.id, { payloadJson: JSON.stringify({ outcome: "unconfirmed", retryTaskId: 7 }) });
    expect(repo.hasPortalApplication("acme|dev", false)).toBe(false);

    // A sent row still blocks, whatever its payload says.
    repo.recordApplication({
      jobId: first.id,
      channel: "portal",
      target: "https://www.naukri.com/j/1",
      status: "sent",
      payloadJson: JSON.stringify({ retryTaskId: 7 }),
      error: null,
    });
    expect(repo.hasPortalApplication("acme|dev", false)).toBe(true);
    expect(repo.hasPortalApplication("acme|dev", false, first.id)).toBe(false);
  });

  test("hasFormApplication keys on company and role only, not on the apply address", () => {
    const { repo } = newRepo();
    const job = newJob(repo, "first");
    repo.update(job.id, { dedupKey: "acme|dev" });
    expect(repo.hasFormApplication("acme|dev", true)).toBe(false);
    repo.recordApplication({ jobId: job.id, channel: "form", target: "https://acme.com/jobs/1", status: "practiced", payloadJson: "{}", error: null });
    expect(repo.hasFormApplication("acme|dev", true)).toBe(true);
    expect(repo.hasFormApplication("acme|dev", false)).toBe(false);
    repo.recordApplication({ jobId: job.id, channel: "form", target: "https://boards.example.com/acme/9", status: "sent", payloadJson: "{}", error: null });
    expect(repo.hasFormApplication("acme|dev", false)).toBe(true);
    expect(repo.hasFormApplication("acme|qa", true)).toBe(false);
    // An email application is not a form application.
    const other = newJob(repo, "other");
    repo.update(other.id, { dedupKey: "globex|dev" });
    repo.recordApplication({ jobId: other.id, channel: "email", target: "hr@globex.com", status: "sent", payloadJson: "{}", error: null });
    expect(repo.hasFormApplication("globex|dev", true)).toBe(false);
  });

  test("a job can be moved to the needs_user state and read back", () => {
    const { repo } = newRepo();
    const job = newJob(repo);
    const updated = repo.update(job.id, { state: "needs_user", reason: "captcha" });
    expect(updated.state).toBe("needs_user");
    expect(repo.get(job.id)?.state).toBe("needs_user");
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
      expect(versions.n).toBe(6);
      db2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("migration 3 upgrades a Phase 1 database and keeps its rows", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-db-"));
    const file = path.join(dir, "phase1.sqlite");
    try {
      const db1 = openDb(file);
      const repo1 = new JobRepo(db1);
      const job = repo1.insertJob({ sourceKind: "text", sourceText: "old post", sourceUrl: null });
      repo1.update(job.id, { dedupKey: "acme|dev", state: "practiced" });
      repo1.recordApplication({ jobId: job.id, channel: "email", target: "hr@acme.com", status: "practiced", payloadJson: "{}", error: null });
      // Make it look like a database that was last opened by Phase 1 (schema version 2).
      db1.exec("DELETE FROM schema_version WHERE version >= 3");
      db1.close();

      const db2 = openDb(file);
      const repo2 = new JobRepo(db2);
      expect(repo2.get(job.id)).toMatchObject({ state: "practiced", dedupKey: "acme|dev" });
      expect(repo2.applicationsFor(job.id)).toHaveLength(1);
      const versions = db2.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number };
      expect(versions.v).toBe(6);
      // New state and channel values are accepted after the upgrade.
      repo2.update(job.id, { state: "needs_user" });
      repo2.recordApplication({ jobId: job.id, channel: "form", target: "https://acme.com/j", status: "practiced", payloadJson: "{}", error: null });
      expect(repo2.applicationsFor(job.id)).toHaveLength(2);
      db2.close();

      // Opening again does not re-run anything.
      const db3 = openDb(file);
      const n = db3.prepare("SELECT COUNT(*) AS n FROM schema_version").get() as { n: number };
      expect(n.n).toBe(6);
      db3.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("search origin", () => {
  test("insertJob defaults to origin user and stores origin search", () => {
    const { repo } = newRepo();
    expect(newJob(repo).origin).toBe("user");
    const found = repo.insertJob({ sourceKind: "url", sourceText: "x", sourceUrl: "https://e.com/j", origin: "search" });
    expect(found.origin).toBe("search");
    expect(repo.get(found.id)?.origin).toBe("search");
    expect(repo.insertJob({ sourceKind: "text", sourceText: "y", sourceUrl: null, origin: "user" }).origin).toBe("user");
  });

  test("findBySourceUrl finds the job", () => {
    const { repo } = newRepo();
    const a = repo.insertJob({ sourceKind: "url", sourceText: "a", sourceUrl: "https://e.com/a", origin: "search" });
    repo.insertJob({ sourceKind: "url", sourceText: "b", sourceUrl: "https://e.com/b" });
    newJob(repo, "no url");
    expect(repo.findBySourceUrl("https://e.com/a")?.id).toBe(a.id);
    expect(repo.findBySourceUrl("https://e.com/none")).toBeNull();
  });

  test("listFoundSince returns only search-origin jobs updated after the time, oldest first", () => {
    const { repo, db } = newRepo();
    const a = repo.insertJob({ sourceKind: "url", sourceText: "a", sourceUrl: "https://e.com/a", origin: "search" });
    const b = repo.insertJob({ sourceKind: "url", sourceText: "b", sourceUrl: "https://e.com/b", origin: "search" });
    const user = newJob(repo, "mine");
    const old = repo.insertJob({ sourceKind: "url", sourceText: "old", sourceUrl: "https://e.com/old", origin: "search" });
    const setUpdated = (id: number, at: string) => db.prepare("UPDATE jobs SET updated_at = ? WHERE id = ?").run(at, id);
    setUpdated(old.id, "2026-01-01T00:00:00.000Z");
    setUpdated(b.id, "2026-12-04T10:00:00.000Z");
    setUpdated(a.id, "2026-12-04T09:00:00.000Z");
    setUpdated(user.id, "2026-12-04T11:00:00.000Z");
    // Strictly after: a job updated exactly at the boundary is not included.
    expect(repo.listFoundSince("2026-12-04T09:00:00.000Z").map((x) => x.id)).toEqual([b.id]);
    expect(repo.listFoundSince("2026-06-01T00:00:00.000Z").map((x) => x.id)).toEqual([a.id, b.id]);
    expect(repo.listFoundSince("2027-01-01T00:00:00.000Z")).toEqual([]);
  });

  test("migration 6 runs on a Phase 4 database and twice is harmless", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-db-"));
    const file = path.join(dir, "phase4.sqlite");
    try {
      const db1 = openDb(file);
      const job = new JobRepo(db1).insertJob({ sourceKind: "text", sourceText: "old post", sourceUrl: null });
      // Make it look like a database last opened by Phase 4 code: version 5, no origin column, no search tables.
      db1.exec("DROP TABLE search_hits; DROP TABLE search_sources; DROP TABLE http_validators; DROP TABLE robots_cache; DROP TABLE search_meta;");
      db1.exec("ALTER TABLE jobs DROP COLUMN origin");
      db1.exec("DELETE FROM schema_version WHERE version >= 6");
      db1.close();

      const db2 = openDb(file);
      const max = db2.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number };
      expect(max.v).toBe(6);
      expect(new JobRepo(db2).get(job.id)?.origin).toBe("user");
      const tables = (db2.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
      for (const t of ["search_hits", "search_sources", "http_validators", "robots_cache", "search_meta"]) expect(tables).toContain(t);
      db2.close();

      const db3 = openDb(file);
      const count = db3.prepare("SELECT COUNT(*) AS n FROM schema_version").get() as { n: number };
      expect(count.n).toBe(6);
      expect(new JobRepo(db3).get(job.id)?.origin).toBe("user");
      db3.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("migration 6 is harmless when its changes were applied but the version row is missing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-db-"));
    const file = path.join(dir, "half.sqlite");
    try {
      const db1 = openDb(file);
      const job = new JobRepo(db1).insertJob({ sourceKind: "text", sourceText: "x", sourceUrl: null, origin: "search" });
      db1.exec("DELETE FROM schema_version WHERE version >= 6");
      db1.close();
      const db2 = openDb(file);
      expect(new JobRepo(db2).get(job.id)?.origin).toBe("search");
      expect((db2.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v).toBe(6);
      db2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("write-ahead form rows (submitting)", () => {
  function formJob(repo: JobRepo, key = "acme|dev") {
    const job = newJob(repo, `post ${Math.random()}`);
    repo.update(job.id, { dedupKey: key });
    return job;
  }

  test("updateApplication changes the status, payload and error of the same row", () => {
    const { repo } = newRepo();
    const job = formJob(repo);
    const row = repo.recordApplication({
      jobId: job.id,
      channel: "form",
      target: "https://acme.com/apply",
      status: "submitting",
      payloadJson: JSON.stringify({ url: "https://acme.com/apply" }),
      error: null,
    });
    const updated = repo.updateApplication(row.id, {
      status: "sent",
      payloadJson: JSON.stringify({ url: "https://acme.com/apply", outcome: "submitted" }),
      error: null,
    });
    expect(updated).toMatchObject({ id: row.id, status: "sent", createdAt: row.createdAt });
    expect(repo.applicationsFor(job.id)).toHaveLength(1);
    expect(repo.applicationsFor(job.id)[0]?.status).toBe("sent");
    expect(() => repo.updateApplication(9999, { status: "failed" })).toThrow();
  });

  test("a submitting row never counts toward the daily cap", () => {
    const { repo } = newRepo();
    const job = formJob(repo);
    repo.recordApplication({ jobId: job.id, channel: "form", target: "https://acme.com/apply", status: "submitting", payloadJson: "{}", error: null });
    expect(repo.countSentToday("form", new Date())).toBe(0);
  });

  test("a submitting row on another job blocks the form like an unconfirmed one", () => {
    const { repo } = newRepo();
    const a = formJob(repo);
    const b = formJob(repo);
    repo.recordApplication({ jobId: a.id, channel: "form", target: "https://acme.com/apply", status: "submitting", payloadJson: "{}", error: null });
    expect(repo.unconfirmedFormElsewhere("acme|dev", b.id)).toBe(true);
    // The job's own row is decided by its retry limit, not here.
    expect(repo.unconfirmedFormElsewhere("acme|dev", a.id)).toBe(false);
  });

  test("submittingApplications lists only rows left in the submitting state", () => {
    const { repo } = newRepo();
    const job = formJob(repo);
    const left = repo.recordApplication({ jobId: job.id, channel: "form", target: "t", status: "submitting", payloadJson: "{}", error: null });
    repo.recordApplication({ jobId: job.id, channel: "form", target: "t", status: "failed", payloadJson: "{}", error: "x" });
    expect(repo.submittingApplications().map((r) => r.id)).toEqual([left.id]);
  });
});

describe("state_changed_at and reminded_at", () => {
  const pause = () => new Promise((r) => setTimeout(r, 5));

  test("a new job gets state_changed_at at insert and no reminder", () => {
    const { repo } = newRepo();
    const job = newJob(repo);
    expect(job.stateChangedAt).toBe(job.createdAt);
    expect(job.remindedAt).toBeNull();
  });

  test("state_changed_at moves only when the state actually changes", async () => {
    const { repo } = newRepo();
    const job = newJob(repo);
    await pause();
    const asked = repo.update(job.id, { state: "needs_input", pendingQuestion: "Notice period?" });
    expect((asked.stateChangedAt ?? "") > (job.stateChangedAt ?? "")).toBe(true);

    await pause();
    // Same state again, and a patch without a state: only updated_at moves.
    const sameState = repo.update(job.id, { state: "needs_input", reason: "still waiting" });
    expect(sameState.stateChangedAt).toBe(asked.stateChangedAt);
    expect(sameState.updatedAt > asked.updatedAt).toBe(true);
    const noState = repo.update(job.id, { reason: "other" });
    expect(noState.stateChangedAt).toBe(asked.stateChangedAt);

    await pause();
    const moved = repo.update(job.id, { state: "needs_user" });
    expect((moved.stateChangedAt ?? "") > (asked.stateChangedAt ?? "")).toBe(true);
    expect(moved.stateChangedAt).toBe(moved.updatedAt);
  });

  test("the expired state and remindedAt can be written", () => {
    const { repo } = newRepo();
    const job = newJob(repo);
    const stamp = "2026-12-01T10:00:00.000Z";
    const expired = repo.update(job.id, { state: "expired", reason: "no_answer_7d", remindedAt: stamp });
    expect(expired.state).toBe("expired");
    expect(expired.remindedAt).toBe(stamp);
    expect(repo.update(job.id, { remindedAt: null }).remindedAt).toBeNull();
  });

  test("updating a missing job still throws", () => {
    const { repo } = newRepo();
    expect(() => repo.update(404, { state: "failed" })).toThrow(/not found/i);
  });

  test("a real state change clears remindedAt, so a job that waits again gets a fresh reminder", () => {
    const { repo } = newRepo();
    const job = newJob(repo);
    const stamp = "2026-12-01T10:00:00.000Z";
    repo.update(job.id, { state: "needs_input", pendingQuestion: "Notice period?" });
    expect(repo.update(job.id, { remindedAt: stamp }).remindedAt).toBe(stamp);

    // Same state, or no state in the patch: the reminder stays on record.
    expect(repo.update(job.id, { state: "needs_input", reason: "still" }).remindedAt).toBe(stamp);
    expect(repo.update(job.id, { reason: "other" }).remindedAt).toBe(stamp);

    // The job moves on: the old reminder no longer applies.
    expect(repo.update(job.id, { state: "sent" }).remindedAt).toBeNull();
    expect(repo.update(job.id, { state: "needs_input", pendingQuestion: "CTC?" }).remindedAt).toBeNull();
  });

  test("an explicit remindedAt in the same patch as a state change wins", () => {
    const { repo } = newRepo();
    const job = newJob(repo);
    const stamp = "2026-12-01T10:00:00.000Z";
    expect(repo.update(job.id, { state: "needs_user", remindedAt: stamp }).remindedAt).toBe(stamp);
  });

  test("a new question restarts the waiting clock and the reminder even when the state stays needs_input", async () => {
    const { repo } = newRepo();
    const job = newJob(repo);
    const asked = repo.update(job.id, { state: "needs_input", pendingQuestion: "Notice period?" });
    repo.update(job.id, { remindedAt: "2026-12-01T10:00:00.000Z" });

    // Answering clears the question (nothing new yet): the clock keeps its value.
    await pause();
    const cleared = repo.update(job.id, { pendingQuestion: null, pendingData: null });
    expect(cleared.stateChangedAt).toBe(asked.stateChangedAt);

    // The run comes back with another question in the same state: the user was just active.
    await pause();
    const next = repo.update(job.id, { state: "needs_input", pendingQuestion: "Expected CTC?" });
    expect((next.stateChangedAt ?? "") > (asked.stateChangedAt ?? "")).toBe(true);
    expect(next.remindedAt).toBeNull();
  });

  test("a write to a row without state_changed_at pins its age instead of renewing it", () => {
    const { db, repo } = newRepo();
    const job = newJob(repo);
    const old = "2026-11-01T10:00:00.000Z";
    db.prepare("UPDATE jobs SET state_changed_at = NULL, updated_at = ? WHERE id = ?").run(old, job.id);
    const after = repo.update(job.id, { remindedAt: "2026-12-01T10:00:00.000Z" });
    expect(after.stateChangedAt).toBe(old);
    expect(after.updatedAt > old).toBe(true);
    expect(waitingSince(after)).toBe(old);
  });

  test("listWaiting returns only needs_input and needs_user jobs", () => {
    const { repo } = newRepo();
    const make = (state: JobRow["state"]) => repo.update(newJob(repo).id, { state });
    const input = make("needs_input");
    const user = make("needs_user");
    make("sent");
    make("expired");
    make("failed");
    expect(repo.listWaiting().map((j) => j.id).sort()).toEqual([input.id, user.id].sort());
  });

  test("waitingSince falls back to updatedAt for rows that predate state_changed_at", () => {
    const { repo } = newRepo();
    const job = newJob(repo);
    expect(waitingSince(job)).toBe(job.stateChangedAt);
    expect(waitingSince({ ...job, stateChangedAt: null })).toBe(job.updatedAt);
  });
});

describe("migration 4", () => {
  const PHASE2_SCHEMA = `
    CREATE TABLE jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source_kind TEXT NOT NULL, source_text TEXT NOT NULL,
      source_url TEXT, dedup_key TEXT, state TEXT NOT NULL DEFAULT 'new', reason TEXT, triage_json TEXT,
      pending_question TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      pending_data TEXT, fact_check_rounds INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_jobs_dedup_key ON jobs(dedup_key);
    CREATE TABLE applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL REFERENCES jobs(id), channel TEXT NOT NULL,
      target TEXT NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE schema_version (version INTEGER NOT NULL);
    INSERT INTO schema_version (version) VALUES (1), (2), (3);
    INSERT INTO jobs (source_kind, source_text, state, created_at, updated_at)
      VALUES ('text', 'old post', 'needs_user', '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z');
  `;

  function phase2Db(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-db-"));
    const file = path.join(dir, "old.sqlite");
    const old = new DatabaseSync(file);
    old.exec(PHASE2_SCHEMA);
    old.close();
    return file;
  }

  const columns = (db: DatabaseSync): string[] =>
    (db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[]).map((c) => c.name);

  test("a Phase 2 database gains both columns and keeps its rows", () => {
    const file = phase2Db();
    const db = openDb(file);
    expect(columns(db)).toEqual(expect.arrayContaining(["reminded_at", "state_changed_at"]));
    const version = db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number };
    expect(version.v).toBe(6);
    const repo = new JobRepo(db);
    const old = repo.list()[0];
    expect(old?.sourceText).toBe("old post");
    expect(old?.state).toBe("needs_user");
    expect(old?.stateChangedAt).toBeNull();
    expect(old?.remindedAt).toBeNull();
    // A state change stamps the column on an old row too.
    const moved = repo.update(old?.id ?? 0, { state: "expired" });
    expect(moved.stateChangedAt).not.toBeNull();
    db.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  test("opening the database again does not fail or re-run the migration", () => {
    const file = phase2Db();
    openDb(file).close();
    const db = openDb(file);
    const rows = db.prepare("SELECT COUNT(*) AS n FROM schema_version WHERE version = 4").get() as { n: number };
    expect(rows.n).toBe(1);
    db.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  test("it copes with a column that already exists", () => {
    const file = phase2Db();
    const pre = new DatabaseSync(file);
    pre.exec("ALTER TABLE jobs ADD COLUMN reminded_at TEXT");
    pre.close();
    const db = openDb(file);
    expect(columns(db).filter((c) => c === "reminded_at")).toHaveLength(1);
    expect(columns(db)).toContain("state_changed_at");
    db.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });
});

describe("migration 5 (portal_tasks)", () => {
  const PHASE3_SCHEMA = `
    CREATE TABLE jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source_kind TEXT NOT NULL, source_text TEXT NOT NULL,
      source_url TEXT, dedup_key TEXT, state TEXT NOT NULL DEFAULT 'new', reason TEXT, triage_json TEXT,
      pending_question TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      pending_data TEXT, fact_check_rounds INTEGER NOT NULL DEFAULT 0, reminded_at TEXT, state_changed_at TEXT
    );
    CREATE TABLE applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL REFERENCES jobs(id), channel TEXT NOT NULL,
      target TEXT NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE schema_version (version INTEGER NOT NULL);
    INSERT INTO schema_version (version) VALUES (1), (2), (3), (4);
    INSERT INTO jobs (source_kind, source_text, state, created_at, updated_at)
      VALUES ('text', 'old post', 'sent', '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z');
    INSERT INTO applications (job_id, channel, target, status, payload_json, created_at)
      VALUES (1, 'form', 'https://acme.com/j', 'sent', '{}', '2026-12-02T00:00:00.000Z');
  `;

  function phase3Db(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-db-"));
    const file = path.join(dir, "phase3.sqlite");
    const old = new DatabaseSync(file);
    old.exec(PHASE3_SCHEMA);
    old.close();
    return file;
  }

  const taskColumns = (db: DatabaseSync): string[] =>
    (db.prepare("PRAGMA table_info(portal_tasks)").all() as { name: string }[]).map((c) => c.name);

  test("a Phase 3 database gains the portal_tasks table and keeps its rows", () => {
    const file = phase3Db();
    const db = openDb(file);
    expect(taskColumns(db)).toEqual(
      ["id", "job_id", "url", "mode", "step", "status", "created_at", "deadline_at", "last_action_at"],
    );
    const version = db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number };
    expect(version.v).toBe(6);
    const repo = new JobRepo(db);
    expect(repo.list()[0]?.sourceText).toBe("old post");
    expect(repo.applicationsFor(1)).toHaveLength(1);
    // The new channel is accepted next to the old rows.
    repo.recordApplication({ jobId: 1, channel: "portal", target: "https://www.naukri.com/j/1", status: "practiced", payloadJson: "{}", error: null });
    expect(repo.applicationsFor(1)).toHaveLength(2);
    db.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  test("a task row can be stored, and only the four statuses are accepted", () => {
    const file = phase3Db();
    const db = openDb(file);
    const insert = db.prepare(
      `INSERT INTO portal_tasks (job_id, url, mode, step, status, created_at, deadline_at, last_action_at)
       VALUES (1, ?, 'assisted', 'start', ?, '2026-12-04T10:00:00.000Z', '2026-12-04T10:03:00.000Z', NULL)`,
    );
    for (const status of ["open", "done", "failed", "timeout"]) insert.run("https://www.naukri.com/j/1", status);
    expect(() => insert.run("https://www.naukri.com/j/1", "bogus")).toThrow();
    const n = db.prepare("SELECT COUNT(*) AS n FROM portal_tasks").get() as { n: number };
    expect(n.n).toBe(4);
    // A task must belong to a real job.
    expect(() =>
      db
        .prepare(
          `INSERT INTO portal_tasks (job_id, url, mode, step, status, created_at, deadline_at) VALUES (99, 'u', 'auto', 's', 'open', 'a', 'b')`,
        )
        .run(),
    ).toThrow();
    db.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  test("opening again does not fail or re-run the migration, and keeps the tasks", () => {
    const file = phase3Db();
    const first = openDb(file);
    first
      .prepare(
        `INSERT INTO portal_tasks (job_id, url, mode, step, status, created_at, deadline_at) VALUES (1, 'u', 'auto', 's', 'open', 'a', 'b')`,
      )
      .run();
    first.close();
    const db = openDb(file);
    const rows = db.prepare("SELECT COUNT(*) AS n FROM schema_version WHERE version = 5").get() as { n: number };
    expect(rows.n).toBe(1);
    expect((db.prepare("SELECT COUNT(*) AS n FROM portal_tasks").get() as { n: number }).n).toBe(1);
    db.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });
});
