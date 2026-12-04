import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Vault } from "../../src/accounts/vault.js";
import type { Ai, EmailDraft, FormAnswers, Triage } from "../../src/ai/types.js";
import type { EmailSender, OutgoingEmail } from "../../src/apply/emailSender.js";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo, type ApplicationRow, type JobRow } from "../../src/db/jobs.js";
import type { FieldDescriptor } from "../../src/forms/fields.js";
import {
  FACT_CHECK_QUESTION_PREFIX,
  RetryError,
  answerQuestion,
  canMarkDone,
  canRetryFormOnce,
  canRetryPortalOnce,
  channelMemosOf,
  markFormDone,
  pendingKindOf,
  processJob,
  recoverInterruptedSubmits,
  retryJob,
  retryKind,
  retryPortalOnce,
  type PipelineDeps,
} from "../../src/pipeline/processJob.js";
import {
  PORTAL_QUEUED,
  failPortalTask,
  onPortalTasksExpired,
  portalUrlOf,
  recoverInterruptedPortalTasks,
  sweepPortalTasks,
} from "../../src/pipeline/portal.js";
import { PortalMemory, decidePortalAction, portalMemoOf, type PortalDecideDeps } from "../../src/portal/decide.js";
import type { PortalAction, PortalObservation } from "../../src/portal/protocol.js";
import { ASSISTED_WAIT_MS, PortalTaskRepo, QUEUE_TTL_MS, STEP_DEADLINE_MS, stepAfter, type PortalTaskRow } from "../../src/portal/tasks.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { addResume, loadProfile, saveProfile } from "../../src/profile/store.js";
import { runDailySweep } from "../../src/web/app.js";

const NAUKRI_URL = "https://www.naukri.com/job-listings-react-developer-acme-pune-1";
const COMPANY_URL = "https://careers.acme.example/jobs/42";

const PROFILE: Profile = {
  ...emptyProfile(),
  fullName: "Asha Rao",
  email: "asha@example.com",
  phone: "+91 98765 43210",
  location: "Pune",
  answers: { "notice period": "30 days" },
};

const tmpDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

class FakeAi implements Ai {
  triageResult: Triage = triageFor();
  writeCalls = 0;
  draft: EmailDraft = {
    subject: "Application for React Developer",
    body: "Hello, I would like to apply for the React Developer role.",
    factsUsed: [],
    unknownQuestion: null,
  };
  formAnswers: (fields: FieldDescriptor[]) => FormAnswers = (fields) => ({
    answers: fields.map((f) => ({ id: f.id, value: "", source: "unknown" as const })),
  });

  async triage(): Promise<Triage> {
    return this.triageResult;
  }
  async writeEmail(): Promise<EmailDraft> {
    this.writeCalls += 1;
    return this.draft;
  }
  async answerFormFields(fields: FieldDescriptor[]): Promise<FormAnswers> {
    return this.formAnswers(fields);
  }
}

class FakeSender implements EmailSender {
  sent: OutgoingEmail[] = [];
  async send(mail: OutgoingEmail): Promise<{ messageId: string }> {
    this.sent.push(mail);
    return { messageId: `<msg-${this.sent.length}@test>` };
  }
}

function triageFor(overrides: Partial<Triage> = {}): Triage {
  return {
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
    ...overrides,
  };
}

function q(id: string, label: string, extra: Partial<FieldDescriptor> = {}): FieldDescriptor {
  return { id, label, kind: "text", required: true, options: [], optionTokens: [], name: null, ...extra };
}

const KNOWN_QUESTIONS: FieldDescriptor[] = [q("q1", "Full name"), q("q2", "Notice period")];
const APPLY: PortalObservation = { kind: "apply_button", button: "apply" };
const CONFIRMATION: PortalObservation = { kind: "confirmation" };
const questions = (list: FieldDescriptor[]): PortalObservation => ({ kind: "questions", questions: list });

type SetupOpts = { settings?: Partial<Settings>; withoutPortal?: boolean };

function setup(opts: SetupOpts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-portal-pipeline-"));
  tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  saveProfile(paths, PROFILE);
  addResume(paths, "General", "cv.pdf", new Uint8Array([37, 80, 68, 70]));
  const db = openDb(":memory:");
  const repo = new JobRepo(db);
  const tasks = new PortalTaskRepo(db);
  const ai = new FakeAi();
  const sender = new FakeSender();
  const settings: Settings = { ...DEFAULT_SETTINGS, practiceMode: false, portalApplyMode: "assisted", ...opts.settings };
  const clock = { now: new Date() };
  const stateChanges: JobRow[] = [];
  const openPage = vi.fn<PipelineDeps["openPage"]>(async () => {
    throw new Error("no browser in these tests");
  });

  const deps: PipelineDeps = {
    repo,
    ai,
    sender,
    paths,
    getProfile: (): Profile => loadProfile(paths) ?? emptyProfile(),
    getSettings: () => settings,
    now: () => clock.now,
    openPage,
    vault: new Vault(paths),
    mail: { fetchSince: async () => [] },
    getSecrets: () => null,
    onStateChange: (job) => {
      stateChanges.push(job);
    },
    ...(opts.withoutPortal ? {} : { portalTasks: tasks }),
  };
  const decideDeps: PortalDecideDeps = { ...deps, tasks, memory: new PortalMemory(), startFormChannel: async () => undefined };

  let posts = 0;
  /** Pastes a new post (each one different, so the re-paste check never drops it) and runs the pipeline. */
  async function submit(triage: Partial<Triage> = {}, sourceUrl: string | null = NAUKRI_URL): Promise<JobRow> {
    posts += 1;
    ai.triageResult = triageFor(triage);
    const text = `${ai.triageResult.postText} (post ${posts})`;
    const job = repo.insertJob({ sourceKind: "text", sourceText: text, sourceUrl });
    return processJob(job.id, { kind: "text", text, url: sourceUrl }, deps);
  }

  /** What GET /api/portal/next does: hands the next task out. */
  function handOut(): PortalTaskRow {
    const leased = tasks.nextOpen(clock.now, 0);
    if (leased === null) throw new Error("no task to hand out");
    const { leaseId: _lease, ...task } = leased;
    return task;
  }

  /** What POST /api/portal/report does with the decision: moves the task on, or closes it. */
  async function report(taskId: number, observation: PortalObservation): Promise<PortalAction> {
    const current = tasks.get(taskId);
    if (current === null) throw new Error("task vanished");
    const action = await decidePortalAction(current, observation, decideDeps);
    if (action.type === "stop" || action.type === "done") {
      tasks.close(taskId, action.type === "done" ? "done" : "failed", clock.now);
    } else {
      const step = stepAfter(action);
      if (step !== null) tasks.record(taskId, step, clock.now);
    }
    return action;
  }

  const job = (id: number): JobRow => {
    const row = repo.get(id);
    if (row === null) throw new Error("job vanished");
    return row;
  };
  const portalApps = (jobId: number): ApplicationRow[] => repo.applicationsFor(jobId).filter((a) => a.channel === "portal");
  const openTasks = (jobId: number): PortalTaskRow[] => tasks.forJob(jobId).filter((t) => t.status === "open");
  const payload = (row: ApplicationRow | undefined): Record<string, unknown> =>
    JSON.parse(row?.payloadJson ?? "{}") as Record<string, unknown>;

  /** Runs an auto task up to a submit that the page never confirms: the job ends `portal: unconfirmed_submit`. */
  async function unconfirmedJob(): Promise<JobRow> {
    settings.portalApplyMode = "auto";
    const queued = await submit();
    const task = handOut();
    expect(await report(task.id, APPLY)).toEqual({ type: "click_apply" });
    await report(task.id, questions(KNOWN_QUESTIONS));
    expect(await report(task.id, questions(KNOWN_QUESTIONS))).toEqual({ type: "submit" });
    await report(task.id, { kind: "unknown" });
    expect(job(queued.id)).toMatchObject({ state: "failed", reason: "portal: unconfirmed_submit" });
    return job(queued.id);
  }

  return {
    db,
    repo,
    tasks,
    ai,
    sender,
    settings,
    clock,
    deps,
    decideDeps,
    paths,
    openPage,
    stateChanges,
    submit,
    handOut,
    report,
    job,
    portalApps,
    openTasks,
    payload,
    unconfirmedJob,
  };
}

describe("which jobs get a portal task", () => {
  test("a job whose source URL is on Naukri gets one task and waits as ready / portal_queued", async () => {
    const t = setup();
    const job = await t.submit();

    expect(job).toMatchObject({ state: "ready", reason: PORTAL_QUEUED });
    expect(PORTAL_QUEUED).toBe("portal_queued");
    const tasks = t.tasks.forJob(job.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ url: NAUKRI_URL, mode: "assisted", status: "open", step: "start" });
    expect(portalMemoOf(job)).toEqual({ state: "ready", reason: "portal_queued", url: NAUKRI_URL });
    expect(t.stateChanges.at(-1)).toMatchObject({ id: job.id, state: "ready" });
    // The job page link is a Naukri page: the career-form browser never opens it.
    expect(t.openPage).not.toHaveBeenCalled();
  });

  test("a Naukri apply link in the post gets the task too, and the form channel never opens it", async () => {
    const t = setup();
    const job = await t.submit({ applyUrls: [NAUKRI_URL] }, null);

    expect(job).toMatchObject({ state: "ready", reason: "portal_queued" });
    expect(t.tasks.forJob(job.id).map((task) => task.url)).toEqual([NAUKRI_URL]);
    expect(t.openPage).not.toHaveBeenCalled();
    expect(channelMemosOf(job).form).toBeUndefined();
  });

  test("portalUrlOf takes the source URL first, then the first allowlisted apply link", () => {
    const other = "https://www.naukri.com/job-listings-other-2";
    expect(portalUrlOf({ sourceUrl: NAUKRI_URL }, triageFor({ applyUrls: [other] }))).toBe(NAUKRI_URL);
    expect(portalUrlOf({ sourceUrl: COMPANY_URL }, triageFor({ applyUrls: [COMPANY_URL, other] }))).toBe(other);
    expect(portalUrlOf({ sourceUrl: null }, triageFor({ applyUrls: [COMPANY_URL] }))).toBeNull();
  });

  test.each([
    ["plain http", "http://www.naukri.com/job-listings-1"],
    ["the apex domain", "https://naukri.com/job-listings-1"],
    ["a look-alike host", "https://www.naukri.com.evil.io/job-listings-1"],
    ["LinkedIn", "https://www.linkedin.com/jobs/view/1"],
  ])("a link that is not on the allowlist (%s) gets no task", async (_name, url) => {
    const t = setup();
    const job = await t.submit({ applyUrls: [url] }, url);
    expect(t.tasks.forJob(job.id)).toEqual([]);
    expect(portalMemoOf(job)).toBeNull();
  });

  test("an email post on Naukri sends the email and queues the portal task as well", async () => {
    const t = setup();
    const job = await t.submit({ contactEmails: ["hr@acme.com"], postText: "Acme is hiring. Mail hr@acme.com." });

    expect(t.sender.sent).toHaveLength(1);
    expect(job).toMatchObject({ state: "ready", reason: "portal_queued" });
    expect(channelMemosOf(job).email).toEqual({ state: "sent", reason: null });
    expect(t.tasks.forJob(job.id)).toHaveLength(1);
  });

  test("a company link next to the Naukri page goes to the form channel; only the company link is opened", async () => {
    const t = setup();
    const job = await t.submit({ applyUrls: [NAUKRI_URL, COMPANY_URL] }, null);

    expect(t.openPage).toHaveBeenCalledTimes(1);
    expect(channelMemosOf(job).form).toEqual({ state: "failed", reason: "browser_unavailable" });
    expect(t.tasks.forJob(job.id)).toHaveLength(1);
    // The more pressing state wins; the portal task still runs.
    expect(job).toMatchObject({ state: "failed", reason: "form: browser_unavailable; portal: portal_queued" });
  });

  test("without the portal task queue (Phase 3 wiring) the Naukri link goes to the form channel as before", async () => {
    const t = setup({ withoutPortal: true });
    const job = await t.submit({ applyUrls: [NAUKRI_URL] }, null);

    expect(t.openPage).toHaveBeenCalledTimes(1);
    expect(job).toMatchObject({ state: "failed", reason: "form: browser_unavailable" });
    expect(portalMemoOf(job)).toBeNull();
  });

  test("with portal apply off nothing is queued and the Phase 3 behaviour stays", async () => {
    const t = setup({ settings: { portalApplyMode: "off" } });
    const job = await t.submit({ applyUrls: [NAUKRI_URL] }, null);

    expect(t.tasks.forJob(job.id)).toEqual([]);
    expect(t.openPage).toHaveBeenCalledTimes(1);
    expect(portalMemoOf(job)).toBeNull();
  });

  test("practice mode queues a practice task; auto mode an auto task", async () => {
    const practice = setup({ settings: { practiceMode: true, portalApplyMode: "auto" } });
    const a = await practice.submit();
    expect(practice.tasks.forJob(a.id)[0]?.mode).toBe("practice");
    expect(a).toMatchObject({ state: "ready", reason: "portal_queued" });

    const auto = setup({ settings: { portalApplyMode: "auto" } });
    const b = await auto.submit();
    expect(auto.tasks.forJob(b.id)[0]?.mode).toBe("auto");
  });

  test("the role was already applied to through the portal by another job: no task", async () => {
    const t = setup();
    const first = await t.submit();
    t.repo.recordApplication({
      jobId: first.id,
      channel: "portal",
      target: NAUKRI_URL,
      status: "failed",
      payloadJson: JSON.stringify({ outcome: "unconfirmed" }),
      error: "unconfirmed_submit",
    });

    const second = await t.submit();
    expect(t.tasks.forJob(second.id)).toEqual([]);
    expect(second).toMatchObject({ state: "dropped" });
    expect(second.reason).toContain("portal: duplicate");
  });

  test("the daily portal cap is reached: no task, the job waits for the sweep, which queues it the next time", async () => {
    const t = setup({ settings: { dailyCaps: { ...DEFAULT_SETTINGS.dailyCaps, portal: 1 } } });
    const other = await t.submit({ company: "Globex" });
    t.repo.recordApplication({ jobId: other.id, channel: "portal", target: NAUKRI_URL, status: "sent", payloadJson: "{}", error: null });

    const job = await t.submit();
    expect(job).toMatchObject({ state: "ready", reason: "daily_cap" });
    expect(t.tasks.forJob(job.id)).toEqual([]);

    t.settings.dailyCaps = { ...t.settings.dailyCaps, portal: 5 };
    await runDailySweep(t.deps);
    expect(t.job(job.id)).toMatchObject({ state: "ready", reason: "portal_queued" });
    expect(t.tasks.forJob(job.id)).toHaveLength(1);
  });

  test("a job whose fact-check rounds are used up gets no task", async () => {
    const t = setup();
    t.ai.triageResult = triageFor();
    const inserted = t.repo.insertJob({ sourceKind: "text", sourceText: "post A", sourceUrl: NAUKRI_URL });
    t.repo.update(inserted.id, { factCheckRounds: 3 });
    const job = await processJob(inserted.id, { kind: "text", text: "post A", url: NAUKRI_URL }, t.deps);
    expect(job).toMatchObject({ state: "failed", reason: "portal: fact_check_unresolved" });
    expect(t.tasks.forJob(job.id)).toEqual([]);
  });
});

describe("task outcomes update the job next to the other channels", () => {
  test("sent on the portal: the job is sent and keeps the email channel's memo", async () => {
    const t = setup({ settings: { portalApplyMode: "auto" } });
    const job = await t.submit({ contactEmails: ["hr@acme.com"], postText: "Acme is hiring. Mail hr@acme.com." });
    const task = t.handOut();

    expect(await t.report(task.id, CONFIRMATION)).toEqual({ type: "done" });
    const after = t.job(job.id);
    expect(after).toMatchObject({ state: "sent", reason: null });
    expect(channelMemosOf(after).email).toEqual({ state: "sent", reason: null });
    expect(portalMemoOf(after)).toEqual({ state: "sent", reason: null, url: NAUKRI_URL });
    expect(t.stateChanges.at(-1)).toMatchObject({ id: job.id, state: "sent" });
  });

  test("an email waiting on the daily cap is still swept after the portal sent", async () => {
    const t = setup({ settings: { dailyCaps: { ...DEFAULT_SETTINGS.dailyCaps, email: 0 } } });
    const job = await t.submit({ contactEmails: ["hr@acme.com"], postText: "Acme is hiring. Mail hr@acme.com." });
    expect(channelMemosOf(job).email).toEqual({ state: "ready", reason: "daily_cap" });
    expect(job).toMatchObject({ state: "ready", reason: "daily_cap" });

    await t.report(t.handOut().id, CONFIRMATION);
    expect(t.job(job.id)).toMatchObject({ state: "ready", reason: "daily_cap" });

    t.settings.dailyCaps = { ...t.settings.dailyCaps, email: 5 };
    await runDailySweep(t.deps);
    expect(t.sender.sent).toHaveLength(1);
    expect(t.job(job.id)).toMatchObject({ state: "sent" });
    // The portal is not run again: its task finished.
    expect(t.tasks.forJob(job.id)).toHaveLength(1);
  });

  test("an email question stays open when the portal finishes, and answering it does not queue the portal again", async () => {
    const t = setup();
    t.ai.draft = { ...t.ai.draft, unknownQuestion: "How many years of React?" };
    const job = await t.submit({ contactEmails: ["hr@acme.com"], postText: "Acme is hiring. Mail hr@acme.com." });
    expect(job).toMatchObject({ state: "needs_input", pendingQuestion: "How many years of React?" });

    await t.report(t.handOut().id, CONFIRMATION);
    const after = t.job(job.id);
    expect(after).toMatchObject({ state: "needs_input", pendingQuestion: "How many years of React?" });
    expect(portalMemoOf(after)?.state).toBe("sent");

    t.ai.draft = { ...t.ai.draft, unknownQuestion: null };
    const answered = await answerQuestion(job.id, "4 years", t.deps);
    expect(answered).toMatchObject({ state: "sent" });
    expect(t.sender.sent).toHaveLength(1);
    expect(t.tasks.forJob(job.id)).toHaveLength(1);
  });

  test("a question from the portal resumes the portal: the answer is saved and a new task is queued", async () => {
    const t = setup();
    const job = await t.submit({ contactEmails: ["hr@acme.com"], postText: "Acme is hiring. Mail hr@acme.com." });
    const first = t.handOut();
    expect(await t.report(first.id, questions([q("q3", "Current CTC")]))).toEqual({ type: "stop", reason: "needs_input" });
    const asking = t.job(job.id);
    expect(asking).toMatchObject({ state: "needs_input", pendingQuestion: "Current CTC" });
    expect(JSON.parse(asking.pendingData ?? "{}")).toMatchObject({ kind: "question", channel: "portal" });
    const writesBefore = t.ai.writeCalls;

    const answered = await answerQuestion(job.id, "12 LPA", t.deps);
    expect(answered).toMatchObject({ state: "ready", reason: "portal_queued", pendingQuestion: null });
    expect(loadProfile(t.paths)?.answers["current ctc"]).toBe("12 LPA");
    // Only the portal ran again: the email that was sent is not written or sent twice.
    expect(t.ai.writeCalls).toBe(writesBefore);
    expect(t.sender.sent).toHaveLength(1);
    expect(t.openTasks(job.id)).toHaveLength(1);
    expect(t.openTasks(job.id)[0]?.id).not.toBe(first.id);
  });

  test("a portal fact check is confirmed with yes and the portal is queued again", async () => {
    const t = setup();
    t.ai.formAnswers = (fields) => ({
      answers: fields.map((f) => ({ id: f.id, value: "I have 9 years of Rust", source: "generated" as const })),
    });
    const job = await t.submit();
    await t.report(t.handOut().id, questions([q("q4", "Why should we hire you?")]));
    const asking = t.job(job.id);
    expect(asking.state).toBe("needs_input");
    expect(pendingKindOf(asking)).toBe("fact_check");
    expect(asking.pendingQuestion).toContain(FACT_CHECK_QUESTION_PREFIX);

    const answered = await answerQuestion(job.id, "yes", t.deps);
    expect(answered).toMatchObject({ state: "ready", reason: "portal_queued" });
    expect(t.openTasks(job.id)).toHaveLength(1);
  });

  test("a portal question never replaces an open email question; after the email answer the portal asks again", async () => {
    const t = setup();
    t.ai.draft = { ...t.ai.draft, unknownQuestion: "How many years of React?" };
    const job = await t.submit({ contactEmails: ["hr@acme.com"], postText: "Acme is hiring. Mail hr@acme.com." });
    const first = t.handOut();
    expect(await t.report(first.id, questions([q("q3", "Current CTC")]))).toEqual({
      type: "stop",
      reason: "portal_waiting_for_other_question",
    });

    const waiting = t.job(job.id);
    expect(waiting).toMatchObject({ state: "needs_input", pendingQuestion: "How many years of React?" });
    expect(JSON.parse(waiting.pendingData ?? "{}")).toMatchObject({ channel: "email" });
    expect(channelMemosOf(waiting).email).toMatchObject({ state: "needs_input" });
    expect(portalMemoOf(waiting)).toEqual({
      state: "needs_input",
      reason: "portal_waiting_for_other_question",
      url: NAUKRI_URL,
    });
    expect(t.openTasks(job.id)).toEqual([]);

    // The Telegram/web answer goes to the email question, and the portal question is not stored.
    t.ai.draft = { ...t.ai.draft, unknownQuestion: null };
    const answered = await answerQuestion(job.id, "4 years", t.deps, { expectedQuestion: "How many years of React?" });
    expect(t.sender.sent).toHaveLength(1);
    expect(loadProfile(t.paths)?.answers["current ctc"]).toBeUndefined();
    expect(Object.values(loadProfile(t.paths)?.answers ?? {})).toContain("4 years");
    expect(answered).toMatchObject({ state: "ready", reason: "portal_queued", pendingQuestion: null });
    // A new portal task was queued; it asks again when the question is still needed.
    expect(t.openTasks(job.id)).toHaveLength(1);
    expect(t.openTasks(job.id)[0]?.id).not.toBe(first.id);
    const second = t.handOut();
    expect(await t.report(second.id, questions([q("q3", "Current CTC")]))).toEqual({ type: "stop", reason: "needs_input" });
    expect(t.job(job.id)).toMatchObject({ state: "needs_input", pendingQuestion: "Current CTC" });
    expect(JSON.parse(t.job(job.id).pendingData ?? "{}")).toMatchObject({ channel: "portal" });
  });

  test("a portal fact check waits behind an open email question and uses no fact-check round", async () => {
    const t = setup();
    t.ai.draft = { ...t.ai.draft, unknownQuestion: "How many years of React?" };
    t.ai.formAnswers = (fields) => ({
      answers: fields.map((f) => ({ id: f.id, value: "I have 9 years of Rust", source: "generated" as const })),
    });
    const job = await t.submit({ contactEmails: ["hr@acme.com"], postText: "Acme is hiring. Mail hr@acme.com." });
    const before = t.job(job.id).factCheckRounds;

    const action = await t.report(t.handOut().id, questions([q("q4", "Why should we hire you?")]));
    expect(action).toEqual({ type: "stop", reason: "portal_waiting_for_other_question" });
    const after = t.job(job.id);
    expect(after).toMatchObject({ state: "needs_input", pendingQuestion: "How many years of React?", factCheckRounds: before });
    expect(pendingKindOf(after)).toBeNull();
  });

  test("answering an email question while the portal task is still queued keeps that one task", async () => {
    const t = setup();
    t.ai.draft = { ...t.ai.draft, unknownQuestion: "How many years of React?" };
    const job = await t.submit({ contactEmails: ["hr@acme.com"], postText: "Acme is hiring. Mail hr@acme.com." });
    t.ai.draft = { ...t.ai.draft, unknownQuestion: null };

    const answered = await answerQuestion(job.id, "4 years", t.deps);
    expect(answered).toMatchObject({ state: "ready", reason: "portal_queued" });
    expect(t.tasks.forJob(job.id)).toHaveLength(1);
  });

  test("switching portal apply off later keeps the job's portal result and queues nothing new", async () => {
    const t = setup();
    t.ai.draft = { ...t.ai.draft, unknownQuestion: "How many years of React?" };
    const job = await t.submit({ contactEmails: ["hr@acme.com"], postText: "Acme is hiring. Mail hr@acme.com." });
    t.ai.draft = { ...t.ai.draft, unknownQuestion: null };
    t.settings.portalApplyMode = "off";

    const answered = await answerQuestion(job.id, "4 years", t.deps);
    expect(t.sender.sent).toHaveLength(1);
    expect(answered).toMatchObject({ state: "ready", reason: "portal_queued" });
    expect(portalMemoOf(answered)).toEqual({ state: "ready", reason: "portal_queued", url: NAUKRI_URL });
    expect(t.tasks.forJob(job.id)).toHaveLength(1);
  });

  test("the company-site hand-off records the portal as handed over, so the job takes the form's result", async () => {
    const t = setup();
    const job = await t.submit();
    const task = t.handOut();
    const { startFormChannel: _real, ...handOffDeps } = t.decideDeps;
    const finished = new Promise<JobRow>((resolve) => {
      handOffDeps.onStateChange = (row) => {
        if (t.openPage.mock.calls.length > 0) resolve(row);
      };
    });

    const action = await decidePortalAction(task, { kind: "apply_button", button: "company_site", companyUrl: COMPANY_URL }, handOffDeps);
    expect(action).toEqual({ type: "done" });
    const after = await finished;
    expect(after).toMatchObject({ state: "failed", reason: "form: browser_unavailable" });
    expect(portalMemoOf(after)).toEqual({ state: "skipped", reason: "company_site", url: NAUKRI_URL });
    // The portal is not queued again by the form run.
    expect(t.tasks.forJob(job.id)).toHaveLength(1);
  });
});

describe("retry rules mirror the form channel", () => {
  test("an unconfirmed portal submit is never re-run by Retry, only by Retry portal once", async () => {
    const t = setup();
    const job = await t.unconfirmedJob();
    const apps = t.repo.applicationsFor(job.id);

    expect(retryKind(job, false, apps)).toBeNull();
    await expect(retryJob(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
    expect(canRetryFormOnce(job, apps, false)).toBe(false);
    expect(canRetryPortalOnce(job, apps, false)).toBe(true);
    expect(canRetryPortalOnce(job, apps, true)).toBe(false);
    expect(canMarkDone(job, apps)).toBe(true);
    expect(t.openTasks(job.id)).toEqual([]);
  });

  test("Retry portal once queues one new task that may apply, and only once", async () => {
    const t = setup();
    const job = await t.unconfirmedJob();

    const retried = await retryPortalOnce(job.id, t.deps);
    expect(retried).toMatchObject({ state: "ready", reason: "portal_queued" });
    const [task] = t.openTasks(job.id);
    expect(task).toBeDefined();
    // The unconfirmed row stays in the history, marked as taken over by this retry.
    expect(t.payload(t.portalApps(job.id)[0])).toMatchObject({ outcome: "unconfirmed", retryTaskId: task?.id });

    // The new task gets past dedup: the user said the first one did not go through.
    t.clock.now = new Date(t.clock.now.getTime() + 1000);
    expect(await t.report(t.handOut().id, APPLY)).toEqual({ type: "click_apply" });

    const apps = t.repo.applicationsFor(job.id);
    expect(canRetryPortalOnce(t.job(job.id), apps, false)).toBe(false);
    await expect(retryPortalOnce(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
  });

  test("Retry portal once refuses in practice mode and when portal apply is off", async () => {
    const t = setup();
    const job = await t.unconfirmedJob();
    t.settings.practiceMode = true;
    await expect(retryPortalOnce(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
    t.settings.practiceMode = false;
    t.settings.portalApplyMode = "off";
    await expect(retryPortalOnce(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
    expect(t.openTasks(job.id)).toEqual([]);
  });

  test("Retry portal once is not offered for a job without an unconfirmed portal submit", async () => {
    const t = setup();
    const job = await t.submit();
    expect(canRetryPortalOnce(job, t.repo.applicationsFor(job.id), false)).toBe(false);
    await expect(retryPortalOnce(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
  });

  test("Retry portal once is refused when another job has applied to the role since", async () => {
    const t = setup();
    const job = await t.unconfirmedJob();
    const other = t.repo.insertJob({ sourceKind: "text", sourceText: "other", sourceUrl: null });
    t.repo.update(other.id, { dedupKey: job.dedupKey });
    t.repo.recordApplication({ jobId: other.id, channel: "portal", target: NAUKRI_URL, status: "sent", payloadJson: "{}", error: null });

    const after = await retryPortalOnce(job.id, t.deps);
    expect(t.openTasks(job.id)).toEqual([]);
    expect(after.state).not.toBe("ready");
    expect(t.payload(t.portalApps(job.id)[0])).not.toHaveProperty("retryTaskId");
  });

  test("the general Retry re-runs a failed email but leaves the unconfirmed portal alone", async () => {
    const t = setup();
    const job = await t.unconfirmedJob();
    // Make the email channel a failed one the Retry button may re-run.
    const data = JSON.parse(job.pendingData ?? "{}") as { channels: Record<string, unknown> };
    data.channels["email"] = { state: "failed", reason: "smtp down" };
    t.repo.update(job.id, { pendingData: JSON.stringify(data) });

    expect(retryKind(t.job(job.id), false, t.repo.applicationsFor(job.id))).toBe("retry");
    const after = await retryJob(job.id, t.deps);
    expect(t.openTasks(job.id)).toEqual([]);
    expect(portalMemoOf(after)).toMatchObject({ state: "failed", reason: "unconfirmed_submit" });
    expect(after).toMatchObject({ state: "failed" });
    expect(after.reason).toContain("portal: unconfirmed_submit");
  });

  test("a portal that timed out may be queued again by the general Retry", async () => {
    const t = setup();
    const job = await t.submit();
    const [task] = t.tasks.forJob(job.id);
    t.clock.now = new Date(t.clock.now.getTime() + QUEUE_TTL_MS + 1);
    expect(await sweepPortalTasks(t.deps)).toBe(1);
    const failed = t.job(job.id);
    expect(failed).toMatchObject({ state: "failed", reason: "portal: portal_timeout" });
    expect(t.tasks.get(task?.id ?? 0)?.status).toBe("timeout");

    expect(retryKind(failed, false, t.repo.applicationsFor(job.id))).toBe("retry");
    expect(await retryJob(job.id, t.deps)).toMatchObject({ state: "ready", reason: "portal_queued" });
    expect(t.openTasks(job.id)).toHaveLength(1);
  });

  test("a Naukri login wall can be retried once the user has logged in", async () => {
    const t = setup();
    const job = await t.submit();
    await t.report(t.handOut().id, { kind: "login" });
    const waiting = t.job(job.id);
    expect(waiting).toMatchObject({ state: "needs_user", reason: "portal: portal_login_required" });

    expect(retryKind(waiting, false, t.repo.applicationsFor(job.id))).toBe("retry");
    expect(await retryJob(job.id, t.deps)).toMatchObject({ state: "ready", reason: "portal_queued" });
  });

  test("a hand-off that needs a person (unknown page) is not offered for Retry", async () => {
    const t = setup();
    const job = await t.submit();
    await t.report(t.handOut().id, { kind: "unknown" });
    expect(retryKind(t.job(job.id), false, t.repo.applicationsFor(job.id))).toBeNull();
  });

  test("a practised portal job is sent for real once practice mode is off", async () => {
    const t = setup({ settings: { practiceMode: true } });
    const job = await t.submit();
    await t.report(t.handOut().id, APPLY);
    expect(t.job(job.id)).toMatchObject({ state: "practiced" });

    t.settings.practiceMode = false;
    expect(retryKind(t.job(job.id), false)).toBe("send_for_real");
    expect(await retryJob(job.id, t.deps)).toMatchObject({ state: "ready", reason: "portal_queued" });
    expect(t.openTasks(job.id)[0]?.mode).toBe("assisted");
  });
});

describe("Mark as done for the portal", () => {
  test("a portal hand-off marked done records a portal application, not a form one", async () => {
    const t = setup();
    const job = await t.submit();
    await t.report(t.handOut().id, { kind: "login" });

    const done = await markFormDone(job.id, t.deps);
    expect(done).toMatchObject({ state: "sent" });
    expect(portalMemoOf(done)).toMatchObject({ state: "sent", reason: "done_by_user" });
    const rows = t.repo.applicationsFor(job.id);
    expect(rows.map((r) => [r.channel, r.status])).toEqual([["portal", "sent"]]);
    expect(t.payload(rows[0])).toEqual({ markedByUser: true });
    expect(t.repo.countSentToday("portal", new Date())).toBe(0);
    expect(t.repo.hasPortalApplication(done.dedupKey ?? "", false)).toBe(true);
  });

  test("an unconfirmed portal submit the user checked can be marked done", async () => {
    const t = setup();
    const job = await t.unconfirmedJob();
    const done = await markFormDone(job.id, t.deps);
    expect(done).toMatchObject({ state: "sent" });
    expect(t.repo.applicationsFor(job.id).every((r) => r.channel === "portal")).toBe(true);
  });
});

describe("after a restart and on timeouts", () => {
  test("a portal row left submitting is recovered as an unconfirmed portal submit", async () => {
    const t = setup({ settings: { portalApplyMode: "auto" } });
    const job = await t.submit({ contactEmails: ["hr@acme.com"], postText: "Acme is hiring. Mail hr@acme.com." });
    const task = t.handOut();
    expect(await t.report(task.id, APPLY)).toEqual({ type: "click_apply" });

    expect(recoverInterruptedSubmits(t.repo)).toBe(1);
    const after = t.job(job.id);
    expect(after).toMatchObject({ state: "failed", reason: "portal: unconfirmed_submit" });
    expect(channelMemosOf(after).email).toEqual({ state: "sent", reason: null });
    expect(portalMemoOf(after)).toEqual({ state: "failed", reason: "unconfirmed_submit", url: NAUKRI_URL });
    expect(channelMemosOf(after).form).toBeUndefined();
    const [row] = t.portalApps(job.id);
    expect(row).toMatchObject({ status: "failed", error: "unconfirmed_submit" });
    expect(t.payload(row)).toMatchObject({ outcome: "unconfirmed" });

    // The task it belonged to is failed and the job keeps the unconfirmed reason.
    expect(recoverInterruptedPortalTasks(t.deps)).toBe(1);
    expect(t.tasks.get(task.id)?.status).toBe("failed");
    expect(t.job(job.id)).toMatchObject({ state: "failed", reason: "portal: unconfirmed_submit" });
    expect(canRetryPortalOnce(t.job(job.id), t.repo.applicationsFor(job.id), false)).toBe(true);
  });

  test("handed-out tasks are failed portal_interrupted and never handed out again; queued ones stay", async () => {
    const t = setup();
    const running = await t.submit({ company: "Acme" });
    const queued = await t.submit({ company: "Initech" });
    const task = t.handOut();
    expect(task.jobId).toBe(running.id);
    t.tasks.record(task.id, "waiting_for_user", t.clock.now);

    // A restart: a new task repo holds no leases.
    const restarted = new PortalTaskRepo(t.db);
    expect(recoverInterruptedPortalTasks({ ...t.deps, portalTasks: restarted })).toBe(1);
    // Assisted and waiting for the user: the user may have finished in the tab, so it is theirs to check.
    expect(t.job(running.id)).toMatchObject({ state: "needs_user", reason: "portal: portal_interrupted" });
    expect(restarted.get(task.id)?.status).toBe("failed");
    expect(t.job(queued.id)).toMatchObject({ state: "ready", reason: "portal_queued" });
    expect(restarted.nextOpen(t.clock.now, 0)?.jobId).toBe(queued.id);
  });

  test("a task interrupted before the user's step fails the job", async () => {
    const t = setup();
    const job = await t.submit();
    t.handOut();
    expect(recoverInterruptedPortalTasks(t.deps)).toBe(1);
    expect(t.job(job.id)).toMatchObject({ state: "failed", reason: "portal: portal_interrupted" });
    expect(retryKind(t.job(job.id), false, t.repo.applicationsFor(job.id))).toBe("retry");
  });

  test("an interrupted task whose job already has an outcome leaves the job alone", async () => {
    const t = setup();
    const job = await t.submit();
    const task = t.handOut();
    // decide recorded sent, then the app stopped before the task was closed.
    await decidePortalAction(task, CONFIRMATION, t.decideDeps);
    expect(t.job(job.id).state).toBe("sent");
    expect(recoverInterruptedPortalTasks(t.deps)).toBe(1);
    expect(t.job(job.id)).toMatchObject({ state: "sent" });
  });

  test("the sweep times out stale tasks: queued → failed, waiting for the user → needs_user, open submit → unconfirmed", async () => {
    const t = setup({ settings: { portalApplyMode: "auto" } });
    const clickedJob = await t.submit({ company: "Initech" });
    const waitingJob = await t.submit({ company: "Globex" });
    const queuedJob = await t.submit({ company: "Acme" });
    const clicked = t.handOut();
    expect(clicked.jobId).toBe(clickedJob.id);
    expect(await t.report(clicked.id, APPLY)).toEqual({ type: "click_apply" });
    // Only one task runs at a time, so the second one is put in its step directly.
    const waiting = t.tasks.forJob(waitingJob.id)[0] as PortalTaskRow;
    t.db
      .prepare("UPDATE portal_tasks SET step = 'waiting_for_user', last_action_at = ?, deadline_at = ? WHERE id = ?")
      .run(t.clock.now.toISOString(), new Date(t.clock.now.getTime() + ASSISTED_WAIT_MS).toISOString(), waiting.id);

    t.clock.now = new Date(t.clock.now.getTime() + QUEUE_TTL_MS + STEP_DEADLINE_MS);
    expect(await sweepPortalTasks(t.deps)).toBe(3);
    expect(t.job(queuedJob.id)).toMatchObject({ state: "failed", reason: "portal: portal_timeout" });
    expect(t.job(waitingJob.id)).toMatchObject({ state: "needs_user", reason: "portal: portal_timeout" });
    expect(t.job(clickedJob.id)).toMatchObject({ state: "failed", reason: "portal: unconfirmed_submit" });
    expect(t.portalApps(clickedJob.id)[0]).toMatchObject({ status: "failed", error: "unconfirmed_submit" });
    // Nobody is re-run: nothing is open any more.
    for (const id of [queuedJob.id, waitingJob.id, clickedJob.id]) expect(t.openTasks(id)).toEqual([]);
    expect(t.stateChanges.filter((j) => j.reason === "portal: portal_timeout")).toHaveLength(2);
  });

  test("an expired task of a job that has moved on (a newer task is open) changes nothing", async () => {
    const t = setup();
    const job = await t.submit();
    const [old] = t.tasks.forJob(job.id);
    t.tasks.close(old?.id ?? 0, "timeout", t.clock.now);
    t.tasks.create({ jobId: job.id, url: NAUKRI_URL, mode: "assisted" }, t.clock.now);

    await onPortalTasksExpired([old as PortalTaskRow], t.deps);
    expect(t.job(job.id)).toMatchObject({ state: "ready", reason: "portal_queued" });
  });

  test("a task the app refused to hand out fails its job", async () => {
    const t = setup();
    const job = await t.submit();
    const [task] = t.tasks.forJob(job.id);
    t.tasks.close(task?.id ?? 0, "failed", t.clock.now);
    await failPortalTask(task as PortalTaskRow, "portal_url_rejected", t.deps);
    expect(t.job(job.id)).toMatchObject({ state: "failed", reason: "portal: portal_url_rejected" });
  });
});

describe("jobs whose portal task was closed without a decision", () => {
  // These are the closes the portal API makes without asking `decide`: no job write happens there.
  const CLOSED_WITHOUT_DECISION: [string, (t: ReturnType<typeof setup>, task: PortalTaskRow) => Promise<void>][] = [
    [
      "portal apply switched off while the task was handed out",
      async (t, task) => {
        t.settings.portalApplyMode = "off";
        expect(await t.report(task.id, APPLY)).toEqual({ type: "stop", reason: "portal_off" });
      },
    ],
    [
      "decide threw (decision_error)",
      async (t, task) => {
        expect(t.tasks.close(task.id, "failed", t.clock.now)).toBe(true);
      },
    ],
    [
      "decide returned an action that breaks the schema (invalid_action)",
      async (t, task) => {
        expect(t.tasks.close(task.id, "failed", t.clock.now)).toBe(true);
      },
    ],
  ];

  test.each(CLOSED_WITHOUT_DECISION)("%s: the sweep fails the job and the general Retry queues a new task", async (_cause, close) => {
    const t = setup();
    const job = await t.submit({ contactEmails: ["hr@acme.com"], postText: "Acme is hiring. Mail hr@acme.com." });
    const task = t.handOut();
    await close(t, task);
    // Before the fix this is where the job stayed for good: no open task, nothing in the UI.
    expect(t.job(job.id)).toMatchObject({ state: "ready", reason: "portal_queued" });
    expect(t.openTasks(job.id)).toEqual([]);

    t.stateChanges.length = 0;
    await sweepPortalTasks(t.deps);
    const failed = t.job(job.id);
    expect(failed).toMatchObject({ state: "failed", reason: "portal: portal_task_closed" });
    expect(portalMemoOf(failed)).toEqual({ state: "failed", reason: "portal_task_closed", url: NAUKRI_URL });
    expect(channelMemosOf(failed).email).toEqual({ state: "sent", reason: null });
    expect(t.stateChanges.map((j) => j.id)).toEqual([job.id]);
    expect(t.stateChanges[0]).toMatchObject({ state: "failed", reason: "portal: portal_task_closed" });

    // Nothing more happens by itself, and a second sweep changes nothing.
    t.stateChanges.length = 0;
    await sweepPortalTasks(t.deps);
    expect(t.stateChanges).toEqual([]);
    expect(t.openTasks(job.id)).toEqual([]);

    // Nothing was clicked, so the general Retry may run the portal again.
    t.settings.portalApplyMode = "assisted";
    expect(retryKind(failed, false, t.repo.applicationsFor(job.id))).toBe("retry");
    expect(await retryJob(job.id, t.deps)).toMatchObject({ state: "ready", reason: "portal_queued" });
    expect(t.openTasks(job.id)).toHaveLength(1);
    expect(t.sender.sent).toHaveLength(1);
  });

  test("a job with an open task is left alone, queued or handed out", async () => {
    const t = setup();
    const queued = await t.submit({ company: "Acme" });
    const running = await t.submit({ company: "Initech" });
    t.handOut();
    await sweepPortalTasks(t.deps);
    for (const id of [queued.id, running.id]) {
      expect(t.job(id)).toMatchObject({ state: "ready", reason: "portal_queued" });
      expect(t.openTasks(id)).toHaveLength(1);
    }
  });

  test("a job with an open submit row is left alone: that is an unconfirmed submit, settled on its own", async () => {
    const t = setup({ settings: { portalApplyMode: "auto" } });
    const job = await t.submit();
    const task = t.handOut();
    expect(await t.report(task.id, APPLY)).toEqual({ type: "click_apply" });
    t.tasks.close(task.id, "failed", t.clock.now);

    await sweepPortalTasks(t.deps);
    expect(t.job(job.id)).toMatchObject({ state: "ready", reason: "portal_queued" });
    expect(t.portalApps(job.id)[0]).toMatchObject({ status: "submitting" });
  });

  test("a job waiting on the daily cap keeps waiting for the sweep's retry", async () => {
    const t = setup();
    const job = await t.submit();
    const task = t.handOut();
    t.tasks.close(task.id, "failed", t.clock.now);
    t.repo.update(job.id, { reason: "daily_cap" });

    await sweepPortalTasks(t.deps);
    expect(t.job(job.id)).toMatchObject({ state: "ready", reason: "daily_cap" });
  });
});
