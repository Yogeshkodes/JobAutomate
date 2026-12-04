import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Vault } from "../../src/accounts/vault.js";
import type { MailSource } from "../../src/accounts/verification.js";
import type { Ai, EmailDraft, FormAnswers, Triage } from "../../src/ai/types.js";
import type { EmailSender, OutgoingEmail } from "../../src/apply/emailSender.js";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo, makeDedupKey, type ApplicationRow, type JobRow } from "../../src/db/jobs.js";
import type { FieldDescriptor } from "../../src/forms/fields.js";
import { FACT_CHECK_UNRESOLVED, pendingKindOf } from "../../src/pipeline/processJob.js";
import { PortalMemory, decidePortalAction, portalMemoOf, type PortalDecideDeps } from "../../src/portal/decide.js";
import type { PortalAction, PortalObservation, PortalTaskMode } from "../../src/portal/protocol.js";
import { PortalTaskRepo, stepAfter, type PortalTaskRow } from "../../src/portal/tasks.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { addResume, loadProfile, saveProfile } from "../../src/profile/store.js";

const JOB_URL = "https://www.naukri.com/job-listings-react-developer-acme-pune-1";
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
  /** What the model says for the fields it is asked about; "unknown" for all by default. */
  formAnswers: (fields: FieldDescriptor[]) => FormAnswers = (fields) => ({
    answers: fields.map((f) => ({ id: f.id, value: "", source: "unknown" as const })),
  });
  fieldCalls: FieldDescriptor[][] = [];

  async triage(): Promise<Triage> {
    throw new Error("triage is not used by portal decisions");
  }
  async writeEmail(): Promise<EmailDraft> {
    throw new Error("writeEmail is not used by portal decisions");
  }
  async answerFormFields(fields: FieldDescriptor[]): Promise<FormAnswers> {
    this.fieldCalls.push(fields);
    return this.formAnswers(fields);
  }
}

class FakeSender implements EmailSender {
  async send(_mail: OutgoingEmail): Promise<{ messageId: string }> {
    throw new Error("no email in portal decision tests");
  }
}

const noMail: MailSource = { fetchSince: async () => [] };

function triageFor(overrides: Partial<Triage> = {}): Triage {
  return {
    company: "Acme",
    role: "React Developer",
    location: "Pune",
    isRemote: false,
    contactEmails: [],
    applyUrls: [JOB_URL],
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

/** Questions the planner fills from the profile and saved answers alone (no AI call). */
const KNOWN_QUESTIONS: FieldDescriptor[] = [q("q1", "Full name"), q("q2", "Notice period")];
const KNOWN_FILLS = [
  { id: "q1", value: "Asha Rao" },
  { id: "q2", value: "30 days" },
];

const APPLY: PortalObservation = { kind: "apply_button", button: "apply" };
const questions = (list: FieldDescriptor[]): PortalObservation => ({ kind: "questions", questions: list });
const CONFIRMATION: PortalObservation = { kind: "confirmation" };

type SetupOpts = { settings?: Partial<Settings>; withoutHandOff?: boolean };

function setup(opts: SetupOpts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-decide-"));
  tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  saveProfile(paths, PROFILE);
  const db = openDb(":memory:");
  const repo = new JobRepo(db);
  const tasks = new PortalTaskRepo(db);
  const ai = new FakeAi();
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    practiceMode: false,
    portalApplyMode: "auto",
    ...opts.settings,
  };
  const stateChanges: JobRow[] = [];
  const handOffs: number[] = [];
  const pagesOpened = { count: 0 };

  const deps: PortalDecideDeps = {
    repo,
    ai,
    sender: new FakeSender(),
    paths,
    getProfile: (): Profile => loadProfile(paths) ?? emptyProfile(),
    getSettings: () => settings,
    now: () => new Date(),
    openPage: async () => {
      pagesOpened.count += 1;
      throw new Error("no browser in portal decision tests");
    },
    vault: new Vault(paths),
    mail: noMail,
    getSecrets: () => null,
    onStateChange: (job) => {
      stateChanges.push(job);
    },
    tasks,
    memory: new PortalMemory(),
    ...(opts.withoutHandOff
      ? {}
      : {
          startFormChannel: async (jobId: number) => {
            handOffs.push(jobId);
          },
        }),
  };

  /** A triaged job that waits for its portal task, as the pipeline leaves it. */
  function newJob(triage: Triage = triageFor()): JobRow {
    const job = repo.insertJob({ sourceKind: "text", sourceText: triage.postText, sourceUrl: JOB_URL });
    return repo.update(job.id, {
      triageJson: JSON.stringify(triage),
      dedupKey: makeDedupKey(triage.company, triage.role),
      state: "ready",
      reason: "portal_queued",
    });
  }

  function newTask(job: JobRow, mode: PortalTaskMode = "auto"): PortalTaskRow {
    return tasks.create({ jobId: job.id, url: JOB_URL, mode }, new Date());
  }

  /** Does what POST /api/portal/report does with the decision: moves the task on, or closes it. */
  async function report(task: PortalTaskRow, observation: PortalObservation): Promise<PortalAction> {
    const current = tasks.get(task.id);
    if (current === null) throw new Error("task vanished");
    const action = await decidePortalAction(current, observation, deps);
    const now = new Date();
    if (action.type === "stop" || action.type === "done") {
      tasks.close(task.id, action.type === "done" ? "done" : "failed", now);
    } else {
      const step = stepAfter(action);
      if (step !== null) tasks.record(task.id, step, now);
    }
    return action;
  }

  const portalApps = (jobId: number): ApplicationRow[] =>
    repo.applicationsFor(jobId).filter((a) => a.channel === "portal");
  const payload = (row: ApplicationRow | undefined): Record<string, unknown> =>
    JSON.parse(row?.payloadJson ?? "{}") as Record<string, unknown>;
  const job = (id: number): JobRow => {
    const row = repo.get(id);
    if (row === null) throw new Error("job vanished");
    return row;
  };

  /** Another job for the same company and role with one portal application in the given shape. */
  function otherJobWith(status: ApplicationRow["status"], payloadJson = "{}"): JobRow {
    const other = newJob();
    repo.recordApplication({ jobId: other.id, channel: "portal", target: JOB_URL, status, payloadJson, error: null });
    return other;
  }

  return {
    repo,
    tasks,
    ai,
    settings,
    deps,
    paths,
    stateChanges,
    handOffs,
    pagesOpened,
    newJob,
    newTask,
    report,
    portalApps,
    payload,
    job,
    otherJobWith,
  };
}

const CLICKING = new Set(["click_apply", "submit"]);

describe("decidePortalAction: modes", () => {
  test("portal apply mode off: stops and changes nothing", async () => {
    const t = setup({ settings: { portalApplyMode: "off" } });
    const job = t.newJob();
    const task = t.newTask(job);
    const before = t.job(job.id);

    expect(await t.report(task, APPLY)).toEqual({ type: "stop", reason: "portal_off" });
    expect(t.portalApps(job.id)).toEqual([]);
    expect(t.job(job.id).state).toBe(before.state);
    expect(t.job(job.id).reason).toBe(before.reason);
  });

  test("practice mode: reads the job page, records it practiced, and never clicks", async () => {
    const t = setup({ settings: { practiceMode: true } });
    const job = t.newJob();
    const task = t.newTask(job, "auto");

    expect(await t.report(task, APPLY)).toEqual({ type: "done" });
    const apps = t.portalApps(job.id);
    expect(apps).toHaveLength(1);
    expect(apps[0]?.status).toBe("practiced");
    expect(t.payload(apps[0])).toMatchObject({ taskId: task.id, observed: "apply_button", questions: [] });
    expect(t.job(job.id).state).toBe("practiced");
  });

  test("practice mode: stores the extracted questions as evidence without planning or answering them", async () => {
    const t = setup({ settings: { practiceMode: true } });
    const job = t.newJob();
    const task = t.newTask(job, "practice");
    const shown = [q("q1", "Full name"), q("q2", "Current CTC", { kind: "select", options: ["< 5 LPA", "5-10 LPA"] })];

    expect(await t.report(task, questions(shown))).toEqual({ type: "done" });
    expect(t.ai.fieldCalls).toEqual([]);
    const evidence = t.payload(t.portalApps(job.id)[0]);
    expect(evidence["questions"]).toEqual([
      { label: "Full name", kind: "text", required: true, options: [] },
      { label: "Current CTC", kind: "select", required: true, options: ["< 5 LPA", "5-10 LPA"] },
    ]);
  });

  test("a practice task stays read-only after practice mode was switched off", async () => {
    const t = setup({ settings: { practiceMode: false } });
    const job = t.newJob();
    const task = t.newTask(job, "practice");

    expect(await t.report(task, APPLY)).toEqual({ type: "done" });
    expect(t.portalApps(job.id).map((a) => a.status)).toEqual(["practiced"]);
  });

  test("practice mode never returns click_apply, answer or submit, whatever the page shows", async () => {
    const t = setup({ settings: { practiceMode: true } });
    const observations: PortalObservation[] = [
      APPLY,
      questions(KNOWN_QUESTIONS),
      questions([]),
      CONFIRMATION,
      { kind: "apply_button", button: "applied" },
      { kind: "apply_button", button: "company_site" },
      { kind: "login" },
      { kind: "unknown", note: "fill_failed" },
    ];
    for (const observation of observations) {
      const action = await t.report(t.newTask(t.newJob(), "auto"), observation);
      expect(["stop", "done"]).toContain(action.type);
    }
  });

  test("practice mode: the same role already practised elsewhere is a duplicate, with no new row", async () => {
    const t = setup({ settings: { practiceMode: true } });
    t.otherJobWith("practiced");
    const job = t.newJob();

    expect(await t.report(t.newTask(job), APPLY)).toEqual({ type: "stop", reason: "duplicate" });
    expect(t.portalApps(job.id)).toEqual([]);
    expect(t.job(job.id)).toMatchObject({ state: "dropped", reason: "portal: duplicate" });
  });

  test("a task created as auto runs assisted when the setting is assisted", async () => {
    const t = setup({ settings: { portalApplyMode: "assisted" } });
    const task = t.newTask(t.newJob(), "auto");

    expect(await t.report(task, APPLY)).toEqual({ type: "answer", fields: [], awaitUser: true });
  });

  test("a closed task gets task_closed and nothing is written", async () => {
    const t = setup();
    const job = t.newJob();
    const task = t.newTask(job);
    t.tasks.close(task.id, "timeout", new Date());

    expect(await decidePortalAction(task, APPLY, t.deps)).toEqual({ type: "stop", reason: "task_closed" });
    expect(t.portalApps(job.id)).toEqual([]);
  });
});

describe("decidePortalAction: page states", () => {
  test("already applied on the portal: records sent with alreadyApplied and finishes", async () => {
    const t = setup();
    const job = t.newJob();

    expect(await t.report(t.newTask(job), { kind: "apply_button", button: "applied" })).toEqual({ type: "done" });
    const apps = t.portalApps(job.id);
    expect(apps.map((a) => a.status)).toEqual(["sent"]);
    expect(t.payload(apps[0])).toMatchObject({ alreadyApplied: true });
    expect(t.job(job.id).state).toBe("sent");
    // An already-applied job is never applied again.
    expect(t.repo.hasPortalApplication(job.dedupKey ?? "", false)).toBe(true);
  });

  test("apply on company site: hands the link to the form channel and finishes", async () => {
    const t = setup();
    const job = t.newJob();

    const action = await t.report(t.newTask(job), { kind: "apply_button", button: "company_site", companyUrl: COMPANY_URL });
    expect(action).toEqual({ type: "done" });
    expect(t.handOffs).toEqual([job.id]);
    const triage = JSON.parse(t.job(job.id).triageJson ?? "{}") as Triage;
    expect(triage.applyUrls[0]).toBe(COMPANY_URL);
    expect(t.portalApps(job.id)).toEqual([]);
  });

  test("apply on company site with no readable link: hands the job page to the user", async () => {
    const t = setup();
    const job = t.newJob();

    const action = await t.report(t.newTask(job), { kind: "apply_button", button: "company_site" });
    expect(action).toEqual({ type: "stop", reason: "needs_user" });
    expect(t.handOffs).toEqual([]);
    const stored = t.job(job.id);
    expect(stored).toMatchObject({ state: "needs_user", reason: "portal: portal_company_site" });
    expect(portalMemoOf(stored)).toEqual({ state: "needs_user", reason: "portal_company_site", url: JOB_URL });
  });

  test("a company-site link to LinkedIn is never handed to the browser", async () => {
    const t = setup();
    const job = t.newJob();

    const action = await t.report(t.newTask(job), {
      kind: "apply_button",
      button: "company_site",
      companyUrl: "https://www.linkedin.com/jobs/view/1",
    });
    expect(action).toEqual({ type: "stop", reason: "needs_user" });
    expect(t.handOffs).toEqual([]);
    expect(t.job(job.id).reason).toBe("portal: portal_company_site");
  });

  test("the company-site hand-off runs the real form channel after the decision", async () => {
    const t = setup({ withoutHandOff: true });
    addResume(t.paths, "General", "cv.pdf", new Uint8Array([37, 80, 68, 70]));
    const job = t.newJob();
    const finished = new Promise<JobRow>((resolve) => {
      t.deps.onStateChange = (row) => {
        if (t.pagesOpened.count > 0) resolve(row);
      };
    });

    await t.report(t.newTask(job), { kind: "apply_button", button: "company_site", companyUrl: COMPANY_URL });
    const after = await finished;
    expect(t.pagesOpened.count).toBe(1);
    expect(after).toMatchObject({ state: "failed", reason: "form: browser_unavailable" });
  });

  test("login wall: needs the user, stops", async () => {
    const t = setup();
    const job = t.newJob();

    expect(await t.report(t.newTask(job), { kind: "login" })).toEqual({ type: "stop", reason: "needs_user" });
    expect(t.job(job.id)).toMatchObject({ state: "needs_user", reason: "portal: portal_login_required" });
    expect(t.stateChanges.at(-1)?.state).toBe("needs_user");
  });

  test.each([
    [undefined, "portal_unknown_page"],
    ["something odd", "portal_unknown_page"],
    ["fill_failed", "portal_fill_failed"],
    ["page_changed", "portal_page_changed"],
    ["unrecognised_page", "portal_unknown_page"],
    ["unreadable_observation", "portal_unknown_page"],
    ["too_many_questions", "portal_unknown_page"],
    ["runner_disabled", "portal_runner_error"],
    ["page_load_timeout", "portal_runner_error"],
    ["origin_changed", "portal_runner_error"],
    ["report_failed", "portal_runner_error"],
    ["task_timeout", "portal_runner_error"],
    ["unexpected_error", "portal_runner_error"],
    ["toString", "portal_unknown_page"],
  ])("unknown page (note %s): needs the user with %s", async (note, reason) => {
    const t = setup();
    const job = t.newJob();
    const observation: PortalObservation = note === undefined ? { kind: "unknown" } : { kind: "unknown", note };

    expect(await t.report(t.newTask(job), observation)).toEqual({ type: "stop", reason: "needs_user" });
    expect(t.job(job.id)).toMatchObject({ state: "needs_user", reason: `portal: ${reason}` });
  });
});

describe("decidePortalAction: auto mode", () => {
  test("clicks Apply only after writing the submitting row, then answers, submits and records sent", async () => {
    const t = setup();
    const job = t.newJob();
    const task = t.newTask(job);

    expect(await t.report(task, APPLY)).toEqual({ type: "click_apply" });
    expect(t.portalApps(job.id).map((a) => a.status)).toEqual(["submitting"]);
    expect(t.payload(t.portalApps(job.id)[0])).toMatchObject({ taskId: task.id });

    expect(await t.report(task, questions(KNOWN_QUESTIONS))).toEqual({ type: "answer", fields: KNOWN_FILLS });
    expect(t.ai.fieldCalls).toEqual([]);
    expect(await t.report(task, questions(KNOWN_QUESTIONS))).toEqual({ type: "submit" });
    expect(await t.report(task, CONFIRMATION)).toEqual({ type: "done" });

    const apps = t.portalApps(job.id);
    expect(apps.map((a) => a.status)).toEqual(["sent"]);
    expect(t.job(job.id).state).toBe("sent");
    expect(t.repo.countSentToday("portal", new Date())).toBe(1);
  });

  describe("after a submit only the confirmation can go on (one submit per task, never re-armed)", () => {
    const UNCONFIRMED = { type: "stop", reason: "portal_unconfirmed" } as const;

    /** Runs a task up to the first submit and returns what the tests need to look at it afterwards. */
    async function submitted(t: ReturnType<typeof setup>) {
      const job = t.newJob();
      const task = t.newTask(job);
      const seen: PortalAction[] = [];
      for (const obs of [APPLY, questions(KNOWN_QUESTIONS), questions(KNOWN_QUESTIONS)]) {
        seen.push(await t.report(task, obs));
      }
      expect(seen.map((a) => a.type)).toEqual(["click_apply", "answer", "submit"]);
      return { job, task, seen };
    }

    function expectUnconfirmed(t: ReturnType<typeof setup>, jobId: number, taskId: number) {
      const rows = t.portalApps(jobId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe("failed");
      expect(rows[0]?.error).toBe("unconfirmed_submit");
      expect(t.payload(rows[0])).toMatchObject({ outcome: "unconfirmed" });
      expect(t.job(jobId)).toMatchObject({ state: "failed", reason: "portal: unconfirmed_submit" });
      expect(t.tasks.get(taskId)?.status).toBe("failed");
      // It may have gone through: the role is never applied to again by itself.
      expect(t.repo.hasPortalApplication(t.job(jobId).dedupKey ?? "", false)).toBe(true);
    }

    test("the confirmation records sent on the same row", async () => {
      const t = setup();
      const { job, task } = await submitted(t);

      expect(await t.report(task, CONFIRMATION)).toEqual({ type: "done" });
      expect(t.portalApps(job.id).map((a) => a.status)).toEqual(["sent"]);
      expect(t.job(job.id).state).toBe("sent");
    });

    test("the Applied button after the submit counts as the confirmation: sent on the same row", async () => {
      const t = setup();
      const { job, task } = await submitted(t);

      expect(await t.report(task, { kind: "apply_button", button: "applied" })).toEqual({ type: "done" });
      const rows = t.portalApps(job.id);
      expect(rows.map((a) => a.status)).toEqual(["sent"]);
      expect(t.payload(rows[0])).toMatchObject({ taskId: task.id, outcome: "sent", submitted: true });
      expect(t.payload(rows[0])).not.toHaveProperty("alreadyApplied");
      expect(t.job(job.id)).toMatchObject({ state: "sent", reason: null });
      expect(t.repo.countSentToday("portal", new Date())).toBe(1);
    });

    test("a validation-error loop (the same questions again) gives exactly one submit, then stops", async () => {
      const t = setup();
      const { job, task, seen } = await submitted(t);

      const next = await t.report(task, questions(KNOWN_QUESTIONS));
      expect(next).toEqual(UNCONFIRMED);
      expect([...seen, next].filter((a) => a.type === "submit")).toHaveLength(1);
      expectUnconfirmed(t, job.id, task.id);
      expect(t.stateChanges.at(-1)).toMatchObject({ id: job.id, state: "failed", reason: "portal: unconfirmed_submit" });
    });

    test("different questions after the submit stop too, with no second answer or submit", async () => {
      const t = setup();
      const { job, task } = await submitted(t);
      const answersBefore = t.ai.fieldCalls.length;

      expect(await t.report(task, questions([q("q2", "Notice period")]))).toEqual(UNCONFIRMED);
      expect(t.ai.fieldCalls).toHaveLength(answersBefore);
      expectUnconfirmed(t, job.id, task.id);
    });

    test.each<[string, PortalObservation]>([
      ["the Apply button again", APPLY],
      ["a company-site button", { kind: "apply_button", button: "company_site", companyUrl: COMPANY_URL }],
      ["an unknown page", { kind: "unknown" }],
      ["a page that changed", { kind: "unknown", note: "page_changed" }],
      ["a login page", { kind: "login" }],
      ["an empty questionnaire", questions([])],
    ])("%s after the submit stops as unconfirmed", async (_name, observation) => {
      const t = setup();
      const { job, task } = await submitted(t);

      expect(await t.report(task, observation)).toEqual(UNCONFIRMED);
      expectUnconfirmed(t, job.id, task.id);
      expect(t.handOffs).toEqual([]);
    });

    test("a restart in between (notes lost) still does not submit a second time", async () => {
      const t = setup();
      const { job, task } = await submitted(t);
      t.deps.memory = new PortalMemory();

      expect(await t.report(task, questions(KNOWN_QUESTIONS))).toEqual(UNCONFIRMED);
      expectUnconfirmed(t, job.id, task.id);
    });

    test("a submit after questions shown before any click arms the one row the same way", async () => {
      const t = setup();
      const job = t.newJob();
      const task = t.newTask(job);

      await t.report(task, questions(KNOWN_QUESTIONS));
      expect(await t.report(task, questions(KNOWN_QUESTIONS))).toEqual({ type: "submit" });
      expect(await t.report(task, questions(KNOWN_QUESTIONS))).toEqual(UNCONFIRMED);
      expectUnconfirmed(t, job.id, task.id);
    });

    test("a click that Naukri treats as a direct apply: the confirmation after click_apply is still accepted", async () => {
      const t = setup();
      const job = t.newJob();
      const task = t.newTask(job);

      await t.report(task, APPLY);
      expect(t.portalApps(job.id).map((a) => a.status)).toEqual(["submitting"]);
      expect(await t.report(task, CONFIRMATION)).toEqual({ type: "done" });
      expect(t.portalApps(job.id).map((a) => a.status)).toEqual(["sent"]);
    });

    test("a click_apply row is not a submit: questions after it are answered, then submitted once", async () => {
      const t = setup();
      const job = t.newJob();
      const task = t.newTask(job);

      await t.report(task, APPLY);
      expect(await t.report(task, questions(KNOWN_QUESTIONS))).toEqual({ type: "answer", fields: KNOWN_FILLS });
      expect(await t.report(task, questions(KNOWN_QUESTIONS))).toEqual({ type: "submit" });
      expect(t.portalApps(job.id)).toHaveLength(1);
    });
  });

  test("an empty questionnaire while it loads is waited for, not submitted", async () => {
    const t = setup();
    const task = t.newTask(t.newJob());

    await t.report(task, APPLY);
    expect(await t.report(task, questions([]))).toEqual({ type: "answer", fields: [] });
    expect(await t.report(task, questions(KNOWN_QUESTIONS))).toEqual({ type: "answer", fields: KNOWN_FILLS });
  });

  test("one-click apply: confirmation right after the click records sent", async () => {
    const t = setup();
    const job = t.newJob();
    const task = t.newTask(job);

    await t.report(task, APPLY);
    expect(await t.report(task, CONFIRMATION)).toEqual({ type: "done" });
    expect(t.portalApps(job.id).map((a) => a.status)).toEqual(["sent"]);
  });

  test("a confirmation without any click of ours counts as already applied", async () => {
    const t = setup();
    const job = t.newJob();

    expect(await t.report(t.newTask(job), CONFIRMATION)).toEqual({ type: "done" });
    expect(t.payload(t.portalApps(job.id)[0])).toMatchObject({ alreadyApplied: true });
  });

  test("dedup: the role already sent through the portal by another job stops before clicking", async () => {
    const t = setup();
    t.otherJobWith("sent");
    const job = t.newJob();

    expect(await t.report(t.newTask(job), APPLY)).toEqual({ type: "stop", reason: "duplicate" });
    expect(t.portalApps(job.id)).toEqual([]);
    expect(t.job(job.id)).toMatchObject({ state: "dropped", reason: "portal: duplicate" });
  });

  test("dedup: another job's unconfirmed portal submit blocks the click too", async () => {
    const t = setup();
    t.otherJobWith("failed", JSON.stringify({ outcome: "unconfirmed" }));
    const job = t.newJob();

    expect(await t.report(t.newTask(job), APPLY)).toEqual({ type: "stop", reason: "duplicate" });
    expect(t.portalApps(job.id)).toEqual([]);
  });

  test("dedup: two decisions at once for the same role click only once", async () => {
    const t = setup();
    const a = t.newTask(t.newJob());
    const b = t.newTask(t.newJob());

    const actions = await Promise.all([t.report(a, APPLY), t.report(b, APPLY)]);
    expect(actions.map((x) => x.type).sort()).toEqual(["click_apply", "stop"]);
  });

  test("daily cap reached: stops before clicking and the job waits as ready/daily_cap", async () => {
    const t = setup({ settings: { dailyCaps: { ...DEFAULT_SETTINGS.dailyCaps, portal: 1 } } });
    const other = t.newJob(triageFor({ company: "Beta", role: "Node Developer" }));
    t.repo.recordApplication({ jobId: other.id, channel: "portal", target: JOB_URL, status: "sent", payloadJson: "{}", error: null });
    const job = t.newJob();

    expect(await t.report(t.newTask(job), APPLY)).toEqual({ type: "stop", reason: "daily_cap" });
    expect(t.portalApps(job.id)).toEqual([]);
    expect(t.job(job.id)).toMatchObject({ state: "ready", reason: "daily_cap" });
  });

  test("an unknown required question: needs_input with the label, stops without answering", async () => {
    const t = setup();
    const job = t.newJob();
    const task = t.newTask(job);

    await t.report(task, APPLY);
    const action = await t.report(task, questions([...KNOWN_QUESTIONS, q("q3", "Current CTC")]));
    expect(action).toEqual({ type: "stop", reason: "needs_input" });
    expect(t.job(job.id)).toMatchObject({ state: "needs_input", pendingQuestion: "Current CTC" });
    // The questionnaire was still open, so nothing went out: the row is closed as stopped, not unconfirmed.
    const row = t.portalApps(job.id)[0];
    expect(row?.status).toBe("failed");
    expect(t.payload(row)).toMatchObject({ outcome: "stopped" });
    expect(t.repo.hasPortalApplication(job.dedupKey ?? "", false)).toBe(false);
  });

  test("a consent-style yes/no question is the user's to answer", async () => {
    const t = setup();
    const job = t.newJob();
    const task = t.newTask(job);
    const consent = q("q4", "Are you willing to relocate to Bangalore?", { kind: "radio", options: ["Yes", "No"], optionTokens: ["yes", "no"] });

    await t.report(task, APPLY);
    expect(await t.report(task, questions([consent]))).toEqual({ type: "stop", reason: "needs_input" });
    expect(t.job(job.id).pendingQuestion).toBe("Are you willing to relocate to Bangalore?");
  });

  test("claim-check failure: an invented answer becomes a confirmation question, nothing is filled", async () => {
    const t = setup();
    const job = t.newJob();
    const task = t.newTask(job);
    t.ai.formAnswers = (fields) => ({
      answers: fields.map((f) => ({ id: f.id, value: "7 years of React", source: "generated" as const })),
    });

    await t.report(task, APPLY);
    const action = await t.report(task, questions([q("q5", "Years of experience with React")]));
    expect(action).toEqual({ type: "stop", reason: "needs_input" });
    const stored = t.job(job.id);
    expect(stored.state).toBe("needs_input");
    expect(pendingKindOf(stored)).toBe("fact_check");
    expect(stored.pendingQuestion).toContain("7");
    expect(stored.factCheckRounds).toBe(1);
  });

  test("claim-check failures past the limit fail the job", async () => {
    const t = setup();
    const job = t.newJob();
    t.repo.update(job.id, { factCheckRounds: 2 });
    const task = t.newTask(job);
    t.ai.formAnswers = (fields) => ({
      answers: fields.map((f) => ({ id: f.id, value: "7 years", source: "generated" as const })),
    });

    await t.report(task, APPLY);
    expect(await t.report(task, questions([q("q5", "Years of experience")]))).toEqual({
      type: "stop",
      reason: FACT_CHECK_UNRESOLVED,
    });
    expect(t.job(job.id)).toMatchObject({ state: "failed", reason: `portal: ${FACT_CHECK_UNRESOLVED}` });
  });

  test("a required resume upload cannot be done through the portal: hands over", async () => {
    const t = setup();
    const job = t.newJob();
    const task = t.newTask(job);

    await t.report(task, APPLY);
    const action = await t.report(task, questions([q("q6", "Upload your resume", { kind: "file" })]));
    expect(action).toEqual({ type: "stop", reason: "needs_user" });
    expect(t.job(job.id).reason).toBe("portal: portal_file_upload");
  });

  test("the questions changed after answering: stops, never submits", async () => {
    const t = setup();
    const job = t.newJob();
    const task = t.newTask(job);

    await t.report(task, APPLY);
    await t.report(task, questions([q("q1", "Full name")]));
    const action = await t.report(task, questions([q("q9", "Notice period")]));
    expect(action).toEqual({ type: "stop", reason: "needs_user" });
    expect(t.job(job.id).reason).toBe("portal: portal_page_changed");
  });

  test.each(["fill_failed", "page_changed"])(
    "the adapter reports %s after an answer: stops, never submits, and the click stays unconfirmed",
    async (note) => {
      const t = setup();
      const job = t.newJob();
      const task = t.newTask(job);

      await t.report(task, APPLY);
      await t.report(task, questions(KNOWN_QUESTIONS));
      const action = await t.report(task, { kind: "unknown", note });
      expect(action).toEqual({ type: "stop", reason: "needs_user" });
      const row = t.portalApps(job.id)[0];
      expect(row?.status).toBe("failed");
      expect(t.payload(row)).toMatchObject({ outcome: "unconfirmed" });
      // It may have gone through, so the role is never applied to again by itself.
      expect(t.repo.hasPortalApplication(job.dedupKey ?? "", false)).toBe(true);
    },
  );

  test("the Apply button still shows after our click: never clicks again, hands over as unconfirmed", async () => {
    const t = setup();
    const job = t.newJob();
    const task = t.newTask(job);

    await t.report(task, APPLY);
    expect(await t.report(task, APPLY)).toEqual({ type: "stop", reason: "needs_user" });
    expect(t.job(job.id)).toMatchObject({ state: "needs_user", reason: "portal: portal_unconfirmed" });
    expect(t.payload(t.portalApps(job.id)[0])).toMatchObject({ outcome: "unconfirmed" });
  });

  test("a job that already has its own unconfirmed portal row is not clicked again", async () => {
    const t = setup();
    const job = t.newJob();
    t.repo.recordApplication({
      jobId: job.id,
      channel: "portal",
      target: JOB_URL,
      status: "failed",
      payloadJson: JSON.stringify({ outcome: "unconfirmed" }),
      error: "unconfirmed_submit",
    });

    expect(await t.report(t.newTask(job), APPLY)).toEqual({ type: "stop", reason: "needs_user" });
    expect(t.job(job.id).reason).toBe("portal: portal_unconfirmed");
    expect(t.portalApps(job.id)).toHaveLength(1);
  });

  test("questions shown before any click: the submitting row is written before the first submit", async () => {
    const t = setup();
    const job = t.newJob();
    const task = t.newTask(job);

    expect(await t.report(task, questions(KNOWN_QUESTIONS))).toEqual({ type: "answer", fields: KNOWN_FILLS });
    expect(t.portalApps(job.id)).toEqual([]);
    expect(await t.report(task, questions(KNOWN_QUESTIONS))).toEqual({ type: "submit" });
    expect(t.portalApps(job.id).map((a) => a.status)).toEqual(["submitting"]);
  });
});

describe("decidePortalAction: assisted mode", () => {
  test("fills what it can and waits for the user; never clicks Apply or submits", async () => {
    const t = setup({ settings: { portalApplyMode: "assisted" } });
    const job = t.newJob();
    const task = t.newTask(job, "assisted");
    const actions: PortalAction[] = [];

    actions.push(await t.report(task, APPLY));
    expect(actions.at(-1)).toEqual({ type: "answer", fields: [], awaitUser: true });
    actions.push(await t.report(task, APPLY));
    expect(actions.at(-1)).toEqual({ type: "answer", fields: [], awaitUser: true });
    actions.push(await t.report(task, questions(KNOWN_QUESTIONS)));
    expect(actions.at(-1)).toEqual({ type: "answer", fields: KNOWN_FILLS, awaitUser: true });
    // The same questions again (the user is typing): not filled a second time.
    actions.push(await t.report(task, questions(KNOWN_QUESTIONS)));
    expect(actions.at(-1)).toEqual({ type: "answer", fields: [], awaitUser: true });
    actions.push(await t.report(task, { kind: "confirmation", byUser: true }));
    expect(actions.at(-1)).toEqual({ type: "done" });

    expect(actions.some((a) => CLICKING.has(a.type))).toBe(false);
    expect(actions.filter((a) => a.type === "answer").every((a) => a.type === "answer" && a.awaitUser === true)).toBe(true);
    const apps = t.portalApps(job.id);
    expect(apps.map((a) => a.status)).toEqual(["sent"]);
    expect(t.payload(apps[0])).toMatchObject({ byUser: true });
    expect(t.job(job.id).state).toBe("sent");
  });

  test("an unknown required question: needs_input and stops", async () => {
    const t = setup({ settings: { portalApplyMode: "assisted" } });
    const job = t.newJob();
    const task = t.newTask(job, "assisted");

    await t.report(task, APPLY);
    expect(await t.report(task, questions([q("q3", "Current CTC")]))).toEqual({ type: "stop", reason: "needs_input" });
    expect(t.job(job.id)).toMatchObject({ state: "needs_input", pendingQuestion: "Current CTC" });
    expect(t.portalApps(job.id)).toEqual([]);
  });

  test("dedup is checked before anything is filled", async () => {
    const t = setup({ settings: { portalApplyMode: "assisted" } });
    t.otherJobWith("sent");
    const job = t.newJob();

    expect(await t.report(t.newTask(job, "assisted"), APPLY)).toEqual({ type: "stop", reason: "duplicate" });
  });

  test("daily cap is checked before anything is filled", async () => {
    const t = setup({ settings: { portalApplyMode: "assisted", dailyCaps: { ...DEFAULT_SETTINGS.dailyCaps, portal: 0 } } });
    const job = t.newJob();

    expect(await t.report(t.newTask(job, "assisted"), questions(KNOWN_QUESTIONS))).toEqual({ type: "stop", reason: "daily_cap" });
    expect(t.job(job.id)).toMatchObject({ state: "ready", reason: "daily_cap" });
  });
});
