import { describe, expect, test } from "vitest";
import type { JobRow } from "../../src/db/jobs.js";
import { renderJob } from "../../src/web/views/job.js";
import { type JobSummary, STATE_TONES, STAT_GROUPS, renderJobs, stateTone } from "../../src/web/views/jobs.js";

/** The smallest Job page view for a job in this state. */
function jobView(state: JobRow["state"]): Parameters<typeof renderJob>[0] {
  const row: JobRow = {
    id: 7,
    sourceKind: "text",
    sourceText: "A job post",
    sourceUrl: null,
    dedupKey: null,
    state,
    reason: null,
    triageJson: null,
    pendingQuestion: null,
    pendingData: null,
    factCheckRounds: 0,
    remindedAt: null,
    stateChangedAt: null,
    origin: "user",
    createdAt: "2026-12-14 10:00",
    updatedAt: "2026-12-14 10:00",
  };
  return {
    job: row,
    triage: null,
    applications: [],
    noResumeQuestion: "",
    pendingKind: null,
    retryAction: null,
    applyLink: null,
    canRetryForm: false,
    canMarkDone: false,
  };
}

function job(id: number, state: string, overrides: Partial<JobSummary> = {}): JobSummary {
  return { id, createdAt: "2026-12-14 10:00", company: "Acme", role: "Engineer", fit: "80", state, reason: "", ...overrides };
}

/** The value shown in the Stat card with this label. */
function statValue(html: string, label: string): string | undefined {
  const escaped = label.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return new RegExp(`>${escaped}</div><div[^>]*>([^<]*)</div>`).exec(html)?.[1];
}

describe("jobs page", () => {
  test("stats row counts states", () => {
    const applied = Object.keys(STAT_GROUPS).filter((s) => STAT_GROUPS[s] === "Applied");
    const needsYou = Object.keys(STAT_GROUPS).filter((s) => STAT_GROUPS[s] === "Needs you");
    // Applied counts only really-sent jobs; a practice run is its own group.
    expect(applied).toEqual(["sent"]);
    expect(STAT_GROUPS["practiced"]).toBe("Practiced");
    expect(needsYou).toEqual(expect.arrayContaining(["needs_input", "needs_user"]));
    expect(STAT_GROUPS["dropped"]).toBe("Skipped/failed");
    expect(STAT_GROUPS["failed"]).toBe("Skipped/failed");

    const html = renderJobs({
      jobs: [job(1, "sent"), job(2, "sent"), job(3, "needs_user"), job(4, "dropped"), job(5, "practiced")],
      practiceMode: false,
    });
    expect(statValue(html, "Applied")).toBe("2");
    expect(statValue(html, "Practiced")).toBe("1");
    expect(statValue(html, "Needs you")).toBe("1");
    expect(statValue(html, "Skipped/failed")).toBe("1");
    expect(statValue(html, "New")).toBe("0");
    expect(statValue(html, "In progress")).toBe("0");

    const practiceOnly = renderJobs({ jobs: [job(1, "practiced"), job(2, "practiced")], practiceMode: true });
    expect(statValue(practiceOnly, "Applied")).toBe("0");
    expect(statValue(practiceOnly, "Practiced")).toBe("2");
  });

  test("every job state belongs to a stat group", () => {
    for (const state of ["new", "dropped", "needs_input", "needs_user", "ready", "sent", "practiced", "failed", "expired"]) {
      expect(STAT_GROUPS[state], state).toBeDefined();
    }
  });

  test("job title with html is escaped", () => {
    const html = renderJobs({
      jobs: [job(1, "new", { role: '<script>alert(1)</script> & "Co"', company: '<script>alert(1)</script> & "Co"' })],
      practiceMode: false,
    });
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &amp;");
    expect(html).not.toContain("<script>alert");
  });

  test("each row shows its state as a pill with the legacy state class", () => {
    const html = renderJobs({ jobs: [job(1, "needs_input")], practiceMode: false });
    expect(html).toMatch(/<span class="[^"]*\bstate\b[^"]*">needs_input<\/span>/);
    expect(html).toContain('href="/jobs/1"');
  });

  test("pills are coloured per state: dropped and expired are neutral, only failed is danger", () => {
    expect(stateTone("dropped")).toBe("neutral");
    expect(stateTone("expired")).toBe("neutral");
    expect(stateTone("failed")).toBe("danger");
    expect(stateTone("sent")).toBe("ok");
    expect(stateTone("practiced")).toBe("ok");
    expect(stateTone("needs_input")).toBe("warn");
    expect(stateTone("needs_user")).toBe("warn");
    expect(stateTone("new")).toBe("neutral");
    expect(stateTone("ready")).toBe("neutral");
    expect(stateTone("something_else")).toBe("neutral");
    for (const state of Object.keys(STAT_GROUPS)) expect(STATE_TONES[state], state).toBeDefined();

    const pill = (state: string): string =>
      new RegExp(`<span class="([^"]*)">${state}</span>`).exec(renderJobs({ jobs: [job(1, state)], practiceMode: false }))?.[1] ?? "";
    expect(pill("dropped")).toContain("bg-neutral");
    expect(pill("dropped")).not.toContain("bg-danger");
    expect(pill("failed")).toContain("bg-danger");
  });

  test("the job page header pill uses the same per-state tone", () => {
    const html = renderJob(jobView("dropped"));
    const cls = /<span class="([^"]*\bstate\b[^"]*)">dropped<\/span>/.exec(html)?.[1] ?? "";
    expect(cls).toContain("bg-neutral");
    expect(cls).not.toContain("bg-danger");
  });

  test("empty list shows the empty state", () => {
    const html = renderJobs({ jobs: [], practiceMode: false });
    expect(html).toContain("No jobs yet.");
    expect(html).not.toContain("<table");
  });

  test("the page is a full kit page with the jobs nav item active and no inline script", () => {
    const html = renderJobs({ jobs: [job(1, "sent")], practiceMode: true, error: "Bad <input>" });
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).not.toContain('class="legacy"');
    expect(html).toMatch(/<a href="\/jobs"[^>]*aria-current="page"/);
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/);
    expect(html).not.toMatch(/\son[a-z]+=/);
    expect(html).toMatch(/class="[^"]*\berrbox\b[^"]*"/);
    expect(html).toContain("Bad &lt;input&gt;");
    expect(html).toMatch(/class="[^"]*\bwarn\b[^"]*"/);
  });
});
