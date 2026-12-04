import { describe, expect, test } from "vitest";
import { openDb } from "../../src/db/db.js";
import { JobRepo } from "../../src/db/jobs.js";
import {
  ASSISTED_WAIT_MS,
  PortalTaskRepo,
  PortalUrlRejectedError,
  QUEUE_TTL_MS,
  STEP_DEADLINE_MS,
  isAllowedPortalUrl,
} from "../../src/portal/tasks.js";

const T0 = new Date("2026-12-04T10:00:00.000Z");
const at = (offsetMs: number): Date => new Date(T0.getTime() + offsetMs);
const URL1 = "https://www.naukri.com/job-listings-react-developer-acme-1";
const URL2 = "https://www.naukri.com/job-listings-node-developer-acme-2";

function setup() {
  const db = openDb(":memory:");
  const jobs = new JobRepo(db);
  const tasks = new PortalTaskRepo(db);
  const job = () => jobs.insertJob({ sourceKind: "text", sourceText: "post", sourceUrl: null }).id;
  return { tasks, job, db };
}

describe("PortalTaskRepo.create and get", () => {
  test("creates an open task at step start with a queue deadline", () => {
    const { tasks, job } = setup();
    const jobId = job();
    const task = tasks.create({ jobId, url: URL1, mode: "assisted" }, T0);
    expect(task).toMatchObject({
      jobId,
      url: URL1,
      mode: "assisted",
      step: "start",
      status: "open",
      lastActionAt: null,
      createdAt: T0.toISOString(),
      deadlineAt: at(QUEUE_TTL_MS).toISOString(),
    });
    expect(tasks.get(task.id)).toEqual(task);
  });

  test("get returns null for an unknown id", () => {
    expect(setup().tasks.get(99)).toBeNull();
  });

  test("forJob lists a job's tasks, oldest first", () => {
    const { tasks, job } = setup();
    const a = job();
    const b = job();
    const first = tasks.create({ jobId: a, url: URL1, mode: "auto" }, T0);
    tasks.create({ jobId: b, url: URL2, mode: "auto" }, T0);
    const second = tasks.create({ jobId: a, url: URL1, mode: "auto" }, at(1000));
    expect(tasks.forJob(a).map((t) => t.id)).toEqual([first.id, second.id]);
  });

  test("a task needs an existing job", () => {
    const { tasks } = setup();
    expect(() => tasks.create({ jobId: 4242, url: URL1, mode: "auto" }, T0)).toThrow();
  });
});

const REJECTED_URLS: [string, string][] = [
  ["a LinkedIn job", "https://www.linkedin.com/jobs/view/123"],
  ["a LinkedIn host with a trailing dot", "https://www.linkedin.com./jobs/view/123"],
  ["the lnkd.in shortener", "https://lnkd.in/abc"],
  ["plain http", "http://www.naukri.com/job-listings-react-developer-acme-1"],
  ["naukri.com.evil.io", "https://naukri.com.evil.io/job-listings-1"],
  ["www.naukri.com.evil.io", "https://www.naukri.com.evil.io/job-listings-1"],
  ["the apex naukri.com", "https://naukri.com/job-listings-1"],
  ["another naukri subdomain", "https://m.naukri.com/job-listings-1"],
  ["a subdomain of www.naukri.com", "https://evil.www.naukri.com/job-listings-1"],
  ["userinfo that spoofs the host", "https://www.naukri.com@evil.example/job-listings-1"],
  ["credentials on the real host", "https://user:pw@www.naukri.com/job-listings-1"],
  ["a non-default port", "https://www.naukri.com:8443/job-listings-1"],
  ["a javascript: URL", "javascript:alert(1)"],
  ["a file: URL", "file:///C:/secret.txt"],
  ["text that is not a URL", "not a url"],
  ["an empty string", ""],
];

describe("isAllowedPortalUrl", () => {
  test.each([
    URL1,
    "https://www.naukri.com/job-listings-x?src=jobsearchDesk&sid=1#top",
    "HTTPS://WWW.NAUKRI.COM/job-listings-1",
  ])("allows %s", (url) => {
    expect(isAllowedPortalUrl(url)).toBe(true);
  });

  test.each(REJECTED_URLS)("refuses %s", (_name, url) => {
    expect(isAllowedPortalUrl(url)).toBe(false);
  });
});

describe("PortalTaskRepo.create refuses URLs outside the allowlist (server-side)", () => {
  test.each(REJECTED_URLS)("%s throws PortalUrlRejectedError and stores nothing", (_name, url) => {
    const { tasks, job } = setup();
    const jobId = job();
    expect(() => tasks.create({ jobId, url, mode: "auto" }, T0)).toThrow(PortalUrlRejectedError);
    expect(tasks.forJob(jobId)).toEqual([]);
  });

  test("the error is typed and does not echo the URL", () => {
    const { tasks, job } = setup();
    const url = "https://www.linkedin.com/jobs/view/987654";
    let caught: unknown;
    try {
      tasks.create({ jobId: job(), url, mode: "auto" }, T0);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PortalUrlRejectedError);
    expect((caught as Error).name).toBe("PortalUrlRejectedError");
    expect((caught as Error).message).not.toContain("987654");
  });
});

describe("PortalTaskRepo.nextOpen", () => {
  test("returns null when there is no task", () => {
    expect(setup().tasks.nextOpen(T0, 90)).toBeNull();
  });

  test("hands out the oldest task and starts it with a 3-minute step deadline", () => {
    const { tasks, job } = setup();
    const first = tasks.create({ jobId: job(), url: URL1, mode: "assisted" }, T0);
    tasks.create({ jobId: job(), url: URL2, mode: "assisted" }, at(1000));
    const next = tasks.nextOpen(at(5000), 90);
    expect(next?.id).toBe(first.id);
    expect(next?.lastActionAt).toBe(at(5000).toISOString());
    expect(next?.deadlineAt).toBe(at(5000 + STEP_DEADLINE_MS).toISOString());
  });

  test("hands the task out with a random lease id, and the same task is never handed out twice", () => {
    const { tasks, job } = setup();
    const first = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    tasks.create({ jobId: job(), url: URL2, mode: "auto" }, T0);
    const lease = tasks.nextOpen(at(1000), 90);
    expect(lease?.id).toBe(first.id);
    expect(lease?.leaseId).toMatch(/^[0-9a-f]{32}$/);
    // Two "different" extensions asking back to back: only the first gets anything. The second task
    // waits too, because only one task runs at a time.
    expect(tasks.nextOpen(at(1001), 90)).toBeNull();
    expect(tasks.nextOpen(at(2000), 90)).toBeNull();
    expect(tasks.nextOpen(at(2000 + STEP_DEADLINE_MS - 2000 - 1), 90)).toBeNull();
  });

  test("each hand-out gets its own lease id", () => {
    const { tasks, job } = setup();
    tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    tasks.create({ jobId: job(), url: URL2, mode: "auto" }, T0);
    const a = tasks.nextOpen(at(0), 45);
    tasks.close(a?.id ?? 0, "done", at(1000));
    const b = tasks.nextOpen(at(1000 + 45_000), 45);
    expect(b?.id).not.toBe(a?.id);
    expect(b?.leaseId).not.toBe(a?.leaseId);
  });

  test("once the leased task passes its step deadline it is expired and the next task can start", () => {
    const { tasks, job } = setup();
    const first = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    const second = tasks.create({ jobId: job(), url: URL2, mode: "auto" }, T0);
    tasks.nextOpen(at(0), 90);
    tasks.expireStale(at(STEP_DEADLINE_MS));
    expect(tasks.get(first.id)?.status).toBe("timeout");
    expect(tasks.nextOpen(at(STEP_DEADLINE_MS), 90)?.id).toBe(second.id);
  });

  test("after a restart (leases are in memory) a task in progress is handed out once more, with a new lease", () => {
    const { tasks, job, db } = setup();
    const task = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    const oldLease = tasks.nextOpen(at(1000), 90);
    const restarted = new PortalTaskRepo(db);
    expect(restarted.isLeaseHolder(task.id, oldLease?.leaseId ?? "")).toBe(false);
    const again = restarted.nextOpen(at(2000), 90);
    expect(again?.id).toBe(task.id);
    expect(again?.leaseId).not.toBe(oldLease?.leaseId);
    expect(restarted.nextOpen(at(2001), 90)).toBeNull();
  });

  test("keeps the minimum gap after the previous task, measured from its last action", () => {
    const { tasks, job } = setup();
    const first = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    const second = tasks.create({ jobId: job(), url: URL2, mode: "auto" }, T0);
    tasks.nextOpen(at(1000), 90);
    tasks.close(first.id, "done", at(20_000));
    expect(tasks.nextOpen(at(20_000 + 89_999), 90)).toBeNull();
    expect(tasks.nextOpen(at(20_000 + 90_000), 90)?.id).toBe(second.id);
  });

  test("a failed or timed-out task paces the next one too", () => {
    const { tasks, job } = setup();
    const first = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    tasks.create({ jobId: job(), url: URL2, mode: "auto" }, T0);
    tasks.nextOpen(at(1000), 90);
    tasks.close(first.id, "failed", at(2000));
    expect(tasks.nextOpen(at(50_000), 90)).toBeNull();
  });

  test("a queued task that never started does not pace anything", () => {
    const { tasks, job } = setup();
    const waiting = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    expect(tasks.nextOpen(at(1000), 90)?.id).toBe(waiting.id);
  });

  test("never hands out a closed task", () => {
    const { tasks, job } = setup();
    const only = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    tasks.close(only.id, "done", at(1000));
    expect(tasks.nextOpen(at(1_000_000), 45)).toBeNull();
  });

  test("does not hand out a task past its deadline (expire it first)", () => {
    const { tasks, job } = setup();
    tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    expect(tasks.nextOpen(at(QUEUE_TTL_MS + 1), 45)).toBeNull();
  });
});

describe("PortalTaskRepo.isLeaseHolder", () => {
  test("true only for the lease id that nextOpen returned", () => {
    const { tasks, job } = setup();
    const task = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    expect(tasks.isLeaseHolder(task.id, "anything")).toBe(false);
    const lease = tasks.nextOpen(at(1000), 90);
    expect(tasks.isLeaseHolder(task.id, lease?.leaseId ?? "")).toBe(true);
    expect(tasks.isLeaseHolder(task.id, "0".repeat(32))).toBe(false);
    expect(tasks.isLeaseHolder(task.id, "")).toBe(false);
    expect(tasks.isLeaseHolder(task.id + 1, lease?.leaseId ?? "")).toBe(false);
  });

  test("a lease does not survive the task closing or expiring", () => {
    const { tasks, job } = setup();
    const a = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    const leaseA = tasks.nextOpen(at(0), 45);
    tasks.close(a.id, "done", at(1000));
    expect(tasks.isLeaseHolder(a.id, leaseA?.leaseId ?? "")).toBe(false);

    const b = tasks.create({ jobId: job(), url: URL2, mode: "auto" }, at(2000));
    const leaseB = tasks.nextOpen(at(100_000), 45);
    tasks.expireStale(at(100_000 + STEP_DEADLINE_MS));
    expect(tasks.isLeaseHolder(b.id, leaseB?.leaseId ?? "")).toBe(false);
  });

  test("recording a step keeps the lease", () => {
    const { tasks, job } = setup();
    const task = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    const lease = tasks.nextOpen(at(0), 45);
    tasks.record(task.id, "apply", at(5000));
    expect(tasks.isLeaseHolder(task.id, lease?.leaseId ?? "")).toBe(true);
  });
});

describe("PortalTaskRepo.record", () => {
  test("sets the step and gives a fresh 3-minute deadline", () => {
    const { tasks, job } = setup();
    const task = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    tasks.nextOpen(at(1000), 90);
    const updated = tasks.record(task.id, "questions", at(60_000));
    expect(updated).toMatchObject({
      step: "questions",
      lastActionAt: at(60_000).toISOString(),
      deadlineAt: at(60_000 + STEP_DEADLINE_MS).toISOString(),
    });
  });

  test("entering waiting_for_user gives 30 minutes", () => {
    const { tasks, job } = setup();
    const task = tasks.create({ jobId: job(), url: URL1, mode: "assisted" }, T0);
    tasks.nextOpen(at(1000), 90);
    const updated = tasks.record(task.id, "waiting_for_user", at(60_000));
    expect(updated?.deadlineAt).toBe(at(60_000 + ASSISTED_WAIT_MS).toISOString());
  });

  test("more reports while waiting do not push the 30-minute deadline back", () => {
    const { tasks, job } = setup();
    const task = tasks.create({ jobId: job(), url: URL1, mode: "assisted" }, T0);
    tasks.nextOpen(at(1000), 90);
    tasks.record(task.id, "waiting_for_user", at(60_000));
    const again = tasks.record(task.id, "waiting_for_user", at(600_000));
    expect(again?.deadlineAt).toBe(at(60_000 + ASSISTED_WAIT_MS).toISOString());
    expect(again?.lastActionAt).toBe(at(600_000).toISOString());
  });

  test("every record moves the 3-minute deadline forward again", () => {
    const { tasks, job } = setup();
    const task = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    tasks.nextOpen(at(0), 90);
    tasks.record(task.id, "apply", at(100_000));
    expect(tasks.get(task.id)?.deadlineAt).toBe(at(100_000 + STEP_DEADLINE_MS).toISOString());
    tasks.record(task.id, "questions", at(250_000));
    expect(tasks.get(task.id)?.deadlineAt).toBe(at(250_000 + STEP_DEADLINE_MS).toISOString());
    expect(tasks.expireStale(at(100_000 + STEP_DEADLINE_MS + 1))).toEqual([]);
  });

  test("does not change a closed task", () => {
    const { tasks, job } = setup();
    const task = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    tasks.close(task.id, "done", at(1000));
    expect(tasks.record(task.id, "submit", at(2000))).toBeNull();
    expect(tasks.get(task.id)?.step).toBe("start");
  });

  test("an unknown id changes nothing", () => {
    expect(setup().tasks.record(404, "submit", T0)).toBeNull();
  });
});

describe("PortalTaskRepo.close", () => {
  test.each(["done", "failed", "timeout"] as const)("marks an open task %s", (status) => {
    const { tasks, job } = setup();
    const task = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    expect(tasks.close(task.id, status, at(5000))).toBe(true);
    expect(tasks.get(task.id)).toMatchObject({ status, lastActionAt: at(5000).toISOString() });
  });

  test("a closed task stays as it was: a second close changes nothing", () => {
    const { tasks, job } = setup();
    const task = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    tasks.close(task.id, "done", at(1000));
    expect(tasks.close(task.id, "failed", at(2000))).toBe(false);
    expect(tasks.get(task.id)?.status).toBe("done");
  });

  test("an unknown id changes nothing", () => {
    expect(setup().tasks.close(7, "done", T0)).toBe(false);
  });
});

describe("PortalTaskRepo.expireStale", () => {
  test("times out open tasks past their deadline and returns them", () => {
    const { tasks, job } = setup();
    const stale = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    tasks.nextOpen(at(1000), 90);
    const fresh = tasks.create({ jobId: job(), url: URL2, mode: "auto" }, at(100_000));
    const expired = tasks.expireStale(at(1000 + STEP_DEADLINE_MS + 1));
    expect(expired.map((t) => t.id)).toEqual([stale.id]);
    expect(tasks.get(stale.id)?.status).toBe("timeout");
    expect(tasks.get(fresh.id)?.status).toBe("open");
  });

  test("a task is not expired exactly at its deadline minus one millisecond", () => {
    const { tasks, job } = setup();
    const task = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    tasks.nextOpen(at(0), 90);
    expect(tasks.expireStale(at(STEP_DEADLINE_MS - 1))).toEqual([]);
    expect(tasks.get(task.id)?.status).toBe("open");
  });

  test("a task waiting for the user lives 30 minutes", () => {
    const { tasks, job } = setup();
    const task = tasks.create({ jobId: job(), url: URL1, mode: "assisted" }, T0);
    tasks.nextOpen(at(0), 90);
    tasks.record(task.id, "waiting_for_user", at(10_000));
    expect(tasks.expireStale(at(10_000 + ASSISTED_WAIT_MS - 1))).toEqual([]);
    expect(tasks.expireStale(at(10_000 + ASSISTED_WAIT_MS)).map((t) => t.id)).toEqual([task.id]);
  });

  test("a task that was never handed out expires after the queue time", () => {
    const { tasks, job } = setup();
    const task = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    expect(tasks.expireStale(at(QUEUE_TTL_MS - 1))).toEqual([]);
    expect(tasks.expireStale(at(QUEUE_TTL_MS)).map((t) => t.id)).toEqual([task.id]);
  });

  test("closed tasks are left alone", () => {
    const { tasks, job } = setup();
    const task = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    tasks.close(task.id, "done", at(1000));
    expect(tasks.expireStale(at(QUEUE_TTL_MS * 10))).toEqual([]);
    expect(tasks.get(task.id)?.status).toBe("done");
  });
});

describe("PortalTaskRepo after a restart", () => {
  test("failHandedOut closes every task that was handed out and leaves queued ones in the queue", () => {
    const { tasks, job } = setup();
    const running = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    const queued = tasks.create({ jobId: job(), url: URL2, mode: "auto" }, T0);
    const finished = tasks.create({ jobId: job(), url: URL1, mode: "auto" }, T0);
    // Closed long ago, so pacing does not hold the next one back.
    tasks.close(finished.id, "done", at(-3_600_000));
    expect(tasks.nextOpen(at(0), 90)?.id).toBe(running.id);
    tasks.record(running.id, "waiting_for_user", at(1000));

    const closed = tasks.failHandedOut(at(2000));
    // The task is returned as it was, so the caller can see the step it stopped at.
    expect(closed).toEqual([expect.objectContaining({ id: running.id, status: "open", step: "waiting_for_user" })]);
    expect(tasks.get(running.id)?.status).toBe("failed");
    expect(tasks.get(queued.id)?.status).toBe("open");
    expect(tasks.get(finished.id)?.status).toBe("done");
    // Never handed out again.
    expect(tasks.nextOpen(at(10 * 60_000), 90)?.id).toBe(queued.id);
    expect(tasks.failHandedOut(at(20 * 60_000)).map((t) => t.id)).toEqual([queued.id]);
  });

  test("hasOpen tells whether a job still has a queued or running task", () => {
    const { tasks, job } = setup();
    const jobId = job();
    expect(tasks.hasOpen(jobId)).toBe(false);
    const task = tasks.create({ jobId, url: URL1, mode: "auto" }, T0);
    expect(tasks.hasOpen(jobId)).toBe(true);
    tasks.close(task.id, "failed", T0);
    expect(tasks.hasOpen(jobId)).toBe(false);
  });
});
