import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { Vault } from "../../src/accounts/vault.js";
import type { MailSource, VerificationMail } from "../../src/accounts/verification.js";
import type { Ai, EmailDraft, FormAnswers, Triage } from "../../src/ai/types.js";
import { EmailSendError, type EmailSender, type OutgoingEmail } from "../../src/apply/emailSender.js";
import { launchTestBrowser } from "../../src/browser/browser.js";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import type { Secrets } from "../../src/config/secrets.js";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo, type JobRow } from "../../src/db/jobs.js";
import type { FieldDescriptor } from "../../src/forms/fields.js";
import type { JobInput } from "../../src/intake/intake.js";
import { applyViaForm, formRetriesAfterUnconfirmed } from "../../src/pipeline/applyForm.js";
import {
  answerQuestion,
  canRetryFormOnce,
  pendingKindOf,
  recoverInterruptedSubmits,
  processJob,
  retryFormOnce,
  retryJob,
  retryKind,
  RetryError,
  type PipelineDeps,
} from "../../src/pipeline/processJob.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { addResume, loadProfile, saveAnswer, saveProfile } from "../../src/profile/store.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

const HOST = "127.0.0.1";
const GMAIL = "me@example.com";
const SAVED_PASSWORD = "Saved-Pa55word-for-tests!";
const CODE = "482913";

const secrets: Secrets = {
  anthropicApiKey: "sk-ant-test-key",
  gmailAddress: GMAIL,
  gmailAppPassword: "gmail-app-password-x",
};

const PROFILE: Profile = {
  ...emptyProfile(),
  fullName: "Asha Rao",
  email: "asha@example.com",
  phone: "+91 98765 43210",
  location: "Pune",
};

const sitesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "sites");

class FakeAi implements Ai {
  triageResult: Triage;
  draft: EmailDraft = {
    subject: "Application for Software Engineer",
    body: "Hello, I would like to apply for the Software Engineer role.",
    factsUsed: [],
    unknownQuestion: null,
  };
  /** What the model says for the fields it is asked about; "unknown" for all by default. */
  formAnswers: (fields: FieldDescriptor[]) => FormAnswers = (fields) => ({
    answers: fields.map((f) => ({ id: f.id, value: "", source: "unknown" as const })),
  });
  fieldCalls: FieldDescriptor[][] = [];

  constructor(triage: Triage) {
    this.triageResult = triage;
  }

  async triage(): Promise<Triage> {
    return this.triageResult;
  }

  async writeEmail(): Promise<EmailDraft> {
    return this.draft;
  }

  async answerFormFields(fields: FieldDescriptor[]): Promise<FormAnswers> {
    this.fieldCalls.push(fields);
    return this.formAnswers(fields);
  }
}

class FakeSender implements EmailSender {
  sent: OutgoingEmail[] = [];
  /** While true every send fails the way an SMTP outage does. */
  failing = false;
  async send(mail: OutgoingEmail): Promise<{ messageId: string }> {
    if (this.failing) throw new EmailSendError("network", "Could not reach Gmail.");
    this.sent.push(mail);
    return { messageId: `<msg-${this.sent.length}@test>` };
  }
}

class FakeMail implements MailSource {
  withCode = false;
  polls = 0;
  async fetchSince(): Promise<VerificationMail[]> {
    this.polls += 1;
    if (!this.withCode) return [];
    return [
      {
        from: "Acme Careers <no-reply@myworkday.com>",
        subject: "Verify your account",
        text: `Your verification code is ${CODE}.`,
        html: null,
        date: new Date(),
      },
    ];
  }
}

function triageFor(applyUrls: string[], overrides: Partial<Triage> = {}): Triage {
  return {
    company: "Acme",
    role: "Software Engineer",
    location: "Pune",
    isRemote: false,
    contactEmails: [],
    applyUrls,
    requirements: ["TypeScript"],
    fitScore: 90,
    fitReason: "Strong match",
    resumeId: null,
    postText: "Acme is hiring a Software Engineer.",
    ...overrides,
  };
}

// A site that needs a login: before the sign-in (or verification) POST reached the fixture server
// the address serves the wall page, afterwards the application form. The fixture server has no
// sessions, so the test plays that part with a route on the page.
const GATED: Record<string, { wall: string; signedInAfter: string }> = {
  "/gated/login": { wall: "account-login.html", signedInAfter: "/account-login.html" },
  "/gated/register": { wall: "account-register.html", signedInAfter: "/account-verify.html" },
  "/gated/register-extra": { wall: "account-register-extra.html", signedInAfter: "/account-verify.html" },
};

describe("form channel", () => {
  let server: FixtureServer;
  let browser: Awaited<ReturnType<typeof launchTestBrowser>>;
  const tmpDirs: string[] = [];
  let consoleSpies: ReturnType<typeof vi.spyOn>[];

  beforeAll(async () => {
    server = await startFixtureServer();
    browser = await launchTestBrowser();
  });

  afterAll(async () => {
    await browser.close();
    await server.close();
  });

  beforeEach(() => {
    server.submissions.length = 0;
    consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  const postsTo = (sitePath: string) => server.submissions.filter((s) => s.path === sitePath);

  function setup(opts: { settings?: Partial<Settings>; lateWrite?: boolean } = {}) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-form-channel-"));
    tmpDirs.push(dataDir);
    const paths: Paths = resolvePaths(dataDir);
    saveProfile(paths, PROFILE);
    addResume(paths, "General", "cv.pdf", new Uint8Array([37, 80, 68, 70]));
    const repo = new JobRepo(openDb(":memory:"));
    const ai = new FakeAi(triageFor([]));
    const sender = new FakeSender();
    const mail = new FakeMail();
    const vault = new Vault(paths);
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      practiceMode: false,
      allowAccountCreation: true,
      ...opts.settings,
    };
    const pages = { opened: 0, closed: 0, lateWrites: [] as string[] };

    const openPage = async (): Promise<{ page: Page; close(): Promise<void> }> => {
      const page = await browser.context.newPage();
      pages.opened += 1;
      await page.route("**/gated/**", async (route) => {
        const gate = GATED[new URL(route.request().url()).pathname];
        if (!gate) return route.fallback();
        const signedIn = server.submissions.some((s) => s.path === gate.signedInAfter);
        const file = signedIn ? "account-form.html" : gate.wall;
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: fs.readFileSync(path.join(sitesDir, file), "utf8"),
        });
      });
      return {
        page,
        close: async () => {
          if (opts.lateWrite) {
            // A page script (autosave, analytics) that posts after the form was filled.
            const result = await page.evaluate(
              `fetch("/simple-form.html", { method: "POST", body: "late=1" }).then(() => "sent", () => "blocked")`,
            );
            pages.lateWrites.push(String(result));
          }
          await page.close();
          pages.closed += 1;
        },
      };
    };

    const deps: PipelineDeps = {
      repo,
      ai,
      sender,
      paths,
      getProfile: (): Profile => loadProfile(paths) ?? emptyProfile(),
      getSettings: () => settings,
      now: () => new Date(),
      openPage,
      vault,
      mail,
      getSecrets: () => secrets,
      formTimings: { settleTimeoutMs: 1_500, verification: { timeoutMs: 100, pollMs: 10 } },
    };

    async function submit(triage: Triage, text = `${triage.company} is hiring a ${triage.role}.`): Promise<JobRow> {
      ai.triageResult = triage;
      const job = repo.insertJob({ sourceKind: "text", sourceText: text, sourceUrl: null });
      const input: JobInput = { kind: "text", text, url: null };
      return processJob(job.id, input, deps);
    }

    const formApps = (jobId: number) => repo.applicationsFor(jobId).filter((a) => a.channel === "form");

    return { paths, repo, ai, sender, mail, vault, settings, pages, deps, submit, formApps };
  }

  /** Nothing stored, logged or sent to the model may carry the password. */
  function expectNoLeak(t: ReturnType<typeof setup>, password: string, jobId: number): void {
    const haystack = JSON.stringify([
      t.repo.get(jobId),
      t.repo.applicationsFor(jobId),
      t.ai.fieldCalls,
      consoleSpies.map((spy) => spy.mock.calls),
    ]);
    expect(haystack).not.toContain(password);
  }

  describe("filling and submitting", () => {
    test("practice mode fills the form, records it as practised and sends nothing", async () => {
      const t = setup({ settings: { practiceMode: true } });
      const job = await t.submit(triageFor([server.url("/simple-form.html")]));

      expect(job.state).toBe("practiced");
      expect(job.reason).toBeNull();
      expect(server.submissions).toHaveLength(0);
      const apps = t.formApps(job.id);
      expect(apps).toHaveLength(1);
      expect(apps[0]?.status).toBe("practiced");
      expect(apps[0]?.target).toBe(server.url("/simple-form.html").toLowerCase());
      const payload = JSON.parse(apps[0]?.payloadJson ?? "{}") as {
        url: string;
        fills: { label: string; value: string }[];
        resumeLabel: string;
        screenshotPath: string;
        outcome: string;
      };
      expect(payload.url).toBe(server.url("/simple-form.html"));
      expect(payload.fills).toEqual(
        expect.arrayContaining([
          { label: "Full name", value: "Asha Rao" },
          { label: "Email", value: "asha@example.com" },
        ]),
      );
      expect(payload.resumeLabel).toBe("General");
      expect(payload.outcome).toBe("practiced");
      expect(payload.screenshotPath.startsWith(t.paths.screenshotsDir)).toBe(true);
      expect(fs.existsSync(payload.screenshotPath)).toBe(true);
      expect(t.repo.countSentToday("form", new Date())).toBe(0);
      expect(t.pages).toMatchObject({ opened: 1, closed: 1 });
    });

    test("in practice mode nothing the page posts after filling gets out before the page is closed", async () => {
      const t = setup({ settings: { practiceMode: true }, lateWrite: true });
      const job = await t.submit(triageFor([server.url("/simple-form.html")]));

      expect(job.state).toBe("practiced");
      expect(t.pages.lateWrites).toEqual(["blocked"]);
      expect(server.submissions).toHaveLength(0);
    });

    test("real mode submits the form once and records it as sent", async () => {
      const t = setup();
      const job = await t.submit(triageFor([server.url("/simple-form.html")]));

      expect(job.state).toBe("sent");
      expect(job.reason).toBeNull();
      const posts = postsTo("/simple-form.html");
      expect(posts).toHaveLength(1);
      expect(posts[0]?.fields).toMatchObject({ name: "Asha Rao", email: "asha@example.com" });
      expect(posts[0]?.files).toEqual(["cv.pdf"]);
      expect(t.formApps(job.id).map((a) => a.status)).toEqual(["sent"]);
      expect(t.repo.countSentToday("form", new Date())).toBe(1);
      expect(t.pages).toMatchObject({ opened: 1, closed: 1 });
    });

    test("the same job again posts nothing new", async () => {
      const t = setup();
      const triage = triageFor([server.url("/simple-form.html")]);
      const job = await t.submit(triage);
      expect(job.state).toBe("sent");

      // Same apply address with a query string and different case: same target.
      const again = await applyViaForm(
        t.repo.get(job.id) as JobRow,
        { ...triage, applyUrls: [`${server.url("/Simple-Form.html")}?ref=feed`] },
        t.deps,
      );
      expect(again).toMatchObject({ state: "sent" });
      expect(postsTo("/simple-form.html")).toHaveLength(1);

      // A reworded post for the same company and role is a duplicate.
      const twin = await t.submit(triage, "Acme (again!) wants a Software Engineer.");
      expect(twin.state).toBe("dropped");
      expect(twin.reason).toBe("duplicate");
      expect(postsTo("/simple-form.html")).toHaveLength(1);
      expect(t.pages.opened).toBe(1);
    });

    test("a job already sent is not sent again through a different apply address (I3)", async () => {
      const t = setup();
      const triage = triageFor([server.url("/simple-form.html")]);
      const job = await t.submit(triage);
      expect(job.state).toBe("sent");

      const again = await applyViaForm(t.repo.get(job.id) as JobRow, { ...triage, applyUrls: [server.url("/rich-form.html")] }, t.deps);
      expect(again).toMatchObject({ state: "sent" });
      expect(postsTo("/rich-form.html")).toHaveLength(0);
      expect(t.pages.opened).toBe(1);
      // The stored target is still the address that was used.
      expect(t.formApps(job.id).map((a) => a.target)).toEqual([server.url("/simple-form.html").toLowerCase()]);
    });

    test("a CAPTCHA page leaves the job to the user and fills nothing", async () => {
      const t = setup();
      const job = await t.submit(triageFor([server.url("/captcha-form.html")]));

      expect(job.state).toBe("needs_user");
      expect(job.reason).toBe("form: captcha");
      expect(server.submissions).toHaveLength(0);
      expect(t.formApps(job.id)).toHaveLength(0);
      expect(t.pages).toMatchObject({ opened: 1, closed: 1 });
    });

    test("validation errors after the submit leave the job to the user", async () => {
      const t = setup();
      const job = await t.submit(triageFor([server.url("/validation-error.html")]));

      expect(job.state).toBe("needs_user");
      expect(job.reason).toBe("form: validation_error");
      const apps = t.formApps(job.id);
      expect(apps.map((a) => a.status)).toEqual(["failed"]);
      expect(t.repo.countSentToday("form", new Date())).toBe(0);
    });

    test("an unknown required field asks the user; the answers are saved and the form is submitted", async () => {
      const t = setup();
      const job = await t.submit(triageFor([server.url("/markers-form.html")]));

      expect(job.state).toBe("needs_input");
      expect(job.pendingQuestion).toMatch(/notice period/i);
      expect(pendingKindOf(job)).toBeNull();
      expect(server.submissions).toHaveLength(0);
      expect(t.formApps(job.id)).toHaveLength(0);

      const second = await answerQuestion(job.id, "30 days", t.deps);
      expect(second.state).toBe("needs_input");
      expect(second.pendingQuestion).toMatch(/relocation/i);
      expect(server.submissions).toHaveLength(0);

      const done = await answerQuestion(job.id, "Yes", t.deps);
      expect(done.state).toBe("sent");
      expect(done.pendingQuestion).toBeNull();
      const posts = postsTo("/markers-form.html");
      expect(posts).toHaveLength(1);
      expect(posts[0]?.fields).toMatchObject({ notice: "30 days", relocate: "yes", fullname: "Asha Rao" });
      const answers = loadProfile(t.paths)?.answers ?? {};
      expect(Object.values(answers)).toEqual(expect.arrayContaining(["30 days", "Yes"]));
      expect(t.pages).toMatchObject({ opened: 3, closed: 3 });
    });

    test("an email and a form in the same post both get used and the job is sent", async () => {
      const t = setup();
      const job = await t.submit(
        triageFor([server.url("/simple-form.html")], {
          contactEmails: ["hr@acme.com"],
          postText: "Acme is hiring a Software Engineer. Mail hr@acme.com or apply on our site.",
        }),
        "Acme is hiring a Software Engineer. Mail hr@acme.com or apply on our site.",
      );

      expect(job.state).toBe("sent");
      expect(job.reason).toBeNull();
      expect(t.sender.sent.map((m) => m.to)).toEqual(["hr@acme.com"]);
      expect(postsTo("/simple-form.html")).toHaveLength(1);
      expect(t.repo.applicationsFor(job.id).map((a) => [a.channel, a.status])).toEqual([
        ["email", "sent"],
        ["form", "sent"],
      ]);
    });

    test("reasons from both channels are kept, and the higher state wins", async () => {
      const t = setup();
      const text = "Acme is hiring a Software Engineer. Mail hr@acme.com or apply on our site.";
      const job = await t.submit(
        triageFor([server.url("/captcha-form.html")], { contactEmails: ["hr@acme.com"], postText: text }),
        text,
      );

      expect(job.state).toBe("needs_user");
      expect(job.reason).toBe("form: captcha");
      expect(t.sender.sent).toHaveLength(1);
    });

    test("with the form daily cap reached the job waits as ready/daily_cap and no page is opened", async () => {
      const t = setup({ settings: { dailyCaps: { ...DEFAULT_SETTINGS.dailyCaps, form: 0 } } });
      const job = await t.submit(triageFor([server.url("/simple-form.html")]));

      expect(job.state).toBe("ready");
      expect(job.reason).toBe("daily_cap");
      expect(t.pages.opened).toBe(0);
      expect(retryKind(job, false)).toBe("retry");

      t.settings.dailyCaps = { ...t.settings.dailyCaps, form: 5 };
      const retried = await retryJob(job.id, t.deps);
      expect(retried.state).toBe("sent");
      expect(postsTo("/simple-form.html")).toHaveLength(1);
    });

    test("practice runs ignore the form daily cap", async () => {
      const t = setup({ settings: { practiceMode: true, dailyCaps: { ...DEFAULT_SETTINGS.dailyCaps, form: 0 } } });
      const job = await t.submit(triageFor([server.url("/simple-form.html")]));
      expect(job.state).toBe("practiced");
    });

    test("a LinkedIn apply link is skipped and never opened", async () => {
      const t = setup();
      const job = await t.submit(triageFor(["https://www.linkedin.com/jobs/view/123", "https://lnkd.in/abc"]));

      expect(job.state).toBe("dropped");
      expect(job.reason).toContain("form: no_form_url");
      expect(t.pages.opened).toBe(0);

      const text = "Acme is hiring a Software Engineer. Mail hr@acme.com.";
      const withEmail = await t.submit(
        triageFor(["https://www.linkedin.com/jobs/view/123"], {
          company: "Globex",
          contactEmails: ["hr@acme.com"],
          postText: text,
        }),
        text,
      );
      expect(withEmail.state).toBe("sent");
      expect(withEmail.reason).toBeNull();
      expect(t.pages.opened).toBe(0);
    });

    test("a practised form is sent for real once practice mode is off", async () => {
      const t = setup({ settings: { practiceMode: true } });
      const job = await t.submit(triageFor([server.url("/simple-form.html")]));
      expect(job.state).toBe("practiced");

      t.settings.practiceMode = false;
      expect(retryKind(t.repo.get(job.id) as JobRow, false)).toBe("send_for_real");
      const real = await retryJob(job.id, t.deps);
      expect(real.state).toBe("sent");
      expect(postsTo("/simple-form.html")).toHaveLength(1);
      expect(t.formApps(job.id).map((a) => a.status)).toEqual(["practiced", "sent"]);
    });

    test("a page that cannot be opened fails the form channel with a plain reason", async () => {
      const t = setup();
      t.deps.openPage = async () => {
        throw new Error("browser crashed with secret detail");
      };
      const job = await t.submit(triageFor([server.url("/simple-form.html")]));

      expect(job.state).toBe("failed");
      expect(job.reason).toBe("form: browser_unavailable");
      expect(JSON.stringify(consoleSpies.map((s) => s.mock.calls))).not.toContain("secret detail");
    });
  });

  describe("fact check on generated answers", () => {
    const claim = (fields: FieldDescriptor[]): FormAnswers => ({
      answers: fields.map((f) =>
        /nickname/i.test(f.label)
          ? { id: f.id, value: "I have 7 years of TypeScript experience.", source: "generated" as const }
          : { id: f.id, value: "", source: "unknown" as const },
      ),
    });

    // The other required questions of the form are already answered, so only the claim is open.
    function setupAnswered() {
      const t = setup();
      saveAnswer(t.paths, "Notice period", "30 days");
      saveAnswer(t.paths, "Relocation", "Yes");
      return t;
    }

    test("an unsupported claim asks for confirmation; yes lets the form go", async () => {
      const t = setupAnswered();
      t.ai.formAnswers = claim;
      const job = await t.submit(triageFor([server.url("/markers-form.html")]));

      expect(job.state).toBe("needs_input");
      expect(pendingKindOf(job)).toBe("fact_check");
      expect(job.pendingQuestion).toContain("7");
      expect(server.submissions).toHaveLength(0);

      const done = await answerQuestion(job.id, "yes", t.deps);
      expect(done.state).toBe("sent");
      const posts = postsTo("/markers-form.html");
      expect(posts).toHaveLength(1);
      expect(posts[0]?.fields["nickname"]).toBe("I have 7 years of TypeScript experience.");
    });

    test("a form that keeps failing the fact check stops after three rounds", async () => {
      const t = setupAnswered();
      t.ai.formAnswers = claim;
      const job = await t.submit(triageFor([server.url("/markers-form.html")]));
      expect(job.state).toBe("needs_input");

      const round2 = await answerQuestion(job.id, "no, that is wrong", t.deps);
      expect(round2.state).toBe("needs_input");
      const round3 = await answerQuestion(job.id, "no", t.deps);
      expect(round3.state).toBe("failed");
      expect(round3.reason).toBe("form: fact_check_unresolved");
      expect(retryKind(round3, false)).toBeNull();
      expect(server.submissions).toHaveLength(0);

      const calls = t.ai.fieldCalls.length;
      await expect(retryJob(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
      expect(t.ai.fieldCalls).toHaveLength(calls);
    });
  });

  describe("unconfirmed submits", () => {
    test("are failed, never retried by themselves, and can be retried by hand once", async () => {
      const t = setup();
      const job = await t.submit(triageFor([server.url("/no-confirmation.html")]));

      expect(job.state).toBe("failed");
      expect(job.reason).toBe("form: unconfirmed_submit");
      expect(t.formApps(job.id).map((a) => a.status)).toEqual(["failed"]);
      expect(t.repo.countSentToday("form", new Date())).toBe(0);
      expect(postsTo("/no-confirmation.html")).toHaveLength(1);

      // Running the channel again without the user's go-ahead opens nothing and posts nothing.
      const opened = t.pages.opened;
      const auto = await applyViaForm(t.repo.get(job.id) as JobRow, triageFor([server.url("/no-confirmation.html")]), t.deps);
      expect(auto).toEqual({ state: "failed", reason: "unconfirmed_submit" });
      expect(t.pages.opened).toBe(opened);
      expect(postsTo("/no-confirmation.html")).toHaveLength(1);

      // The general Retry never re-runs the form: it is not offered, and refuses if called.
      expect(retryKind(t.repo.get(job.id) as JobRow, false)).toBeNull();
      await expect(retryJob(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
      expect(t.pages.opened).toBe(opened);
      expect(postsTo("/no-confirmation.html")).toHaveLength(1);

      // One retry by hand, through the form's own button.
      const retried = await retryFormOnce(job.id, t.deps);
      expect(retried.state).toBe("failed");
      expect(retried.reason).toBe("form: unconfirmed_submit");
      expect(postsTo("/no-confirmation.html")).toHaveLength(2);

      // No second one, by either path.
      expect(retryKind(retried, false)).toBeNull();
      await expect(retryFormOnce(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
      await expect(retryJob(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
      expect(postsTo("/no-confirmation.html")).toHaveLength(2);
    });

    test("practice mode does not spend the one real form retry (M1)", async () => {
      const t = setup();
      const job = await t.submit(triageFor([server.url("/no-confirmation.html")]));
      expect(job.reason).toBe("form: unconfirmed_submit");
      const opened = t.pages.opened;

      t.settings.practiceMode = true;
      expect(canRetryFormOnce(t.repo.get(job.id) as JobRow, t.repo.applicationsFor(job.id), true)).toBe(false);
      await expect(retryFormOnce(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
      expect(t.pages.opened).toBe(opened);

      t.settings.practiceMode = false;
      expect(canRetryFormOnce(t.repo.get(job.id) as JobRow, t.repo.applicationsFor(job.id), false)).toBe(true);
      await retryFormOnce(job.id, t.deps);
      expect(postsTo("/no-confirmation.html")).toHaveLength(2);
      await expect(retryFormOnce(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
    });

    test("a practised row after an unconfirmed submit is not counted as the real retry (M1)", () => {
      const row = (status: "failed" | "practiced", outcome: string, id: number) => ({
        id,
        jobId: 1,
        channel: "form" as const,
        target: "t",
        status,
        payloadJson: JSON.stringify({ outcome }),
        error: null,
        createdAt: "",
      });
      expect(formRetriesAfterUnconfirmed([row("failed", "unconfirmed", 1), row("practiced", "practiced", 2)])).toBe(0);
      expect(
        formRetriesAfterUnconfirmed([row("failed", "unconfirmed", 1), row("practiced", "practiced", 2), row("failed", "unconfirmed", 3)]),
      ).toBe(1);
    });

    test("a real-mode Next that saved step one and then broke is unconfirmed: one form retry, then none", async () => {
      const t = setup();
      const site = "/next-posts-then-breaks.html";
      const job = await t.submit(triageFor([server.url(site)]));

      expect(job.state).toBe("failed");
      expect(job.reason).toBe("form: unconfirmed_submit");
      expect(postsTo(site)).toHaveLength(1);
      expect(retryKind(job, false)).toBeNull();
      await expect(retryJob(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
      expect(postsTo(site)).toHaveLength(1);

      await retryFormOnce(job.id, t.deps);
      expect(postsTo(site)).toHaveLength(2);
      await expect(retryFormOnce(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
      expect(postsTo(site)).toHaveLength(2);
    });

    test("the same post pasted again as a new job never submits the form again", async () => {
      const t = setup();
      const first = await t.submit(triageFor([server.url("/no-confirmation.html")]));
      expect(first.reason).toBe("form: unconfirmed_submit");
      expect(postsTo("/no-confirmation.html")).toHaveLength(1);
      const opened = t.pages.opened;

      // Same company and role, other wording, apply link with another case and a query string.
      const again = await t.submit(
        triageFor([`${server.url("/NO-confirmation.html")}?utm_source=feed`]),
        "Acme wants a Software Engineer, apply via the careers page.",
      );
      expect(again.state).toBe("dropped");
      expect(again.reason).toContain("form: duplicate");
      expect(t.pages.opened).toBe(opened);
      expect(postsTo("/no-confirmation.html")).toHaveLength(1);
      expect(t.formApps(again.id)).toHaveLength(0);

      // Practice mode does not touch it either.
      t.settings.practiceMode = true;
      const practised = await t.submit(triageFor([server.url("/no-confirmation.html")]), "Acme: Software Engineer opening.");
      expect(practised.state).toBe("dropped");
      expect(t.pages.opened).toBe(opened);

      // The one manual retry still belongs to the first job.
      t.settings.practiceMode = false;
      await retryFormOnce(first.id, t.deps);
      expect(postsTo("/no-confirmation.html")).toHaveLength(2);
    });

    test("an unconfirmed form blocks the same role at a different apply address (I3)", async () => {
      const t = setup();
      const first = await t.submit(triageFor([server.url("/no-confirmation.html")]));
      expect(first.reason).toBe("form: unconfirmed_submit");
      const opened = t.pages.opened;

      const again = await t.submit(triageFor([server.url("/simple-form.html")]), "Acme is hiring: Software Engineer (new link).");
      expect(again.state).toBe("dropped");
      expect(again.reason).toContain("form: duplicate");
      expect(postsTo("/simple-form.html")).toHaveLength(0);
      expect(t.pages.opened).toBe(opened);
    });

    test("the general Retry after an email failure resends only the email, never the unconfirmed form", async () => {
      const t = setup();
      const text = "Acme is hiring a Software Engineer. Mail hr@acme.com or apply on our site.";
      t.sender.failing = true;
      const job = await t.submit(
        triageFor([server.url("/no-confirmation.html")], { contactEmails: ["hr@acme.com"], postText: text }),
        text,
      );
      expect(job.state).toBe("failed");
      expect(job.reason).toBe("email: Could not reach Gmail.; form: unconfirmed_submit");
      expect(postsTo("/no-confirmation.html")).toHaveLength(1);
      expect(retryKind(job, false)).toBe("retry");

      t.sender.failing = false;
      const retried = await retryJob(job.id, t.deps);
      expect(t.sender.sent).toHaveLength(1);
      expect(t.pages.opened).toBe(1);
      expect(postsTo("/no-confirmation.html")).toHaveLength(1);
      expect(retried.state).toBe("failed");
      expect(retried.reason).toBe("form: unconfirmed_submit");

      // Only the form's own button is left, and it works once.
      expect(retryKind(retried, false)).toBeNull();
      const formRetried = await retryFormOnce(job.id, t.deps);
      expect(postsTo("/no-confirmation.html")).toHaveLength(2);
      expect(t.sender.sent).toHaveLength(1);
      expect(formRetried.reason).toBe("form: unconfirmed_submit");
      await expect(retryFormOnce(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
    });

    test("answering the email channel's question does not re-run an unconfirmed form", async () => {
      const t = setup();
      t.ai.draft = { subject: "S", body: "B", factsUsed: [], unknownQuestion: "What is your notice period?" };
      const text = "Acme is hiring a Software Engineer. Mail hr@acme.com or apply on our site.";
      const job = await t.submit(
        triageFor([server.url("/no-confirmation.html")], { contactEmails: ["hr@acme.com"], postText: text }),
        text,
      );
      expect(job.state).toBe("needs_input");
      expect(job.reason).toBe("form: unconfirmed_submit");
      expect(postsTo("/no-confirmation.html")).toHaveLength(1);

      t.ai.draft = { subject: "S", body: "Hello", factsUsed: [], unknownQuestion: null };
      const answered = await answerQuestion(job.id, "30 days", t.deps);
      expect(answered.state).toBe("failed");
      expect(answered.reason).toBe("form: unconfirmed_submit");
      expect(t.sender.sent).toHaveLength(1);
      expect(postsTo("/no-confirmation.html")).toHaveLength(1);
      expect(t.pages.opened).toBe(1);
    });
  });

  describe("login and registration walls", () => {
    test("a saved login is used and the form behind it is submitted", async () => {
      const t = setup();
      t.vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      const job = await t.submit(triageFor([server.url("/gated/login")]));

      expect(job.state).toBe("sent");
      expect(postsTo("/account-login.html")).toHaveLength(1);
      expect(postsTo("/account-form.html")).toHaveLength(1);
      expect(postsTo("/account-form.html")[0]?.fields).toMatchObject({ full_name: "Asha Rao" });
      expectNoLeak(t, SAVED_PASSWORD, job.id);
    });

    test("registers, confirms the mailed code, stores the login and submits the form", async () => {
      const t = setup();
      t.mail.withCode = true;
      const job = await t.submit(triageFor([server.url("/gated/register")]));

      expect(job.state).toBe("sent");
      expect(postsTo("/account-register.html")).toHaveLength(1);
      expect(postsTo("/account-verify.html")[0]?.fields).toMatchObject({ code: CODE });
      expect(postsTo("/account-form.html")).toHaveLength(1);
      const stored = t.vault.get(HOST);
      expect(stored?.username).toBe(GMAIL);
      expectNoLeak(t, stored?.password ?? "missing", job.id);
    });

    test("practice mode never registers and notes what it would do", async () => {
      const t = setup({ settings: { practiceMode: true } });
      const job = await t.submit(triageFor([server.url("/gated/register")]));

      expect(job.state).toBe("practiced");
      expect(job.reason).toBe(`form: would register at ${HOST}`);
      expect(server.submissions).toHaveLength(0);
      expect(t.vault.list()).toHaveLength(0);
      expect(t.mail.polls).toBe(0);
      expect(t.formApps(job.id).map((a) => a.status)).toEqual(["practiced"]);
    });

    test("practice mode never logs in with a saved login either", async () => {
      const t = setup({ settings: { practiceMode: true } });
      t.vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      const job = await t.submit(triageFor([server.url("/gated/login")]));

      expect(job.state).toBe("practiced");
      expect(job.reason).toBe(`form: would log in at ${HOST}`);
      expect(server.submissions).toHaveLength(0);
      expectNoLeak(t, SAVED_PASSWORD, job.id);
    });

    test("account creation turned off leaves the job to the user", async () => {
      const t = setup({ settings: { allowAccountCreation: false } });
      const job = await t.submit(triageFor([server.url("/gated/register")]));

      expect(job.state).toBe("needs_user");
      expect(job.reason).toBe("form: account_creation_disabled");
      expect(server.submissions).toHaveLength(0);
    });

    test("after account creation is switched on, Retry runs the form again and submits it (I4)", async () => {
      const t = setup({ settings: { allowAccountCreation: false } });
      t.mail.withCode = true;
      const job = await t.submit(triageFor([server.url("/gated/register")]));
      expect(job.reason).toBe("form: account_creation_disabled");
      expect(retryKind(job, false, t.repo.applicationsFor(job.id))).toBe("retry");

      t.settings.allowAccountCreation = true;
      const retried = await retryJob(job.id, t.deps);
      expect(retried.state).toBe("sent");
      expect(postsTo("/account-form.html")).toHaveLength(1);
    });

    test("a CAPTCHA hand-off can be retried after the user cleared it; nothing is sent while it is still there", async () => {
      const t = setup();
      const job = await t.submit(triageFor([server.url("/captcha-form.html")]));
      expect(job.reason).toBe("form: captcha");
      expect(retryKind(job, false)).toBe("retry");

      const retried = await retryJob(job.id, t.deps);
      expect(retried.state).toBe("needs_user");
      expect(retried.reason).toBe("form: captcha");
      expect(t.pages.opened).toBe(2);
      expect(server.submissions).toHaveLength(0);
    });

    test("a validation error after the submit is never re-run by the general Retry", async () => {
      const t = setup();
      const job = await t.submit(triageFor([server.url("/validation-error.html")]));
      expect(job.reason).toBe("form: validation_error");
      expect(retryKind(job, false)).toBeNull();
      await expect(retryJob(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
      expect(postsTo("/validation-error.html")).toHaveLength(1);
      expect(t.pages.opened).toBe(1);
    });

    test("no verification mail leaves the job to the user", async () => {
      const t = setup();
      const job = await t.submit(triageFor([server.url("/gated/register")]));

      expect(job.state).toBe("needs_user");
      expect(job.reason).toBe("form: verification_timeout");
      expect(postsTo("/account-form.html")).toHaveLength(0);
      expectNoLeak(t, t.vault.get(HOST)?.password ?? "missing", job.id);
    });

    test("a sign-up form that is really an application form is handed to the user, never sent", async () => {
      const t = setup();
      const job = await t.submit(triageFor([server.url("/account-register-upload.html")]));

      expect(job.state).toBe("needs_user");
      expect(job.reason).toBe("form: combined_application_form");
      expect(server.submissions).toHaveLength(0);
      expect(t.vault.list()).toHaveLength(0);
    });

    test("any other sign-in failure code is passed on to the user as it is", async () => {
      const t = setup();
      const job = await t.submit(triageFor([server.url("/gated/register-extra")]));

      expect(job.state).toBe("needs_user");
      expect(job.reason).toBe("form: registration_incomplete");
      expect(server.submissions).toHaveLength(0);
    });
  });

  describe("write-ahead record around the submit click", () => {
    test("a normal real submit leaves exactly one form row, updated to sent", async () => {
      const t = setup();
      const job = await t.submit(triageFor([server.url("/simple-form.html")]));
      expect(job.state).toBe("sent");
      const apps = t.formApps(job.id);
      expect(apps.map((a) => a.status)).toEqual(["sent"]);
      expect(JSON.parse(apps[0]?.payloadJson ?? "{}")).toMatchObject({ outcome: "submitted" });
    });

    test("a crash after the click leaves a submitting row that blocks a resubmit, and startup marks it unconfirmed", async () => {
      const t = setup();
      // The process dies after the click, before the outcome is written.
      const update = vi.spyOn(t.repo, "updateApplication").mockImplementation(() => {
        throw new Error("process killed");
      });
      const job = await t.submit(triageFor([server.url("/simple-form.html")]));
      update.mockRestore();
      expect(postsTo("/simple-form.html")).toHaveLength(1);
      const rows = t.formApps(job.id);
      expect(rows.map((a) => a.status)).toEqual(["submitting"]);
      const payload = JSON.parse(rows[0]?.payloadJson ?? "{}") as Record<string, unknown>;
      expect(payload).toMatchObject({ url: server.url("/simple-form.html"), resumeLabel: "General" });
      expect(payload["fills"]).toEqual(expect.arrayContaining([{ label: "Full name", value: "Asha Rao" }]));
      expect(typeof payload["screenshotPath"]).toBe("string");
      expect(t.repo.countSentToday("form", new Date())).toBe(0);

      // The same role pasted again never reaches the form.
      const again = await t.submit(triageFor([server.url("/simple-form.html")]), "Acme wants a Software Engineer now.");
      expect(again.reason).toContain("form: duplicate");
      // Neither does the general Retry of the first job.
      if (retryKind(t.repo.get(job.id) as JobRow, false) !== null) await retryJob(job.id, t.deps);
      expect(postsTo("/simple-form.html")).toHaveLength(1);

      // Next start: the leftover row becomes an unconfirmed submit.
      expect(recoverInterruptedSubmits(t.repo)).toBe(1);
      const recovered = t.repo.get(job.id) as JobRow;
      expect(recovered.state).toBe("failed");
      expect(recovered.reason).toBe("form: unconfirmed_submit");
      const after = t.formApps(job.id);
      expect(after.map((a) => a.status)).toEqual(["failed"]);
      expect(after[0]?.error).toBe("unconfirmed_submit");
      expect(JSON.parse(after[0]?.payloadJson ?? "{}")).toMatchObject({ outcome: "unconfirmed" });
      expect(retryKind(recovered, false)).toBeNull();
      expect(canRetryFormOnce(recovered, t.repo.applicationsFor(job.id), false)).toBe(true);
      expect(recoverInterruptedSubmits(t.repo)).toBe(0);

      // The one manual retry is still there, and works once.
      await retryFormOnce(job.id, t.deps);
      expect(postsTo("/simple-form.html")).toHaveLength(2);
      await expect(retryFormOnce(job.id, t.deps)).rejects.toBeInstanceOf(RetryError);
    });

    test("a submitting row counts as the attempt for the retry-once limit", async () => {
      const t = setup();
      const update = vi.spyOn(t.repo, "updateApplication").mockImplementation(() => {
        throw new Error("process killed");
      });
      const job = await t.submit(triageFor([server.url("/simple-form.html")]));
      update.mockRestore();
      // Even before startup recovery ran, the form channel treats the row as a possible send.
      const auto = await applyViaForm(t.repo.get(job.id) as JobRow, triageFor([server.url("/simple-form.html")]), t.deps);
      expect(auto).toEqual({ state: "failed", reason: "unconfirmed_submit" });
      expect(postsTo("/simple-form.html")).toHaveLength(1);
    });

    test("practice mode never writes a submitting row", async () => {
      const t = setup({ settings: { practiceMode: true } });
      const record = vi.spyOn(t.repo, "recordApplication");
      await t.submit(triageFor([server.url("/multi-step.html")]));
      expect(record.mock.calls.map((c) => c[0].status)).not.toContain("submitting");
    });
  });
});
