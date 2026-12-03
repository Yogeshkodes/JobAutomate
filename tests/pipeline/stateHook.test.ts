import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Ai, EmailDraft, FormAnswers, Triage } from "../../src/ai/types.js";
import { Vault } from "../../src/accounts/vault.js";
import type { EmailSender, OutgoingEmail } from "../../src/apply/emailSender.js";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo, type JobRow } from "../../src/db/jobs.js";
import type { JobInput } from "../../src/intake/intake.js";
import {
  RetryError,
  answerQuestion,
  channelMemosOf,
  markFormDone,
  processJob,
  retryFormOnce,
  retryJob,
  type PipelineDeps,
} from "../../src/pipeline/processJob.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { addResume, loadProfile } from "../../src/profile/store.js";

const POST = "Acme is hiring a React Developer. Send your CV to hr@acme.com.";

const tmpDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

class FakeAi implements Ai {
  draft: EmailDraft = { subject: "Application", body: "Hello, I would like to apply.", factsUsed: [], unknownQuestion: null };
  constructor(public triageResult: Triage) {}
  async triage(): Promise<Triage> {
    return this.triageResult;
  }
  async writeEmail(): Promise<EmailDraft> {
    return this.draft;
  }
  async answerFormFields(): Promise<FormAnswers> {
    return { answers: [] };
  }
}

class FakeSender implements EmailSender {
  sent: OutgoingEmail[] = [];
  async send(mail: OutgoingEmail): Promise<{ messageId: string }> {
    this.sent.push(mail);
    return { messageId: "<m@test>" };
  }
}

function triage(overrides: Partial<Triage> = {}): Triage {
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

function setup(opts: { settings?: Partial<Settings> } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-hook-"));
  tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  addResume(paths, "General", "cv.pdf", new Uint8Array([1, 2, 3]));
  const repo = new JobRepo(openDb(":memory:"));
  const ai = new FakeAi(triage());
  const settings: Settings = { ...DEFAULT_SETTINGS, practiceMode: false, ...opts.settings };
  const seen: JobRow[] = [];
  const hook = vi.fn<NonNullable<PipelineDeps["onStateChange"]>>(async (job) => {
    seen.push(job);
  });
  const openPage = vi.fn<PipelineDeps["openPage"]>(async () => {
    throw new Error("no browser in these tests");
  });
  const deps: PipelineDeps = {
    repo,
    ai,
    sender: new FakeSender(),
    paths,
    getProfile: (): Profile => loadProfile(paths) ?? emptyProfile(),
    getSettings: () => settings,
    now: () => new Date(),
    openPage,
    vault: new Vault(paths),
    mail: { fetchSince: async () => [] },
    getSecrets: () => null,
    onStateChange: hook,
  };
  const submit = (text = POST) => {
    const job = repo.insertJob({ sourceKind: "text", sourceText: text, sourceUrl: null });
    const input: JobInput = { kind: "text", text, url: null };
    return processJob(job.id, input, deps);
  };
  return { repo, ai, deps, hook, seen, submit, settings, openPage };
}

/** A job the form channel handed over (needs_user), built straight in the repo. */
function handedOver(t: ReturnType<typeof setup>, applyUrls: string[]): JobRow {
  const job = t.repo.insertJob({ sourceKind: "text", sourceText: POST, sourceUrl: null });
  return t.repo.update(job.id, {
    triageJson: JSON.stringify(triage({ contactEmails: [], applyUrls })),
    dedupKey: "acme|react developer",
    state: "needs_user",
    reason: "form: captcha",
    pendingData: JSON.stringify({ kind: "channels", channels: { form: { state: "needs_user", reason: "captcha" } } }),
  });
}

describe("onStateChange hook", () => {
  test("processJob calls the hook once with the stored final row", async () => {
    const t = setup();
    const done = await t.submit();
    expect(done.state).toBe("sent");
    expect(t.hook).toHaveBeenCalledTimes(1);
    expect(t.seen[0]).toEqual(t.repo.get(done.id));
  });

  test("answerQuestion, retryJob and markFormDone each call the hook after their run", async () => {
    const t = setup();
    t.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const parked = await t.submit();
    expect(parked.state).toBe("needs_input");
    t.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: null };
    const answered = await answerQuestion(parked.id, "30 days", t.deps);
    expect(answered.state).toBe("sent");
    expect(t.seen.map((j) => j.state)).toEqual(["needs_input", "sent"]);

    const capped = t.repo.update(answered.id, { state: "ready", reason: "daily_cap" });
    await retryJob(capped.id, t.deps);
    expect(t.hook).toHaveBeenCalledTimes(3);

    const over = handedOver(t, ["https://jobs.example.com/apply/1"]);
    const marked = await markFormDone(over.id, t.deps);
    expect(marked.state).toBe("sent");
    expect(t.hook).toHaveBeenCalledTimes(4);
    expect(t.seen.at(-1)?.id).toBe(over.id);
  });

  test("the hook runs after the pipeline queue is released, so it may start another run", async () => {
    const t = setup();
    let inner: JobRow | null = null;
    t.hook.mockImplementationOnce(async () => {
      // Inside the exclusive section this would wait on itself forever.
      inner = await t.submit("Beta Corp is hiring a Go Developer. Mail jobs@beta.io.");
    });
    t.ai.triageResult = triage();
    const outer = await t.submit();
    expect(outer.state).toBe("sent");
    expect(inner).not.toBeNull();
  });

  test("a failing hook is logged by error class only and never changes the run's result", async () => {
    const t = setup();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    t.hook.mockImplementationOnce(async () => {
      throw new TypeError("token 123456:SECRET leaked in a message");
    });
    const done = await t.submit();
    expect(done.state).toBe("sent");
    expect(t.repo.get(done.id)?.state).toBe("sent");
    const logged = errors.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("TypeError");
    expect(logged).not.toContain("SECRET");
  });

  test("a hook that throws synchronously is caught too", async () => {
    const t = setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    t.deps.onStateChange = () => {
      throw new Error("boom");
    };
    await expect(t.submit()).resolves.toMatchObject({ state: "sent" });
  });

  test("a run that is refused (RetryError) does not call the hook", async () => {
    const t = setup();
    const done = await t.submit();
    t.hook.mockClear();
    await expect(retryFormOnce(done.id, t.deps)).rejects.toBeInstanceOf(RetryError);
    await expect(markFormDone(done.id, t.deps)).rejects.toBeInstanceOf(RetryError);
    expect(t.hook).not.toHaveBeenCalled();
  });

  test("without a hook the pipeline works as before", async () => {
    const t = setup();
    delete t.deps.onStateChange;
    await expect(t.submit()).resolves.toMatchObject({ state: "sent" });
  });
});

describe("markFormDone", () => {
  test("records the form target from the job's own apply link", async () => {
    const t = setup();
    const job = handedOver(t, ["https://Jobs.Example.com/Apply/1?ref=x#top"]);
    const marked = await markFormDone(job.id, t.deps);
    expect(marked.state).toBe("sent");
    const form = t.repo.applicationsFor(job.id).filter((a) => a.channel === "form");
    expect(form).toHaveLength(1);
    expect(form[0]?.target).toBe("https://jobs.example.com/apply/1");
    expect(channelMemosOf(marked).form).toEqual({ state: "sent", reason: "done_by_user" });
  });

  test("a job with no usable apply link is recorded as manual", async () => {
    const t = setup();
    const job = handedOver(t, ["https://www.linkedin.com/jobs/view/1"]);
    await markFormDone(job.id, t.deps);
    expect(t.repo.applicationsFor(job.id)[0]?.target).toBe("manual");
  });
});

describe("channelMemosOf", () => {
  test("reads the channel memo of a job and is empty for rows without one", () => {
    const t = setup();
    const job = handedOver(t, []);
    expect(channelMemosOf(job)).toEqual({ form: { state: "needs_user", reason: "captcha" } });
    expect(channelMemosOf({ ...job, pendingData: null })).toEqual({});
    expect(channelMemosOf({ ...job, pendingData: "not json" })).toEqual({});
  });
});
