import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Vault } from "../src/accounts/vault.js";
import type { Ai, EmailDraft, FormAnswers, Triage } from "../src/ai/types.js";
import type { EmailSender } from "../src/apply/emailSender.js";
import { resolvePaths, type Paths } from "../src/config/paths.js";
import { loadSecrets, saveSecrets } from "../src/config/secrets.js";
import { DEFAULT_SETTINGS, type Settings } from "../src/config/settings.js";
import { openDb } from "../src/db/db.js";
import { JobRepo, type JobRow } from "../src/db/jobs.js";
import { processJob, type PipelineDeps } from "../src/pipeline/processJob.js";
import { PortalMemory } from "../src/portal/decide.js";
import { PortalTaskRepo, QUEUE_TTL_MS } from "../src/portal/tasks.js";
import { emptyProfile, type Profile } from "../src/profile/schema.js";
import { addResume, saveProfile } from "../src/profile/store.js";
import { createApp } from "../src/web/app.js";
import { createPortalApiDeps, recoverAtStartup, runPeriodicSweep } from "../src/wiring.js";

const HOST = "127.0.0.1:4477";
const TOKEN = "cd".repeat(32);
const EXT_ORIGIN = `chrome-extension://${"a".repeat(32)}`;
const NAUKRI_URL = "https://www.naukri.com/job-listings-react-developer-acme-pune-1";

const PROFILE: Profile = { ...emptyProfile(), fullName: "Asha Rao", email: "asha@example.com", location: "Pune" };

const tmpDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const triage: Triage = {
  company: "Acme",
  role: "React Developer",
  location: "Pune",
  isRemote: false,
  contactEmails: [],
  applyUrls: [],
  requirements: ["React"],
  fitScore: 90,
  fitReason: "Strong match",
  resumeId: null,
  postText: "Acme is hiring a React Developer in Pune.",
};

class FakeAi implements Ai {
  async triage(): Promise<Triage> {
    return triage;
  }
  async writeEmail(): Promise<EmailDraft> {
    return { subject: "s", body: "b", factsUsed: [], unknownQuestion: null };
  }
  async answerFormFields(): Promise<FormAnswers> {
    return { answers: [] };
  }
}

const sender: EmailSender = { send: async () => ({ messageId: "<id@test>" }) };

function setup(settings: Partial<Settings> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-wiring-portal-"));
  tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  saveProfile(paths, PROFILE);
  addResume(paths, "General", "cv.pdf", new Uint8Array([37, 80, 68, 70]));
  saveSecrets(paths, {
    anthropicApiKey: "sk-ant-test-1234567890",
    gmailAddress: "me@gmail.com",
    gmailAppPassword: "abcd efgh ijkl mnop",
    extensionToken: TOKEN,
  });
  const db = openDb(":memory:");
  const repo = new JobRepo(db);
  const portalTasks = new PortalTaskRepo(db);
  const current: Settings = { ...DEFAULT_SETTINGS, practiceMode: false, portalApplyMode: "assisted", ...settings };
  const clock = { now: new Date("2026-12-04T10:00:00Z") };
  const stateChanges: JobRow[] = [];
  const pipeline: PipelineDeps & { portalTasks: PortalTaskRepo } = {
    repo,
    ai: new FakeAi(),
    sender,
    paths,
    getProfile: () => PROFILE,
    getSettings: () => current,
    now: () => clock.now,
    openPage: async () => {
      throw new Error("no browser in these tests");
    },
    vault: new Vault(paths),
    mail: { fetchSince: async () => [] },
    getSecrets: () => loadSecrets(paths),
    onStateChange: (job) => void stateChanges.push(job),
    portalTasks,
  };
  const portal = createPortalApiDeps(pipeline, { memory: new PortalMemory(), startFormChannel: async () => undefined });

  let posts = 0;
  async function submit(): Promise<JobRow> {
    posts += 1;
    const text = `${triage.postText} (post ${posts})`;
    const job = repo.insertJob({ sourceKind: "text", sourceText: text, sourceUrl: NAUKRI_URL });
    return processJob(job.id, { kind: "text", text, url: NAUKRI_URL }, pipeline);
  }
  const job = (id: number): JobRow => {
    const row = repo.get(id);
    if (row === null) throw new Error("job vanished");
    return row;
  };
  return { repo, portalTasks, pipeline, portal, clock, stateChanges, current, db, submit, job };
}

describe("createPortalApiDeps", () => {
  test("uses the app's own task queue", () => {
    const t = setup();
    expect(t.portal.tasks).toBe(t.portalTasks);
  });

  test("decide runs the real decision: a login wall hands the job to the user", async () => {
    const t = setup();
    const queued = await t.submit();
    const leased = t.portalTasks.nextOpen(t.clock.now, 0);
    expect(leased).not.toBeNull();
    const { leaseId: _lease, ...task } = leased!;

    const action = await t.portal.decide(task, { kind: "login" });

    expect(action).toMatchObject({ type: "stop" });
    expect(t.job(queued.id)).toMatchObject({ state: "needs_user", reason: "portal: portal_login_required" });
  });

  test("onExpired fails the job as portal_timeout and tells the state-change hook", async () => {
    const t = setup();
    const queued = await t.submit();
    t.clock.now = new Date(t.clock.now.getTime() + QUEUE_TTL_MS + 1000);
    const expired = t.portalTasks.expireStale(t.clock.now);
    expect(expired).toHaveLength(1);
    t.stateChanges.length = 0;

    await t.portal.onExpired?.(expired);

    expect(t.job(queued.id)).toMatchObject({ state: "failed", reason: "portal: portal_timeout" });
    expect(t.stateChanges.map((j) => j.id)).toContain(queued.id);
  });

  test("onRejected fails the job with the rejection reason", async () => {
    const t = setup();
    const queued = await t.submit();
    const task = t.portalTasks.forJob(queued.id)[0]!;
    t.portalTasks.close(task.id, "failed", t.clock.now);

    await t.portal.onRejected?.(task, "portal_url_rejected");

    expect(t.job(queued.id)).toMatchObject({ state: "failed", reason: "portal: portal_url_rejected" });
  });
});

describe("the portal routes inside the app", () => {
  function appFor(t: ReturnType<typeof setup>) {
    return createApp({
      ...t.pipeline,
      fetchFn: async () => {
        throw new Error("no network in tests");
      },
      onSecretsChanged: () => {},
      allowedHosts: [HOST, "localhost:4477"],
      portal: t.portal,
    });
  }
  const headers = { host: HOST, origin: EXT_ORIGIN, authorization: `Bearer ${TOKEN}` };

  test("a queued task is handed out, and a login report ends in needs_user", async () => {
    const t = setup();
    const queued = await t.submit();
    const app = appFor(t);

    const next = await app.request(`http://${HOST}/api/portal/next`, { headers });
    expect(next.status).toBe(200);
    const body = (await next.json()) as { taskId: number; leaseId: string; url: string };
    expect(body.url).toBe(NAUKRI_URL);

    const reported = await app.request(`http://${HOST}/api/portal/report`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ taskId: body.taskId, leaseId: body.leaseId, observation: { kind: "login" } }),
    });
    expect(reported.status).toBe(200);
    expect(await reported.json()).toMatchObject({ action: { type: "stop" } });
    expect(t.job(queued.id).state).toBe("needs_user");
  });

  test("a task that waited too long is timed out by the next request and its job fails", async () => {
    const t = setup();
    const queued = await t.submit();
    const app = appFor(t);
    t.clock.now = new Date(t.clock.now.getTime() + QUEUE_TTL_MS + 1000);

    const next = await app.request(`http://${HOST}/api/portal/next`, { headers });
    expect(next.status).toBe(204);
    // onExpired runs after the response, in the pipeline queue.
    await vi.waitFor(() => expect(t.job(queued.id)).toMatchObject({ state: "failed", reason: "portal: portal_timeout" }));
  });

  test("with portal apply off the next route stays quiet and no task is handed out", async () => {
    const t = setup();
    await t.submit();
    t.current.portalApplyMode = "off";

    const next = await appFor(t).request(`http://${HOST}/api/portal/next`, { headers });

    expect(next.status).toBe(204);
  });
});

describe("recoverAtStartup", () => {
  test("a handed-out task fails as portal_interrupted and is never handed out again", async () => {
    const t = setup();
    const queued = await t.submit();
    t.portalTasks.nextOpen(t.clock.now, 0);

    const result = recoverAtStartup(t.pipeline);

    expect(result).toEqual({ interruptedSubmits: 0, interruptedPortalTasks: 1 });
    expect(t.job(queued.id)).toMatchObject({ state: "failed", reason: "portal: portal_interrupted" });
    expect(t.portalTasks.forJob(queued.id).every((task) => task.status !== "open")).toBe(true);
    t.clock.now = new Date(t.clock.now.getTime() + 10 * 60_000);
    expect(t.portalTasks.nextOpen(t.clock.now, 0)).toBeNull();
  });

  test("a task that was only queued stays queued", async () => {
    const t = setup();
    const queued = await t.submit();

    expect(recoverAtStartup(t.pipeline).interruptedPortalTasks).toBe(0);

    expect(t.job(queued.id)).toMatchObject({ state: "ready", reason: "portal_queued" });
    expect(t.portalTasks.forJob(queued.id)[0]?.status).toBe("open");
  });

  test("an open portal submit becomes unconfirmed first, and the interrupted task does not hide that", async () => {
    const t = setup({ portalApplyMode: "auto" });
    const queued = await t.submit();
    const task = t.portalTasks.nextOpen(t.clock.now, 0)!;
    t.repo.recordApplication({
      jobId: queued.id,
      channel: "portal",
      target: NAUKRI_URL,
      status: "submitting",
      payloadJson: JSON.stringify({ taskId: task.id, url: NAUKRI_URL }),
      error: null,
    });

    const result = recoverAtStartup(t.pipeline);

    expect(result.interruptedSubmits).toBe(1);
    expect(t.job(queued.id)).toMatchObject({ state: "failed", reason: "portal: unconfirmed_submit" });
  });

  test("an app without a portal queue recovers nothing from the portal", () => {
    const t = setup();
    const { portalTasks: _unused, ...withoutPortal } = t.pipeline;

    expect(recoverAtStartup(withoutPortal)).toEqual({ interruptedSubmits: 0, interruptedPortalTasks: 0 });
  });
});

describe("runPeriodicSweep", () => {
  test("times out a stale task even when the extension never asks for work", async () => {
    const t = setup();
    const queued = await t.submit();
    t.clock.now = new Date(t.clock.now.getTime() + QUEUE_TTL_MS + 1000);

    const result = await runPeriodicSweep(t.pipeline);

    expect(result).toMatchObject({ portalExpired: 1, failures: [] });
    expect(t.job(queued.id)).toMatchObject({ state: "failed", reason: "portal: portal_timeout" });
  });

  test("settles a job that waits as portal_queued with no task left", async () => {
    const t = setup();
    const queued = await t.submit();
    const task = t.portalTasks.forJob(queued.id)[0]!;
    t.portalTasks.close(task.id, "failed", t.clock.now);

    await runPeriodicSweep(t.pipeline);

    expect(t.job(queued.id)).toMatchObject({ state: "failed", reason: "portal: portal_task_closed" });
  });

  test("leaves a healthy queued task alone", async () => {
    const t = setup();
    const queued = await t.submit();

    const result = await runPeriodicSweep(t.pipeline);

    expect(result).toEqual({ rechecked: 0, portalExpired: 0, failures: [] });
    expect(t.job(queued.id)).toMatchObject({ state: "ready", reason: "portal_queued" });
  });

  test("still re-checks jobs that wait on the daily cap", async () => {
    const t = setup({ portalApplyMode: "off" });
    const parked = repoParked(t);

    const result = await runPeriodicSweep(t.pipeline);

    expect(result.rechecked).toBe(1);
    expect(result.failures).toEqual([]);
    expect(t.job(parked.id).reason).not.toBe("daily_cap");
  });

  test("a failing portal sweep is reported by class and does not stop the daily sweep", async () => {
    const t = setup({ portalApplyMode: "off" });
    const parked = repoParked(t);
    vi.spyOn(t.portalTasks, "expireStale").mockImplementation(() => {
      throw new TypeError("boom");
    });

    const result = await runPeriodicSweep(t.pipeline);

    expect(result.rechecked).toBe(1);
    expect(result.failures).toEqual(["TypeError"]);
    expect(t.job(parked.id).reason).not.toBe("daily_cap");
  });

  test("a failing daily sweep does not stop the portal sweep", async () => {
    const t = setup();
    const queued = await t.submit();
    t.clock.now = new Date(t.clock.now.getTime() + QUEUE_TTL_MS + 1000);
    vi.spyOn(t.repo, "listByState").mockImplementationOnce(() => {
      throw new RangeError("boom");
    });

    const result = await runPeriodicSweep(t.pipeline);

    expect(result.failures).toEqual(["RangeError"]);
    expect(result.portalExpired).toBe(1);
    expect(t.job(queued.id)).toMatchObject({ state: "failed", reason: "portal: portal_timeout" });
  });
});

/** A job parked on the daily cap, as the pipeline leaves it. */
function repoParked(t: ReturnType<typeof setup>): JobRow {
  const job = t.repo.insertJob({ sourceKind: "text", sourceText: "parked post", sourceUrl: null });
  t.repo.update(job.id, { state: "ready", reason: "daily_cap" });
  return t.job(job.id);
}
