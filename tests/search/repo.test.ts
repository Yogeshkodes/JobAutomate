import { describe, expect, test } from "vitest";
import { openDb } from "../../src/db/db.js";
import { JobRepo } from "../../src/db/jobs.js";
import { SearchRepo } from "../../src/search/repo.js";
import type { Listing, SourceState } from "../../src/search/types.js";

function setup() {
  const db = openDb(":memory:");
  return { db, repo: new SearchRepo(db), jobs: new JobRepo(db) };
}

function listing(over: Partial<Listing> = {}): Listing {
  return {
    source: "remoteok",
    sourceLabel: "Remote OK",
    externalId: "ro-1",
    url: "https://remoteok.com/remote-jobs/ro-1",
    applyUrl: "https://acme.example/apply",
    company: "Acme",
    title: "React Developer",
    location: "Worldwide",
    remote: true,
    postedAt: "2026-12-01T00:00:00.000Z",
    text: "Build React apps.",
    applyPolicy: "any",
    ...over,
  };
}

describe("SearchRepo hits", () => {
  test("recordHit then hitSeen is true", () => {
    const { repo } = setup();
    expect(repo.hitSeen("remoteok", "ro-1")).toBe(false);
    const hit = repo.recordHit(listing(), "admitted", null, "acme|react developer");
    expect(repo.hitSeen("remoteok", "ro-1")).toBe(true);
    expect(repo.hitSeen("remoteok", "other")).toBe(false);
    expect(repo.hitSeen("jobicy", "ro-1")).toBe(false);
    expect(hit).toMatchObject({
      source: "remoteok",
      externalId: "ro-1",
      dedupKey: "acme|react developer",
      status: "admitted",
      reason: null,
      jobId: null,
    });
    expect(hit.listing).toEqual(listing());
    expect(hit.foundAt).toBe(hit.updatedAt);
  });

  test("UNIQUE(source, external_id) rejects a second insert", () => {
    const { repo } = setup();
    repo.recordHit(listing(), "admitted", null, "k");
    expect(() => repo.recordHit(listing({ title: "Other" }), "filtered", "title_mismatch", "k2")).toThrow(/UNIQUE/);
  });

  test("updateHit changes status, reason and job id, and keeps the rest", () => {
    const { repo, jobs } = setup();
    const job = jobs.insertJob({ sourceKind: "url", sourceText: "x", sourceUrl: "https://remoteok.com/remote-jobs/ro-1" });
    const hit = repo.recordHit(listing(), "deferred", "over_run_cap", "k");
    const updated = repo.updateHit(hit.id, { status: "admitted", reason: null, jobId: job.id });
    expect(updated).toMatchObject({ id: hit.id, status: "admitted", reason: null, jobId: job.id, dedupKey: "k" });
    expect(updated.updatedAt >= hit.updatedAt).toBe(true);
    const onlyReason = repo.updateHit(hit.id, { reason: "later" });
    expect(onlyReason).toMatchObject({ status: "admitted", reason: "later", jobId: job.id });
    expect(() => repo.updateHit(9999, { status: "failed" })).toThrow(/not found/);
  });

  test("deferredHits returns oldest first with the listing parsed", () => {
    const { repo } = setup();
    repo.recordHit(listing({ externalId: "a", title: "A" }), "deferred", "over_run_cap", "ka");
    repo.recordHit(listing({ externalId: "b", title: "B" }), "admitted", null, "kb");
    repo.recordHit(listing({ externalId: "c", title: "C" }), "deferred", "over_day_cap", "kc");
    repo.recordHit(listing({ externalId: "d", title: "D" }), "deferred", "over_run_cap", "kd");
    const hits = repo.deferredHits(2);
    expect(hits.map((h) => h.externalId)).toEqual(["a", "c"]);
    expect(hits[0]?.listing.title).toBe("A");
    expect(hits[0]?.listing.applyPolicy).toBe("any");
    expect(repo.deferredHits(10)).toHaveLength(3);
  });

  test("countSince counts only hits of that status after the time", () => {
    const { repo, db } = setup();
    const a = repo.recordHit(listing({ externalId: "a" }), "admitted", null, "ka");
    repo.recordHit(listing({ externalId: "b" }), "admitted", null, "kb");
    repo.recordHit(listing({ externalId: "c" }), "filtered", "too_old", "kc");
    // The count reads the time the status was last set, so a hit deferred earlier and admitted now counts as now.
    db.prepare("UPDATE search_hits SET found_at = ?, updated_at = ? WHERE id = ?").run("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", a.id);
    const late = repo.recordHit(listing({ externalId: "late" }), "deferred", "over_run_cap", "kl");
    db.prepare("UPDATE search_hits SET found_at = ? WHERE id = ?").run("2026-01-01T00:00:00.000Z", late.id);
    repo.updateHit(late.id, { status: "admitted" });
    expect(repo.countSince("admitted", "2026-06-01T00:00:00.000Z")).toBe(2);
    expect(repo.countSince("admitted", "2025-01-01T00:00:00.000Z")).toBe(3);
    expect(repo.countSince("filtered", "2025-01-01T00:00:00.000Z")).toBe(1);
    expect(repo.countSince("failed", "2025-01-01T00:00:00.000Z")).toBe(0);
  });

  test("recentHits returns the newest first, limited", () => {
    const { repo } = setup();
    for (const id of ["a", "b", "c"]) repo.recordHit(listing({ externalId: id }), "filtered", "too_old", `k${id}`);
    expect(repo.recentHits(2).map((h) => h.externalId)).toEqual(["c", "b"]);
  });

  test("hitForJob finds the hit that created the job", () => {
    const { repo, jobs } = setup();
    const job = jobs.insertJob({ sourceKind: "url", sourceText: "x", sourceUrl: null, origin: "search" });
    const hit = repo.recordHit(listing(), "admitted", null, "k");
    expect(repo.hitForJob(job.id)).toBeNull();
    repo.updateHit(hit.id, { jobId: job.id });
    expect(repo.hitForJob(job.id)?.id).toBe(hit.id);
  });
});

describe("SearchRepo source state, validators, robots, meta", () => {
  test("source state saves, updates and lists", () => {
    const { repo } = setup();
    expect(repo.sourceState("remoteok")).toBeNull();
    const state: SourceState = {
      sourceId: "remoteok",
      lastRunAt: "2026-12-04T10:00:00.000Z",
      nextRunAt: "2026-12-04T16:00:00.000Z",
      lastStatus: "ok",
      lastDetail: null,
      foundLastRun: 7,
      consecutiveFailures: 0,
    };
    repo.saveSourceState(state);
    expect(repo.sourceState("remoteok")).toEqual(state);
    repo.saveSourceState({ ...state, lastStatus: "error", lastDetail: "timeout", consecutiveFailures: 2 });
    expect(repo.sourceState("remoteok")).toMatchObject({ lastStatus: "error", lastDetail: "timeout", consecutiveFailures: 2 });
    repo.saveSourceState({ ...state, sourceId: "greenhouse:acme", nextRunAt: null, lastRunAt: null, lastStatus: null });
    expect(repo.listSourceStates().map((s) => s.sourceId).sort()).toEqual(["greenhouse:acme", "remoteok"]);
    expect(repo.sourceState("greenhouse:acme")).toMatchObject({ nextRunAt: null, lastRunAt: null, lastStatus: null });
  });

  test("validators and robots round-trip", () => {
    const { repo } = setup();
    expect(repo.validators("https://remoteok.com/api")).toBeNull();
    repo.saveValidators("https://remoteok.com/api", { etag: '"abc"', lastModified: "Wed, 01 Dec 2026 00:00:00 GMT" });
    expect(repo.validators("https://remoteok.com/api")).toEqual({ etag: '"abc"', lastModified: "Wed, 01 Dec 2026 00:00:00 GMT" });
    repo.saveValidators("https://remoteok.com/api", { etag: null, lastModified: null });
    expect(repo.validators("https://remoteok.com/api")).toEqual({ etag: null, lastModified: null });

    expect(repo.robots("https://remoteok.com")).toBeNull();
    repo.saveRobots("https://remoteok.com", { status: 200, body: "User-agent: *\nAllow: /", fetchedAt: "2026-12-04T10:00:00.000Z" });
    expect(repo.robots("https://remoteok.com")).toEqual({
      status: 200,
      body: "User-agent: *\nAllow: /",
      fetchedAt: "2026-12-04T10:00:00.000Z",
    });
    repo.saveRobots("https://remoteok.com", { status: 404, body: null, fetchedAt: "2026-12-05T10:00:00.000Z" });
    expect(repo.robots("https://remoteok.com")).toEqual({ status: 404, body: null, fetchedAt: "2026-12-05T10:00:00.000Z" });
  });

  test("meta stores and overwrites a value", () => {
    const { repo } = setup();
    expect(repo.meta("digest_sent_at")).toBeNull();
    repo.setMeta("digest_sent_at", "2026-12-04T19:00:00.000Z");
    repo.setMeta("digest_sent_at", "2026-12-05T19:00:00.000Z");
    expect(repo.meta("digest_sent_at")).toBe("2026-12-05T19:00:00.000Z");
  });
});
