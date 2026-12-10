import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { APIConnectionError, APIConnectionTimeoutError, APIError } from "@anthropic-ai/sdk";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  AiRefusalError,
  SetupRequiredError,
  type Ai,
  type EmailDraft,
  type FormAnswers,
  type Triage,
} from "../../src/ai/types.js";
import { Vault } from "../../src/accounts/vault.js";
import {
  ClaudeCodeError,
  ClaudeCodeLoginTypeError,
  ClaudeCodeNotFoundError,
  ClaudeCodeNotLoggedInError,
  SubscriptionLimitError,
} from "../../src/ai/claudeCode/errors.js";
import { EmailSendError, type EmailSender, type OutgoingEmail } from "../../src/apply/emailSender.js";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo } from "../../src/db/jobs.js";
import type { JobInput } from "../../src/intake/intake.js";
import {
  FACT_CHECK_QUESTION_PREFIX,
  NO_RESUME_QUESTION,
  RECIPIENT_CONFIRM_PREFIX,
  RetryError,
  StaleAnswerError,
  answerQuestion,
  expireJob,
  failureReason,
  processJob,
  retryJob,
  retryKind,
  type PipelineDeps,
} from "../../src/pipeline/processJob.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { addResume, loadProfile, resumePath } from "../../src/profile/store.js";
import type { HitRow, Listing } from "../../src/search/types.js";

const POST = "Acme is hiring a React Developer. Send your CV to hr@acme.com.";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

class FakeAi implements Ai {
  triageCalls = 0;
  writeCalls = 0;
  triageResult: Triage | Error;
  draftResult: EmailDraft | Error = {
    subject: "Application for React Developer",
    body: "Hello, I would like to apply for the React Developer role.",
    factsUsed: [],
    unknownQuestion: null,
  };

  constructor(triage: Triage) {
    this.triageResult = triage;
  }

  triageInputs: JobInput[] = [];

  async triage(input?: JobInput): Promise<Triage> {
    this.triageCalls += 1;
    if (input) this.triageInputs.push(input);
    if (this.triageResult instanceof Error) throw this.triageResult;
    return this.triageResult;
  }

  async writeEmail(): Promise<EmailDraft> {
    this.writeCalls += 1;
    if (this.draftResult instanceof Error) throw this.draftResult;
    return this.draftResult;
  }

  async answerFormFields(): Promise<FormAnswers> {
    throw new Error("answerFormFields is not used by the email pipeline");
  }
}

class FakeSender implements EmailSender {
  sent: OutgoingEmail[] = [];
  failWith: Error | null = null;

  async send(mail: OutgoingEmail): Promise<{ messageId: string }> {
    if (this.failWith) throw this.failWith;
    this.sent.push(mail);
    return { messageId: `<msg-${this.sent.length}@test>` };
  }
}

function baseTriage(overrides: Partial<Triage> = {}): Triage {
  return {
    company: "Acme",
    role: "React Developer",
    location: "Pune",
    isRemote: false,
    contactEmails: ["hr@acme.com"],
    applyUrls: [],
    requirements: ["React"],
    fitScore: 90,
    fitReason: "Strong match",
    resumeId: null,
    postText: POST,
    ...overrides,
  };
}

function setup(opts: { settings?: Partial<Settings>; withResume?: boolean } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-pipeline-"));
  tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  let resumeId = "";
  if (opts.withResume !== false) {
    resumeId = addResume(paths, "General", "cv.pdf", new Uint8Array([1, 2, 3])).resumes[0]?.id ?? "";
  }
  const repo = new JobRepo(openDb(":memory:"));
  const ai = new FakeAi(baseTriage());
  const sender = new FakeSender();
  const settings: Settings = { ...DEFAULT_SETTINGS, practiceMode: false, ...opts.settings };
  // The form channel's browser tests live in applyForm.test.ts; here no page can be opened.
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
    now: () => new Date(),
    openPage,
    vault: new Vault(paths),
    mail: { fetchSince: async () => [] },
    getSecrets: () => null,
  };

  async function submit(text: string = POST) {
    const job = repo.insertJob({ sourceKind: "text", sourceText: text, sourceUrl: null });
    const input: JobInput = { kind: "text", text, url: null };
    return processJob(job.id, input, deps);
  }

  return { repo, ai, sender, paths, deps, settings, resumeId, submit, openPage };
}

async function submitImage(t: ReturnType<typeof setup>, note = "") {
  const job = t.repo.insertJob({ sourceKind: "image", sourceText: note, sourceUrl: null });
  const input: JobInput = { kind: "image", mediaType: "image/png", base64: "AAAA", note };
  return processJob(job.id, input, t.deps);
}

describe("screenshot recipients", () => {
  test("a real send to an address read from a screenshot waits for the user to confirm it", async () => {
    const t = setup();
    const job = await submitImage(t);

    expect(job.state).toBe("needs_input");
    expect(job.pendingQuestion).toBe(`${RECIPIENT_CONFIRM_PREFIX}hr@acme.com`);
    expect(RECIPIENT_CONFIRM_PREFIX).toBe("Confirm the email address(es) read from the screenshot: ");
    expect(t.sender.sent).toHaveLength(0);
    expect(t.ai.writeCalls).toBe(0);
    expect(t.repo.applicationsFor(job.id)).toHaveLength(0);
  });

  test("yes records the confirmation in the source text and sends once", async () => {
    const t = setup();
    const parked = await submitImage(t, "from my phone");
    const sent = await answerQuestion(parked.id, "Yes", t.deps);

    expect(sent.state).toBe("sent");
    expect(sent.sourceText).toBe("from my phone\n[confirmed by user] hr@acme.com");
    expect(t.sender.sent.map((m) => m.to)).toEqual(["hr@acme.com"]);
    expect(loadProfile(t.paths)?.answers).toEqual({});
  });

  test("any other answer drops the job and nothing is sent", async () => {
    const t = setup();
    const parked = await submitImage(t);
    const dropped = await answerQuestion(parked.id, "no, it is hr@acme.co", t.deps);

    expect(dropped.state).toBe("dropped");
    expect(dropped.reason).toBe("recipient_not_confirmed");
    expect(dropped.pendingQuestion).toBeNull();
    expect(t.sender.sent).toHaveLength(0);
    expect(t.ai.writeCalls).toBe(0);
  });

  test("an address typed in the note is not a confirmation", async () => {
    const t = setup();
    const job = await submitImage(t, "mail hr@acme.com");
    expect(job.state).toBe("needs_input");
    expect(t.sender.sent).toHaveLength(0);
  });

  test("every address read from the screenshot is listed and confirmed together", async () => {
    const t = setup();
    t.ai.triageResult = baseTriage({
      contactEmails: ["hr@acme.com", "Jobs@Acme.com"],
      postText: `${POST} Or jobs@acme.com.`,
    });
    const parked = await submitImage(t);
    expect(parked.pendingQuestion).toBe(`${RECIPIENT_CONFIRM_PREFIX}hr@acme.com, jobs@acme.com`);

    const sent = await answerQuestion(parked.id, "yes", t.deps);
    expect(sent.sourceText).toBe("\n[confirmed by user] hr@acme.com, jobs@acme.com");
    expect(t.sender.sent.map((m) => m.to)).toEqual(["hr@acme.com", "jobs@acme.com"]);
  });

  test("practice mode needs no confirmation", async () => {
    const t = setup({ settings: { practiceMode: true } });
    const job = await submitImage(t);
    expect(job.state).toBe("practiced");
    expect(t.sender.sent).toHaveLength(0);
  });

  test("pasted text jobs are unaffected", async () => {
    const t = setup();
    expect((await t.submit()).state).toBe("sent");
  });
});

describe("practising before real sending", () => {
  test("a practised post can be pasted again for real once practice mode is off", async () => {
    const t = setup({ settings: { practiceMode: true } });
    const practised = await t.submit();
    expect(practised.state).toBe("practiced");

    t.settings.practiceMode = false;
    const real = await t.submit();
    expect(real.state).toBe("sent");
    expect(t.sender.sent.map((m) => m.to)).toEqual(["hr@acme.com"]);
  });

  test("in practice mode a practised post is still recognised as a duplicate", async () => {
    const t = setup({ settings: { practiceMode: true } });
    await t.submit();
    const again = await t.submit();
    expect(again.state).toBe("dropped");
    expect(again.reason).toBe("duplicate");
  });

  test("a practised job can be sent for real with retryJob once practice mode is off", async () => {
    const t = setup({ settings: { practiceMode: true } });
    const practised = await t.submit();
    await expect(retryJob(practised.id, t.deps)).rejects.toThrow();

    t.settings.practiceMode = false;
    const sent = await retryJob(practised.id, t.deps);
    expect(sent.state).toBe("sent");
    expect(sent.reason).toBeNull();
    expect(t.sender.sent.map((m) => m.to)).toEqual(["hr@acme.com"]);
    expect(t.repo.applicationsFor(practised.id).map((a) => a.status)).toEqual(["practiced", "sent"]);
  });

  test("sending for real still obeys the daily cap and the fact check", async () => {
    const t = setup({ settings: { practiceMode: true, dailyCaps: { ...DEFAULT_SETTINGS.dailyCaps, email: 0 } } });
    const practised = await t.submit();
    t.settings.practiceMode = false;
    const capped = await retryJob(practised.id, t.deps);
    expect(capped.state).toBe("ready");
    expect(capped.reason).toBe("daily_cap");
    expect(t.sender.sent).toHaveLength(0);
  });

  test("a practiced application never counts toward the daily cap", async () => {
    const t = setup({ settings: { practiceMode: true } });
    await t.submit();
    expect(t.repo.countSentToday("email", new Date())).toBe(0);
  });

  test("sending for real after the same post was sent from another job is a duplicate, not a second email", async () => {
    const t = setup({ settings: { practiceMode: true } });
    const practised = await t.submit();
    t.settings.practiceMode = false;
    const real = await t.submit();
    expect(real.state).toBe("sent");

    const again = await retryJob(practised.id, t.deps);
    expect(again.state).toBe("dropped");
    expect(again.reason).toBe("duplicate");
    expect(t.sender.sent).toHaveLength(1);
  });

  test("retryJob offers send-for-real only to practised jobs and only when practice mode is off", async () => {
    const t = setup({ settings: { practiceMode: true } });
    const practised = await t.submit();
    expect(retryKind(practised, true)).toBeNull();
    expect(retryKind(practised, false)).toBe("send_for_real");
    expect(retryKind({ ...practised, state: "failed", reason: "x" }, true)).toBe("retry");
    expect(retryKind({ ...practised, state: "sent" }, false)).toBeNull();
  });
});

describe("failures before triage", () => {
  test("a job whose triage failed can be retried and then runs the whole flow", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = setup();
    t.ai.triageResult = new TypeError("temporary outage");
    const failed = await t.submit();
    expect(failed.state).toBe("failed");
    expect(failed.triageJson).toBeNull();

    t.ai.triageResult = baseTriage();
    const retried = await retryJob(failed.id, t.deps);

    expect(retried.state).toBe("sent");
    expect(retried.reason).toBeNull();
    expect(t.ai.triageCalls).toBe(2);
    expect(retried.triageJson).not.toBeNull();
    expect(t.sender.sent.map((m) => m.to)).toEqual(["hr@acme.com"]);
    logged.mockRestore();
  });

  test("retrying a url job re-runs triage on the stored page text", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = setup();
    t.ai.triageResult = new TypeError("temporary outage");
    const job = t.repo.insertJob({ sourceKind: "url", sourceText: POST, sourceUrl: "https://acme.com/job" });
    const failed = await processJob(job.id, { kind: "text", text: POST, url: "https://acme.com/job" }, t.deps);
    expect(failed.state).toBe("failed");

    t.ai.triageResult = baseTriage();
    expect((await retryJob(failed.id, t.deps)).state).toBe("sent");
    expect(t.ai.triageInputs.at(-1)).toEqual({ kind: "text", text: POST, url: "https://acme.com/job" });
    logged.mockRestore();
  });

  test("a screenshot job that failed before triage asks for a new upload", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = setup();
    t.ai.triageResult = new TypeError("temporary outage");
    const failed = await submitImage(t);
    expect(failed.state).toBe("failed");

    await expect(retryJob(failed.id, t.deps)).rejects.toThrow(/Re-upload the screenshot/);
    await expect(retryJob(failed.id, t.deps)).rejects.toBeInstanceOf(RetryError);
    expect(t.ai.triageCalls).toBe(1);
    logged.mockRestore();
  });

  test("pasting before setup is finished explains it and can be retried afterwards", async () => {
    const t = setup();
    t.ai.triageResult = new SetupRequiredError();
    const failed = await t.submit();
    expect(failed.state).toBe("failed");
    expect(failed.reason).toBe("Finish setup first.");

    t.ai.triageResult = baseTriage();
    expect((await retryJob(failed.id, t.deps)).state).toBe("sent");
  });

  const cases: [string, () => Error, string][] = [
    ["a rejected API key", () => APIError.generate(401, {}, "bad key sk-ant-secret-1", new Headers()), "Claude rejected the API key. Check it on the setup page."],
    ["a key without model access", () => APIError.generate(403, {}, "no sk-ant-secret-1", new Headers()), "This API key is not allowed to use the model."],
    ["a rate limit", () => APIError.generate(429, {}, "slow down sk-ant-secret-1", new Headers()), "Claude rate limit reached. Retry in a few minutes."],
    ["a connection failure", () => new APIConnectionError({ message: "ECONNRESET sk-ant-secret-1" }), "Could not reach Claude. Check the internet connection and retry."],
    ["a timeout", () => new APIConnectionTimeoutError({ message: "sk-ant-secret-1" }), "Could not reach Claude. Check the internet connection and retry."],
    ["any other API error", () => APIError.generate(500, {}, "oops sk-ant-secret-1", new Headers()), "Claude API error (status 500)."],
  ];
  for (const [name, make, expected] of cases) {
    test(`${name} gets a specific reason with no raw message`, async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const t = setup();
      t.ai.triageResult = make();
      const job = await t.submit();
      expect(job.state).toBe("failed");
      expect(job.reason).toBe(expected);
      expect(JSON.stringify(logged.mock.calls)).not.toContain("secret");
      logged.mockRestore();
    });
  }
});

describe("processJob", () => {
  test("good fit with a published email is sent and recorded", async () => {
    const t = setup();
    const job = await t.submit();

    expect(job.state).toBe("sent");
    expect(job.reason).toBeNull();
    expect(t.sender.sent).toHaveLength(1);
    const mail = t.sender.sent[0];
    expect(mail?.to).toBe("hr@acme.com");
    expect(mail?.attachment.filename).toBe("cv.pdf");
    expect(mail?.attachment.path).toBe(resumePath(t.paths, t.resumeId));

    const apps = t.repo.applicationsFor(job.id);
    expect(apps).toHaveLength(1);
    expect(apps[0]?.status).toBe("sent");
    expect(apps[0]?.target).toBe("hr@acme.com");
    expect(apps[0]?.error).toBeNull();
    const payload = JSON.parse(apps[0]?.payloadJson ?? "{}");
    expect(payload).toMatchObject({
      to: "hr@acme.com",
      subject: "Application for React Developer",
      resumeId: t.resumeId,
      resumeLabel: "General",
      factsUsed: [],
    });
    expect(payload.body).toContain("React Developer");
    expect(job.dedupKey).toBe("acme|react developer");
    expect(JSON.parse(job.triageJson ?? "{}").company).toBe("Acme");
  });

  test("practice mode records the email but never calls the sender", async () => {
    const t = setup({ settings: { practiceMode: true } });
    const job = await t.submit();

    expect(job.state).toBe("practiced");
    expect(t.sender.sent).toHaveLength(0);
    const apps = t.repo.applicationsFor(job.id);
    expect(apps).toHaveLength(1);
    expect(apps[0]?.status).toBe("practiced");
    expect(JSON.parse(apps[0]?.payloadJson ?? "{}").subject).toBe("Application for React Developer");
  });

  test("practice runs ignore the daily cap", async () => {
    const t = setup({ settings: { practiceMode: true, dailyCaps: { ...DEFAULT_SETTINGS.dailyCaps, email: 0 } } });
    const job = await t.submit();
    expect(job.state).toBe("practiced");
  });

  test("the same post processed twice sends only one email", async () => {
    const t = setup();
    const first = await t.submit();
    t.ai.triageResult = baseTriage({ company: "  ACME ", role: "react   developer!" });
    const second = await t.submit(`  ${POST.toUpperCase()}  `);

    expect(first.state).toBe("sent");
    expect(second.state).toBe("dropped");
    expect(second.reason).toBe("duplicate");
    expect(t.sender.sent).toHaveLength(1);
    expect(t.ai.writeCalls).toBe(1);
    expect(t.ai.triageCalls).toBe(1);
    expect(t.repo.applicationsFor(second.id)).toHaveLength(0);
  });

  test("a reworded post for the same company and role is a duplicate even with a legal suffix", async () => {
    const t = setup();
    await t.submit();
    t.ai.triageResult = baseTriage({ company: "Acme Pvt. Ltd." });
    const second = await t.submit("Acme Pvt Ltd needs a React Developer! Mail hr@acme.com");
    expect(second.state).toBe("dropped");
    expect(second.reason).toBe("duplicate");
    expect(t.sender.sent).toHaveLength(1);
  });

  test("a duplicate is caught even when an earlier twin never applied", async () => {
    const t = setup();
    t.ai.draftResult = { subject: "s", body: "b", factsUsed: [], unknownQuestion: "Current CTC?" };
    const parked = await t.submit("Acme React Developer, version one. Mail hr@acme.com");
    expect(parked.state).toBe("needs_input");

    t.ai.draftResult = { subject: "Application", body: "Hello", factsUsed: [], unknownQuestion: null };
    t.ai.triageResult = baseTriage({ contactEmails: ["hr@acme.com"] });
    const sent = await t.submit("Acme React Developer, version two. Mail hr@acme.com");
    expect(sent.state).toBe("sent");

    t.ai.triageResult = baseTriage({ contactEmails: ["jobs@acme.com"] });
    const third = await t.submit("Acme React Developer, version three. Mail jobs@acme.com");
    expect(third.state).toBe("dropped");
    expect(third.reason).toBe("duplicate");
    expect(t.sender.sent).toHaveLength(1);
  });

  test("low fit score is dropped with the reason", async () => {
    const t = setup();
    t.ai.triageResult = baseTriage({ fitScore: 30, fitReason: "Needs 10 years of Java" });
    const job = await t.submit();

    expect(job.state).toBe("dropped");
    expect(job.reason).toBe("low_fit: Needs 10 years of Java");
    expect(t.ai.writeCalls).toBe(0);
    expect(t.sender.sent).toHaveLength(0);
  });

  test("fit score is clamped to 0..100 before the threshold check", async () => {
    const t = setup({ settings: { fitThreshold: 0 } });
    t.ai.triageResult = baseTriage({ fitScore: -5 });
    const job = await t.submit();
    expect(job.state).toBe("sent");

    const strict = setup({ settings: { fitThreshold: 100 } });
    strict.ai.triageResult = baseTriage({ fitScore: 250 });
    expect((await strict.submit()).state).toBe("sent");
  });

  test("no email and no url is dropped as no_apply_path", async () => {
    const t = setup();
    t.ai.triageResult = baseTriage({ contactEmails: [], applyUrls: [] });
    const job = await t.submit("Acme is hiring a React Developer. Apply through our network.");

    expect(job.state).toBe("dropped");
    expect(job.reason).toBe("no_apply_path");
    expect(t.sender.sent).toHaveLength(0);
  });

  test("an apply url without a published email runs the form channel instead of waiting", async () => {
    const t = setup();
    t.ai.triageResult = baseTriage({ contactEmails: [], applyUrls: ["https://acme.com/careers/1"] });
    const job = await t.submit();

    expect(t.openPage).toHaveBeenCalledTimes(1);
    expect(job.state).toBe("failed");
    expect(job.reason).toBe("form: browser_unavailable");
    expect(t.sender.sent).toHaveLength(0);
  });

  test("hallucinated recipient is not emailed", async () => {
    const t = setup();
    t.ai.triageResult = baseTriage({ contactEmails: ["ceo@evil.example", "HR@Acme.com"] });
    const job = await t.submit();

    expect(job.state).toBe("sent");
    expect(t.sender.sent.map((m) => m.to)).toEqual(["hr@acme.com"]);

    const onlyFake = setup();
    onlyFake.ai.triageResult = baseTriage({ contactEmails: ["ceo@evil.example"], applyUrls: [] });
    const dropped = await onlyFake.submit();
    expect(dropped.state).toBe("dropped");
    expect(dropped.reason).toBe("no_apply_path");
    expect(onlyFake.sender.sent).toHaveLength(0);
  });

  test("one email is written and sent to every valid recipient", async () => {
    const t = setup();
    const text = `${POST} Or write to jobs@acme.com.`;
    t.ai.triageResult = baseTriage({ contactEmails: ["hr@acme.com", "jobs@acme.com"], postText: text });
    const job = await t.submit(text);

    expect(job.state).toBe("sent");
    expect(t.sender.sent.map((m) => m.to)).toEqual(["hr@acme.com", "jobs@acme.com"]);
    expect(t.ai.writeCalls).toBe(1);
    expect(t.repo.applicationsFor(job.id)).toHaveLength(2);
  });

  test("unknown question parks the job and the answer resumes it", async () => {
    const t = setup();
    t.ai.draftResult = {
      subject: "Application",
      body: "Hello",
      factsUsed: [],
      unknownQuestion: "What is your current CTC?",
    };
    const parked = await t.submit();

    expect(parked.state).toBe("needs_input");
    expect(parked.pendingQuestion).toBe("What is your current CTC?");
    expect(t.sender.sent).toHaveLength(0);

    t.ai.draftResult = {
      subject: "Application",
      body: "Hello, my current CTC is as stated in my profile.",
      factsUsed: [],
      unknownQuestion: null,
    };
    const resumed = await answerQuestion(parked.id, "Confidential", t.deps);

    expect(resumed.state).toBe("sent");
    expect(resumed.pendingQuestion).toBeNull();
    expect(t.sender.sent).toHaveLength(1);
    expect(loadProfile(t.paths)?.answers["what is your current ctc?"]).toBe("Confidential");
    expect(t.ai.triageCalls).toBe(1);
  });

  test("answerQuestion only works on a job that is waiting for input", async () => {
    const t = setup();
    const sent = await t.submit();
    await expect(answerQuestion(sent.id, "x", t.deps)).rejects.toThrow();
    await expect(answerQuestion(9999, "x", t.deps)).rejects.toThrow();
  });

  test("fact check failure parks the job as needs_input", async () => {
    const t = setup();
    t.ai.draftResult = {
      subject: "Application",
      body: "I have 7 years of React experience.",
      factsUsed: [],
      unknownQuestion: null,
    };
    const job = await t.submit();

    expect(job.state).toBe("needs_input");
    expect(job.pendingQuestion).toBe(
      `${FACT_CHECK_QUESTION_PREFIX}\n- "I have 7 years of React experience." (7)`,
    );
    expect(FACT_CHECK_QUESTION_PREFIX).toBe("Please confirm these claims from the draft email:");
    expect(t.sender.sent).toHaveLength(0);
    expect(t.repo.applicationsFor(job.id)).toHaveLength(0);
  });

  test("the fact-check question shows the sentence around each flagged item and stays under 1000 characters", async () => {
    const t = setup();
    const long = `I ${"really ".repeat(300)}know 9 things.`;
    t.ai.draftResult = {
      subject: "Application",
      body: `Hello.\nI led 12 engineers at Globex. Also see asha.rao@gmail.com.\n${long}`,
      factsUsed: ["Won an award"],
      unknownQuestion: null,
    };
    const job = await t.submit();

    const question = job.pendingQuestion ?? "";
    expect(question.startsWith(FACT_CHECK_QUESTION_PREFIX)).toBe(true);
    expect(question).toContain('- "I led 12 engineers at Globex." (12)');
    expect(question).toContain('(asha.rao@gmail.com)');
    expect(question).toContain('- "Won an award"');
    expect(question.length).toBeLessThanOrEqual(1000);
  });

  test("with many flagged items the question drops sentence context to stay within 1000 characters", async () => {
    const t = setup();
    const body = Array.from({ length: 60 }, (_, i) => `I won award number ${100 + i} last year.`).join(" ");
    t.ai.draftResult = { subject: "Application", body, factsUsed: [], unknownQuestion: null };
    const job = await t.submit();

    expect(job.state).toBe("needs_input");
    expect((job.pendingQuestion ?? "").length).toBeLessThanOrEqual(1000);
    expect(job.pendingQuestion).toContain('- "I won award number 100 last year." (100)');
  });

  test("answering yes to a fact-check question confirms the claim as a profile fact and sends", async () => {
    const t = setup();
    t.ai.draftResult = {
      subject: "Application",
      body: "I have 7 years of React experience.",
      factsUsed: [],
      unknownQuestion: null,
    };
    const job = await t.submit();
    const after = await answerQuestion(job.id, " Yes ", t.deps);

    expect(after.state).toBe("sent");
    expect(after.pendingQuestion).toBeNull();
    expect(t.sender.sent).toHaveLength(1);
    expect(Object.values(loadProfile(t.paths)?.answers ?? {})).toEqual(["Confirmed: 7"]);
  });

  test("affirmative words are recognised, other words are not", async () => {
    for (const [word, expected] of [
      ["y", "sent"],
      ["haan", "sent"],
      ["Correct, that is right", "sent"],
      ["yo", "needs_input"],
      ["yesterday", "needs_input"],
      ["no", "needs_input"],
    ] as const) {
      const t = setup();
      t.ai.draftResult = { subject: "S", body: "I have 7 years of React.", factsUsed: [], unknownQuestion: null };
      const job = await t.submit();
      expect((await answerQuestion(job.id, word, t.deps)).state, word).toBe(expected);
    }
  });

  test("a negative answer that mentions the number does not make the claim supported", async () => {
    const t = setup();
    t.ai.draftResult = {
      subject: "Application",
      body: "I have 7 years of React experience.",
      factsUsed: [],
      unknownQuestion: null,
    };
    const job = await t.submit();
    const after = await answerQuestion(job.id, "No, 3 years, not 7", t.deps);

    expect(after.state).toBe("needs_input");
    expect(after.pendingQuestion).toContain("(7)");
    expect(t.sender.sent).toHaveLength(0);
    expect(Object.values(loadProfile(t.paths)?.answers ?? {})).toEqual(["No, 3 years, not 7"]);
  });

  test("a job that comes back to a fact-check question three times fails and makes no more AI calls", async () => {
    const t = setup();
    t.ai.draftResult = {
      subject: "Application",
      body: "I have 7 years of React experience.",
      factsUsed: [],
      unknownQuestion: null,
    };
    const first = await t.submit();
    expect(first.state).toBe("needs_input");
    const second = await answerQuestion(first.id, "no", t.deps);
    expect(second.state).toBe("needs_input");
    const third = await answerQuestion(first.id, "no", t.deps);

    expect(third.state).toBe("failed");
    expect(third.reason).toBe("fact_check_unresolved");
    expect(third.pendingQuestion).toBeNull();
    expect(t.ai.writeCalls).toBe(3);

    await expect(retryJob(first.id, t.deps)).rejects.toThrow();
    expect(t.repo.get(first.id)?.reason).toBe("fact_check_unresolved");
    expect(t.ai.writeCalls).toBe(3);
    expect(t.sender.sent).toHaveLength(0);
  });

  test("overlapping runs (double click, retry during the sweep) send only one email", async () => {
    const t = setup({ settings: { dailyCaps: { ...DEFAULT_SETTINGS.dailyCaps, email: 0 } } });
    const parked = await t.submit();
    expect(parked.reason).toBe("daily_cap");
    t.settings.dailyCaps.email = 5;

    const slowSend = t.sender.send.bind(t.sender);
    t.sender.send = async (mail) => {
      await new Promise((r) => setTimeout(r, 20));
      return slowSend(mail);
    };
    const results = await Promise.allSettled([retryJob(parked.id, t.deps), retryJob(parked.id, t.deps)]);

    expect(t.sender.sent).toHaveLength(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(t.repo.applicationsFor(parked.id).filter((a) => a.status === "sent")).toHaveLength(1);
  });

  test("two submissions of the same post at the same time send only one email", async () => {
    const t = setup();
    const [a, b] = await Promise.all([t.submit(), t.submit()]);
    expect(t.sender.sent).toHaveLength(1);
    expect([a.state, b.state].sort()).toEqual(["dropped", "sent"]);
  });

  test("answering 'no' to a fact-check question does not let the claim through", async () => {
    const t = setup();
    t.ai.draftResult = {
      subject: "Application",
      body: "I have 7 years of React experience.",
      factsUsed: [],
      unknownQuestion: null,
    };
    const job = await t.submit();
    const after = await answerQuestion(job.id, "no", t.deps);
    expect(after.state).toBe("needs_input");
    expect(t.sender.sent).toHaveLength(0);

    const confirmed = await answerQuestion(job.id, "Yes, 7 years of React", t.deps);
    expect(confirmed.state).toBe("sent");
    expect(t.sender.sent).toHaveLength(1);
  });

  describe("expectedQuestion guard", () => {
    const claim = (n: number) => ({
      subject: "Application",
      body: `I have ${n} years of React experience.`,
      factsUsed: [],
      unknownQuestion: null,
    });

    test("an answer for the question that is still open is applied as usual", async () => {
      const t = setup();
      t.ai.draftResult = claim(7);
      const job = await t.submit();
      const after = await answerQuestion(job.id, "yes", t.deps, { expectedQuestion: job.pendingQuestion ?? "" });
      expect(after.state).toBe("sent");
      expect(Object.values(loadProfile(t.paths)?.answers ?? {})).toEqual(["Confirmed: 7"]);
    });

    test("a queued answer for a question that was replaced is refused: nothing saved, nothing sent, no AI call", async () => {
      const t = setup();
      t.ai.draftResult = claim(7);
      const job = await t.submit();
      const first = job.pendingQuestion ?? "";
      expect(t.ai.writeCalls).toBe(1);
      t.ai.draftResult = claim(12);

      // Both are queued before either runs: the first answer parks the job on a new fact-check question.
      const [web, stale] = await Promise.allSettled([
        answerQuestion(job.id, "no", t.deps),
        answerQuestion(job.id, "yes", t.deps, { expectedQuestion: first }),
      ]);
      expect(web.status).toBe("fulfilled");
      expect(stale.status).toBe("rejected");
      expect(stale.status === "rejected" && stale.reason).toBeInstanceOf(StaleAnswerError);

      const after = t.repo.get(job.id);
      expect(after?.state).toBe("needs_input");
      expect(after?.pendingQuestion).toContain("(12)");
      expect(t.sender.sent).toHaveLength(0);
      expect(t.ai.writeCalls).toBe(2);
      // Only the web "no" was saved; the stale yes confirmed nothing.
      expect(Object.values(loadProfile(t.paths)?.answers ?? {})).toEqual(["no"]);
    });

    test("a job that is no longer waiting gives StaleAnswerError when a question was expected", async () => {
      const t = setup();
      const sent = await t.submit();
      await expect(answerQuestion(sent.id, "x", t.deps, { expectedQuestion: "Notice period?" })).rejects.toBeInstanceOf(
        StaleAnswerError,
      );
      // Without the option the old plain error is unchanged.
      const plain = await answerQuestion(sent.id, "x", t.deps).catch((err: unknown) => err);
      expect(plain).toBeInstanceOf(Error);
      expect(plain).not.toBeInstanceOf(StaleAnswerError);
    });
  });

  describe("expireJob", () => {
    const asking = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const daysAfter = (days: number): Date => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

    test("expires a waiting job: state expired, reason no_answer_7d, question cleared, hook told", async () => {
      const t = setup();
      t.ai.draftResult = asking;
      const waiting = await t.submit();
      expect(waiting.state).toBe("needs_input");
      const seen: string[] = [];
      t.deps.onStateChange = (job) => {
        seen.push(job.state);
      };

      const expired = await expireJob(waiting.id, t.deps, { staleBefore: daysAfter(1) });
      expect(expired).toMatchObject({ state: "expired", reason: "no_answer_7d", pendingQuestion: null, pendingData: null });
      expect(t.repo.get(waiting.id)).toMatchObject({ state: "expired", reason: "no_answer_7d" });
      expect(seen).toEqual(["expired"]);
    });

    test("an answer after expiry is refused and nothing is saved", async () => {
      const t = setup();
      t.ai.draftResult = asking;
      const waiting = await t.submit();
      await expireJob(waiting.id, t.deps, { staleBefore: daysAfter(1) });
      await expect(
        answerQuestion(waiting.id, "30 days", t.deps, { expectedQuestion: "What is your notice period?" }),
      ).rejects.toBeInstanceOf(StaleAnswerError);
      expect(loadProfile(t.paths)?.answers["what is your notice period?"]).toBeUndefined();
      expect(t.repo.get(waiting.id)?.state).toBe("expired");
    });

    test("does nothing to a job that is not waiting, or whose wait started after the cutoff", async () => {
      const t = setup();
      const sent = await t.submit();
      const seen: string[] = [];
      t.deps.onStateChange = (job) => {
        seen.push(job.state);
      };
      expect(await expireJob(sent.id, t.deps, { staleBefore: daysAfter(30) })).toBeNull();
      expect(t.repo.get(sent.id)?.state).toBe("sent");

      t.ai.draftResult = asking;
      t.ai.triageResult = baseTriage({ company: "Globex", role: "Node Developer", postText: "Globex post" });
      const fresh = await t.submit("Globex needs a Node developer. Mail hr@acme.com");
      expect(fresh.state).toBe("needs_input");
      seen.length = 0;
      // Cutoff in the past: the question was asked after it, so the job is not stale.
      expect(await expireJob(fresh.id, t.deps, { staleBefore: daysAfter(-1) })).toBeNull();
      expect(t.repo.get(fresh.id)).toMatchObject({ state: "needs_input", pendingQuestion: "What is your notice period?" });
      expect(seen).toEqual([]);
      expect(await expireJob(9999, t.deps, { staleBefore: daysAfter(1) })).toBeNull();
    });
  });

  test("daily cap reached leaves the job ready with reason daily_cap, retry sends once there is room", async () => {
    const t = setup({ settings: { dailyCaps: { ...DEFAULT_SETTINGS.dailyCaps, email: 1 } } });
    const first = await t.submit();
    expect(first.state).toBe("sent");

    const otherText = "Globex needs a Node developer. Mail jobs@globex.com";
    t.ai.triageResult = baseTriage({
      company: "Globex",
      role: "Node Developer",
      contactEmails: ["jobs@globex.com"],
      postText: otherText,
    });
    const capped = await t.submit(otherText);
    expect(capped.state).toBe("ready");
    expect(capped.reason).toBe("daily_cap");
    expect(t.sender.sent).toHaveLength(1);
    expect(t.ai.writeCalls).toBe(1);

    const stillCapped = await retryJob(capped.id, t.deps);
    expect(stillCapped.state).toBe("ready");
    expect(stillCapped.reason).toBe("daily_cap");

    t.settings.dailyCaps = { ...t.settings.dailyCaps, email: 5 };
    const retried = await retryJob(capped.id, t.deps);
    expect(retried.state).toBe("sent");
    expect(t.sender.sent.map((m) => m.to)).toEqual(["hr@acme.com", "jobs@globex.com"]);
  });

  test("smtp auth failure marks failed, does not count toward the cap, retryJob sends", async () => {
    const t = setup({ settings: { dailyCaps: { ...DEFAULT_SETTINGS.dailyCaps, email: 1 } } });
    const message = "Gmail rejected the login. Check the Gmail address and app password in settings.";
    t.sender.failWith = new EmailSendError("auth", message);
    const failed = await t.submit();

    expect(failed.state).toBe("failed");
    expect(failed.reason).toBe(message);
    const apps = t.repo.applicationsFor(failed.id);
    expect(apps).toHaveLength(1);
    expect(apps[0]?.status).toBe("failed");
    expect(apps[0]?.error).toBe(message);
    expect(t.repo.countSentToday("email", new Date())).toBe(0);

    t.sender.failWith = null;
    const retried = await retryJob(failed.id, t.deps);
    expect(retried.state).toBe("sent");
    expect(retried.reason).toBeNull();
    expect(t.sender.sent).toHaveLength(1);
    expect(t.repo.applicationsFor(failed.id).map((a) => a.status)).toEqual(["failed", "sent"]);
    expect(t.repo.countSentToday("email", new Date())).toBe(1);
  });

  test("retryJob refuses jobs that are not failed or waiting on the daily cap", async () => {
    const t = setup();
    const sent = await t.submit();
    await expect(retryJob(sent.id, t.deps)).rejects.toThrow();

    t.ai.draftResult = { subject: "S", body: "B", factsUsed: [], unknownQuestion: "Notice period?" };
    const text = "Initech wants a Vue developer. Mail hr@initech.com";
    t.ai.triageResult = baseTriage({
      company: "Initech",
      role: "Vue Developer",
      contactEmails: ["hr@initech.com"],
      postText: text,
    });
    const parked = await t.submit(text);
    expect(parked.state).toBe("needs_input");
    await expect(retryJob(parked.id, t.deps)).rejects.toThrow();
  });

  test("an AI refusal fails the job without recording an application", async () => {
    const t = setup();
    t.ai.draftResult = new AiRefusalError();
    const job = await t.submit();

    expect(job.state).toBe("failed");
    expect(job.reason).toBe("The AI model declined to process this request.");
    expect(t.repo.applicationsFor(job.id)).toHaveLength(0);
    expect(t.sender.sent).toHaveLength(0);
  });

  test("an unexpected error fails the job with a generic reason that never echoes the raw message", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = setup();
    t.ai.triageResult = new TypeError("boom sk-ant-secret-123 password=hunter2");
    const job = await t.submit();

    expect(job.state).toBe("failed");
    expect(job.reason).toBe("Unexpected error (TypeError). Check the server log.");
    expect(job.reason).not.toContain("secret");
    expect(JSON.stringify(logged.mock.calls)).not.toContain("secret");
    logged.mockRestore();
    expect(t.sender.sent).toHaveLength(0);
  });

  test("two unknown jobs with no company and no role are not treated as duplicates", async () => {
    const t = setup();
    const textA = "We are hiring. Email hr@acme.com";
    const textB = "Different opening entirely. Email hr@acme.com";
    t.ai.triageResult = baseTriage({ company: "", role: "", postText: textA });
    const a = await t.submit(textA);
    t.ai.triageResult = baseTriage({ company: " ", role: "!!", postText: textB });
    const b = await t.submit(textB);

    expect(a.dedupKey?.startsWith("post:")).toBe(true);
    expect(b.dedupKey?.startsWith("post:")).toBe(true);
    expect(a.dedupKey).not.toBe(b.dedupKey);
    expect(a.state).toBe("sent");
    expect(b.state).toBe("sent");

    t.ai.triageResult = baseTriage({ company: "", role: "", postText: `  ${textA.toUpperCase()}\n` });
    const again = await t.submit(`Re-shared: ${textA}`);
    expect(again.dedupKey).toBe(a.dedupKey);
    expect(again.state).toBe("dropped");
    expect(again.reason).toBe("duplicate");
  });

  test("an unknown resume id falls back to the first resume, a known one is honoured", async () => {
    const t = setup();
    t.ai.triageResult = baseTriage({ resumeId: "does-not-exist" });
    const fallback = await t.submit();
    expect(fallback.state).toBe("sent");
    expect(t.sender.sent[0]?.attachment.filename).toBe("cv.pdf");

    const secondId =
      addResume(t.paths, "Backend", "backend cv.pdf", new Uint8Array([9])).resumes[1]?.id ?? "";
    const text = "Globex needs a Node developer. Mail jobs@globex.com";
    t.ai.triageResult = baseTriage({
      company: "Globex",
      role: "Node Developer",
      contactEmails: ["jobs@globex.com"],
      postText: text,
      resumeId: secondId,
    });
    const chosen = await t.submit(text);
    expect(chosen.state).toBe("sent");
    expect(t.sender.sent[1]?.attachment.filename).toBe("backend cv.pdf");
    expect(t.sender.sent[1]?.attachment.path).toBe(resumePath(t.paths, secondId));
    const payload = JSON.parse(t.repo.applicationsFor(chosen.id)[0]?.payloadJson ?? "{}");
    expect(payload).toMatchObject({ resumeId: secondId, resumeLabel: "Backend" });
  });

  test("no resume at all parks the job, uploading one and answering resumes it without saving an answer", async () => {
    const t = setup({ withResume: false });
    const parked = await t.submit();

    expect(parked.state).toBe("needs_input");
    expect(parked.pendingQuestion).toBe(NO_RESUME_QUESTION);
    expect(NO_RESUME_QUESTION).toBe("Upload at least one resume");
    expect(t.ai.writeCalls).toBe(0);
    expect(t.sender.sent).toHaveLength(0);

    addResume(t.paths, "General", "cv.pdf", new Uint8Array([1]));
    const resumed = await answerQuestion(parked.id, "done", t.deps);

    expect(resumed.state).toBe("sent");
    expect(resumed.pendingQuestion).toBeNull();
    expect(loadProfile(t.paths)?.answers).toEqual({});
  });
});

describe("jobs found by auto search", () => {
  function searchListing(over: Partial<Listing> = {}): Listing {
    return {
      source: "himalayas",
      sourceLabel: "Himalayas",
      externalId: "h-1",
      url: "https://himalayas.app/jobs/h-1",
      applyUrl: "https://himalayas.app/jobs/h-1/apply",
      company: "Acme",
      title: "React Developer",
      location: null,
      remote: true,
      postedAt: null,
      text: POST,
      applyPolicy: "listing_only",
      ...over,
    };
  }

  function foundJob(t: ReturnType<typeof setup>, listing: Listing | null) {
    const job = t.repo.insertJob({ sourceKind: "url", sourceText: POST, sourceUrl: listing?.url ?? null, origin: "search" });
    const hits = { hitForJob: vi.fn((id: number) => (id === job.id && listing ? hitRow(listing, job.id) : null)) };
    return { job, hits };
  }

  function hitRow(listing: Listing, jobId: number): HitRow {
    return {
      id: 1,
      source: listing.source,
      externalId: listing.externalId,
      listing,
      dedupKey: "acme|react developer",
      status: "admitted",
      reason: null,
      jobId,
      foundAt: "2026-12-04T00:00:00.000Z",
      updatedAt: "2026-12-04T00:00:00.000Z",
    };
  }

  test("a listing_only job keeps only the listing's apply link and no email", async () => {
    const t = setup();
    t.ai.triageResult = baseTriage({ applyUrls: ["https://acme.example/careers/1"] });
    const { job, hits } = foundJob(t, searchListing());
    const done = await processJob(job.id, { kind: "text", text: POST, url: null }, { ...t.deps, searchHits: hits });

    const stored = JSON.parse(done.triageJson ?? "{}") as Triage;
    expect(stored.applyUrls).toEqual(["https://himalayas.app/jobs/h-1/apply"]);
    expect(stored.contactEmails).toEqual([]);
    expect(t.sender.sent).toHaveLength(0);
    expect(t.repo.applicationsFor(job.id).filter((a) => a.channel === "email")).toEqual([]);
  });

  test("a listing_only job without an apply link gets no apply path at all", async () => {
    const t = setup();
    const { job, hits } = foundJob(t, searchListing({ applyUrl: null }));
    const done = await processJob(job.id, { kind: "text", text: POST, url: null }, { ...t.deps, searchHits: hits });
    const stored = JSON.parse(done.triageJson ?? "{}") as Triage;
    expect(stored.applyUrls).toEqual([]);
    expect(stored.contactEmails).toEqual([]);
    expect(done.state).toBe("dropped");
    expect(done.reason).toBe("no_apply_path");
  });

  test("an 'any' policy job keeps the normal triage result", async () => {
    const t = setup();
    const { job, hits } = foundJob(t, searchListing({ applyPolicy: "any" }));
    const done = await processJob(job.id, { kind: "text", text: POST, url: null }, { ...t.deps, searchHits: hits });
    expect(done.state).toBe("sent");
    expect(t.sender.sent.map((m) => m.to)).toEqual(["hr@acme.com"]);
  });

  test("a found job whose triaged key matches any other job is dropped as duplicate before any channel", async () => {
    const t = setup();
    const other = t.repo.insertJob({ sourceKind: "text", sourceText: "an older copy", sourceUrl: null });
    t.repo.update(other.id, { dedupKey: "acme|react developer", state: "dropped", reason: "low_fit: x" });
    const { job, hits } = foundJob(t, searchListing({ applyPolicy: "any" }));
    const done = await processJob(job.id, { kind: "text", text: POST, url: null }, { ...t.deps, searchHits: hits });

    expect(done.state).toBe("dropped");
    expect(done.reason).toBe("duplicate");
    expect(done.dedupKey).toBe("acme|react developer");
    expect(t.ai.writeCalls).toBe(0);
    expect(t.repo.applicationsFor(job.id)).toEqual([]);
  });

  test("the search duplicate rule does not touch jobs the user shared", async () => {
    const t = setup();
    const other = t.repo.insertJob({ sourceKind: "text", sourceText: "an older copy", sourceUrl: null });
    t.repo.update(other.id, { dedupKey: "acme|react developer", state: "dropped", reason: "low_fit: x" });
    const done = await t.submit();
    expect(done.state).toBe("sent");
  });

  test("a found job runs normally when no search repo is wired", async () => {
    const t = setup();
    const { job } = foundJob(t, null);
    const done = await processJob(job.id, { kind: "text", text: POST, url: null }, t.deps);
    expect(done.state).toBe("sent");
  });
});

describe("failureReason for Claude Code errors", () => {
  test("failureReason maps the four Claude Code errors to their exact copy", () => {
    const resetAt = new Date(2026, 11, 10, 15, 30);
    expect(failureReason(new SubscriptionLimitError(resetAt))).toBe("Claude subscription limit reached. Retry after about 15:30.");
    expect(failureReason(new ClaudeCodeNotLoggedInError())).toBe(
      "Claude Code is not logged in on this computer. Run `claude` once and log in.",
    );
    expect(failureReason(new ClaudeCodeNotFoundError())).toBe(
      "Claude Code was not found. Install it, or set its path on the setup page.",
    );
    expect(failureReason(new ClaudeCodeError("timeout"))).toBe("Claude Code failed (timeout). Retry, or check the server log.");
    expect(failureReason(new ClaudeCodeError("bad-output"))).toBe(
      "Claude Code failed (bad-output). Retry, or check the server log.",
    );
  });

  test("failureReason shows the api-key login refusal and the rejected model plainly", () => {
    expect(failureReason(new ClaudeCodeLoginTypeError())).toBe(
      "Claude Code on this computer is logged in with an API key, not a subscription. Log in with your Claude account, or choose API keys on the setup page.",
    );
    expect(failureReason(new ClaudeCodeError("model"))).toBe(
      "Claude Code did not accept the model. Check the model names in the settings.",
    );
  });
});
