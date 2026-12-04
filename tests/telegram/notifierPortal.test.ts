import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Vault } from "../../src/accounts/vault.js";
import type { Ai, EmailDraft, FormAnswers, Triage } from "../../src/ai/types.js";
import type { EmailSender, OutgoingEmail } from "../../src/apply/emailSender.js";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import type { Secrets } from "../../src/config/secrets.js";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo, type JobRow } from "../../src/db/jobs.js";
import { channelMemosOf, type PipelineDeps } from "../../src/pipeline/processJob.js";
import { PortalTaskRepo } from "../../src/portal/tasks.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { addResume, loadProfile, saveProfile } from "../../src/profile/store.js";
import { formatSummary } from "../../src/telegram/bot.js";
import { type Button, type TelegramClient, type TelegramUpdate } from "../../src/telegram/client.js";
import { createNotifier, type TelegramNotifier } from "../../src/telegram/notifier.js";
import { createTelegramState, type MessageRef, type TelegramState } from "../../src/telegram/state.js";

const CHAT = 4242;
const STRANGER = 777;
// The marker must never reach Telegram: the job post itself is not echoed.
const POST = "Acme is hiring a React Developer. Marker: purple-monkey-dishwasher.";
const NAUKRI = "https://www.naukri.com/job-listings-react-developer-acme-pune-123";
const SECRETS: Secrets = {
  anthropicApiKey: "sk-ant-test-1234567890",
  gmailAddress: "me@gmail.com",
  gmailAppPassword: "abcd efgh ijkl mnop",
  telegramChatId: CHAT,
};

const tmpDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

class FakeAi implements Ai {
  async triage(): Promise<Triage> {
    return triage();
  }
  async writeEmail(): Promise<EmailDraft> {
    return { subject: "S", body: "B", factsUsed: [], unknownQuestion: null };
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

type Sent = { chatId: number; text: string; buttons?: Button[][]; messageId: number };

class FakeClient implements TelegramClient {
  sent: Sent[] = [];
  docs: { filename: string }[] = [];
  answered: { id: string; text?: string }[] = [];
  edits: { chatId: number; messageId: number; buttons: Button[][] | null }[] = [];
  private nextId = 500;
  async getUpdates(): Promise<TelegramUpdate[]> {
    return [];
  }
  async sendMessage(chatId: number, text: string, opts?: { replyTo?: number; buttons?: Button[][] }) {
    const messageId = this.nextId++;
    this.sent.push({ chatId, text, messageId, ...(opts?.buttons ? { buttons: opts.buttons } : {}) });
    return { messageId };
  }
  async sendDocument(_chatId: number, _filePath: string, filename: string) {
    this.docs.push({ filename });
    return { messageId: this.nextId++ };
  }
  async getFile(): Promise<{ filePath: string; size: number | undefined }> {
    throw new Error("not used");
  }
  async downloadFile(): Promise<Uint8Array> {
    throw new Error("not used");
  }
  async answerCallbackQuery(id: string, text?: string): Promise<void> {
    this.answered.push({ id, ...(text !== undefined ? { text } : {}) });
  }
  async editMessageReplyMarkup(chatId: number, messageId: number, buttons: Button[][] | null): Promise<void> {
    this.edits.push({ chatId, messageId, buttons });
  }
}

function triage(overrides: Partial<Triage> = {}): Triage {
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
    postText: POST,
    ...overrides,
  };
}

function harness(opts: { settings?: Partial<Settings> } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-notifier-portal-"));
  tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  saveProfile(paths, { ...emptyProfile(), fullName: "Test User" });
  addResume(paths, "General", "cv.pdf", new Uint8Array([1, 2, 3]));
  const db = openDb(":memory:");
  const repo = new JobRepo(db);
  const tasks = new PortalTaskRepo(db);
  const settings: Settings = { ...DEFAULT_SETTINGS, practiceMode: false, ...opts.settings };
  const client = new FakeClient();
  const state: TelegramState = createTelegramState(paths);
  const holder: { notifier: TelegramNotifier | null } = { notifier: null };
  const pipeline: PipelineDeps = {
    repo,
    ai: new FakeAi(),
    sender: new FakeSender(),
    paths,
    getProfile: (): Profile => loadProfile(paths) ?? emptyProfile(),
    getSettings: () => settings,
    now: () => new Date(),
    openPage: async () => {
      throw new Error("no browser in notifier tests");
    },
    vault: new Vault(paths),
    mail: { fetchSince: async () => [] },
    getSecrets: () => SECRETS,
    portalTasks: tasks,
    onStateChange: (job) => holder.notifier?.onStateChange(job),
  };
  const notifier = createNotifier({ getClient: () => client, state, getSecrets: () => SECRETS, pipeline });
  holder.notifier = notifier;
  return { paths, repo, tasks, settings, client, state, notifier, pipeline };
}

type H = ReturnType<typeof harness>;

type PortalRow = { status: "sent" | "practiced" | "failed" | "submitting"; payload: Record<string, unknown> };

/** A job on a Naukri page, written the way the portal channel leaves it. */
function portalJob(
  h: H,
  opts: { state: JobRow["state"]; reason: string | null; memo: { state: string; reason: string | null }; apps?: PortalRow[] },
): JobRow {
  const job = h.repo.insertJob({ sourceKind: "url", sourceText: POST, sourceUrl: NAUKRI });
  for (const a of opts.apps ?? []) {
    h.repo.recordApplication({
      jobId: job.id,
      channel: "portal",
      target: NAUKRI,
      status: a.status,
      payloadJson: JSON.stringify(a.payload),
      error: null,
    });
  }
  return h.repo.update(job.id, {
    triageJson: JSON.stringify(triage()),
    dedupKey: "acme|react developer",
    state: opts.state,
    reason: opts.reason,
    pendingData: JSON.stringify({ kind: "channels", channels: { portal: { ...opts.memo, url: NAUKRI } } }),
  });
}

const handoffJob = (h: H, code: string, apps?: PortalRow[]): JobRow =>
  portalJob(h, {
    state: "needs_user",
    reason: `portal: ${code}`,
    memo: { state: "needs_user", reason: code },
    ...(apps ? { apps } : {}),
  });

const UNCONFIRMED_ROW: PortalRow = {
  status: "failed",
  payload: { taskId: 1, url: NAUKRI, mode: "auto", fills: [], submitted: true, outcome: "unconfirmed" },
};

const unconfirmedJob = (h: H, apps: PortalRow[] = [UNCONFIRMED_ROW]): JobRow =>
  portalJob(h, {
    state: "failed",
    reason: "portal: unconfirmed_submit",
    memo: { state: "failed", reason: "unconfirmed_submit" },
    apps,
  });

const lastSent = (h: H): Sent => {
  const last = h.client.sent.at(-1);
  if (!last) throw new Error("nothing was sent");
  return last;
};
const allText = (h: H): string => h.client.sent.map((s) => s.text).join("\n---\n");
const ref = (h: H, messageId: number): MessageRef => {
  const r = h.state.lookupMessage(messageId);
  if (!r) throw new Error(`message ${messageId} is not remembered`);
  return r;
};
const buttonData = (sent: Sent): string[] => (sent.buttons ?? []).flat().map((b) => b.data);
const buttonTexts = (sent: Sent): string[] => (sent.buttons ?? []).flat().map((b) => b.text);
const press = (h: H, sent: Sent, data: string, chatId = CHAT, id = "cb1") =>
  h.notifier.handleCallback({ id, chatId, messageId: sent.messageId, data });

const PORTAL_CODES = [
  "portal_login_required",
  "portal_unknown_page",
  "portal_fill_failed",
  "portal_page_changed",
  "portal_company_site",
  "portal_unconfirmed",
  "portal_file_upload",
  "portal_too_many_steps",
  "portal_timeout",
  "portal_interrupted",
  "portal_off",
  "portal_job_not_ready",
  "portal_url_rejected",
  "portal_runner_error",
  "unconfirmed_submit",
  "fact_check_unresolved",
];

describe("portal hand-off", () => {
  test("sends why, company, role, the Naukri link, prepared answers without passwords, and Mark as done; no resume file", async () => {
    const h = harness();
    const job = handoffJob(h, "portal_unknown_page", [
      {
        status: "failed",
        payload: {
          url: NAUKRI,
          mode: "assisted",
          fills: [
            { label: "Notice period", value: "Immediate" },
            { label: "Naukri Password", value: "hunter2-secret" },
          ],
          outcome: "stopped",
        },
      },
    ]);
    await h.notifier.onStateChange(job);

    expect(h.client.docs).toHaveLength(0);
    const msg = lastSent(h);
    expect(msg.text).toContain("Acme");
    expect(msg.text).toContain("React Developer");
    expect(msg.text).toContain(NAUKRI);
    expect(msg.text).toMatch(/Naukri/);
    expect(msg.text).toContain("Notice period: Immediate");
    expect(msg.text).not.toMatch(/password/i);
    expect(msg.text).not.toContain("hunter2");
    expect(allText(h)).not.toContain("purple-monkey");
    expect(buttonTexts(msg)).toEqual(["Mark as done"]);
    expect(ref(h, msg.messageId)).toMatchObject({ jobId: job.id, kind: "handoff" });

    // Not sent twice for the same hand-off.
    await h.notifier.onStateChange(job);
    expect(h.client.sent).toHaveLength(1);
  });

  test("passcode and passphrase labels are left out of the prepared answers, like password labels", async () => {
    const h = harness();
    const job = handoffJob(h, "portal_unknown_page", [
      {
        status: "failed",
        payload: {
          url: NAUKRI,
          mode: "assisted",
          fills: [
            { label: "Notice period", value: "Immediate" },
            { label: "Security Passcode", value: "passcode-secret-1" },
            { label: "Account passphrase", value: "passphrase-secret-2" },
          ],
          outcome: "stopped",
        },
      },
    ]);
    await h.notifier.onStateChange(job);
    const text = lastSent(h).text;
    expect(text).toContain("Notice period: Immediate");
    expect(text).not.toMatch(/passcode|passphrase/i);
    expect(text).not.toContain("secret-1");
    expect(text).not.toContain("secret-2");
  });

  test("a runner failure is explained as an extension problem, not an unfamiliar page", async () => {
    const h = harness();
    await h.notifier.onStateChange(handoffJob(h, "portal_runner_error"));
    const why = /^Why: (.*)$/m.exec(lastSent(h).text)?.[1] ?? "";
    expect(why).toContain("browser extension could not finish");
    expect(why).not.toContain("did not look like anything");
  });

  test("an assisted wait that timed out says: finish the application in the Naukri tab JobAutomate opened", async () => {
    const h = harness();
    await h.notifier.onStateChange(handoffJob(h, "portal_timeout"));
    expect(lastSent(h).text).toContain("Finish the application in the Naukri tab JobAutomate opened");
    expect(lastSent(h).text).toMatch(/Mark as done/);
  });

  test("every portal reason gets a plain-English Why line", async () => {
    const h = harness();
    for (const code of PORTAL_CODES) {
      await h.notifier.onStateChange(handoffJob(h, code));
      const why = /^Why: (.*)$/m.exec(lastSent(h).text)?.[1] ?? "";
      expect(why.length, code).toBeGreaterThan(25);
      expect(why, code).not.toContain("The tool stopped here (");
    }
  });

  test("Mark as done records the portal application through the shared pipeline function", async () => {
    const h = harness();
    const job = handoffJob(h, "portal_unknown_page");
    await h.notifier.onStateChange(job);
    const msg = lastSent(h);
    await press(h, msg, buttonData(msg)[0] ?? "");

    const done = h.repo.get(job.id);
    expect(done?.state).toBe("sent");
    if (!done) throw new Error("job vanished");
    expect(channelMemosOf(done).portal).toMatchObject({ state: "sent", reason: "done_by_user" });
    const marked = h.repo.applicationsFor(job.id).filter((a) => a.status === "sent");
    expect(marked).toHaveLength(1);
    expect(marked[0]?.channel).toBe("portal");
    expect(h.client.edits).toContainEqual({ chatId: CHAT, messageId: msg.messageId, buttons: null });
    expect(h.client.answered.map((a) => a.id)).toEqual(["cb1"]);
  });

  test("an unconfirmed submit offers Mark as done and Retry portal once, which queues one task", async () => {
    const h = harness();
    const job = unconfirmedJob(h);
    await h.notifier.onStateChange(job);
    const msg = lastSent(h);
    expect(buttonTexts(msg)).toEqual(["Mark as done", "Retry portal once"]);
    expect(msg.text).toMatch(/may have gone through|unconfirmed/i);
    expect(msg.text).toMatch(/Applied jobs/i);

    const retry = buttonData(msg).find((d) => d.includes(":retryportal:")) ?? "";
    await press(h, msg, retry);
    expect(h.tasks.forJob(job.id)).toHaveLength(1);
    expect(h.tasks.forJob(job.id)[0]).toMatchObject({ status: "open", url: NAUKRI });
    expect(h.client.edits).toContainEqual({ chatId: CHAT, messageId: msg.messageId, buttons: null });
    expect(h.repo.get(job.id)).toMatchObject({ state: "ready", reason: "portal_queued" });

    // The button cannot be used a second time.
    await press(h, msg, retry, CHAT, "cb2");
    expect(h.tasks.forJob(job.id)).toHaveLength(1);
    expect(h.client.answered.at(-1)?.text).toBe("This button is no longer valid");
  });

  test("Retry portal once is not offered after its one retry, and an old button is refused", async () => {
    const h = harness();
    const job = unconfirmedJob(h);
    await h.notifier.onStateChange(job);
    const old = lastSent(h);
    const retry = buttonData(old).find((d) => d.includes(":retryportal:")) ?? "";

    // The one retry was used meanwhile (for example from the web page): its mark is on the row.
    const row = h.repo.applicationsFor(job.id)[0];
    if (!row) throw new Error("row missing");
    h.repo.updateApplication(row.id, { payloadJson: JSON.stringify({ ...JSON.parse(row.payloadJson), retryTaskId: 9 }) });
    await press(h, old, retry);
    expect(h.tasks.forJob(job.id)).toHaveLength(0);
    expect(h.client.answered.at(-1)?.text).toMatch(/can't be retried/);

    const used = unconfirmedJob(h, [{ ...UNCONFIRMED_ROW, payload: { ...UNCONFIRMED_ROW.payload, retryTaskId: 9 } }]);
    await h.notifier.onStateChange(used);
    expect(buttonTexts(lastSent(h))).toEqual(["Mark as done"]);
  });

  test("Retry portal once is not offered, and a press waits, while practice mode is on", async () => {
    const h = harness({ settings: { practiceMode: true } });
    const job = unconfirmedJob(h);
    await h.notifier.onStateChange(job);
    expect(buttonTexts(lastSent(h))).toEqual(["Mark as done"]);

    // A button from before practice mode was switched on: it answers, keeps its buttons, queues nothing.
    h.settings.practiceMode = false;
    const other = unconfirmedJob(h);
    await h.notifier.onStateChange(other);
    const msg = lastSent(h);
    h.settings.practiceMode = true;
    await press(h, msg, buttonData(msg).find((d) => d.includes(":retryportal:")) ?? "");
    expect(h.client.answered.at(-1)?.text).toMatch(/practice mode/i);
    expect(h.client.edits).toEqual([]);
    expect(h.tasks.forJob(other.id)).toHaveLength(0);
  });

  test("a press while portal apply is off says so and keeps the button", async () => {
    const h = harness();
    const job = unconfirmedJob(h);
    await h.notifier.onStateChange(job);
    const msg = lastSent(h);
    h.settings.portalApplyMode = "off";
    await press(h, msg, buttonData(msg).find((d) => d.includes(":retryportal:")) ?? "");
    expect(h.client.answered.at(-1)?.text).toMatch(/Setup/);
    expect(h.client.edits).toEqual([]);
    expect(h.tasks.forJob(job.id)).toHaveLength(0);
  });

  test("the portal retry button is only for the bound chat and needs its own nonce and job id", async () => {
    const h = harness();
    const job = unconfirmedJob(h);
    await h.notifier.onStateChange(job);
    const msg = lastSent(h);
    const good = buttonData(msg).find((d) => d.includes(":retryportal:")) ?? "";
    const nonce = good.split(":")[3] ?? "";

    await press(h, msg, good, STRANGER);
    expect(h.client.answered).toEqual([]);
    expect(h.client.edits).toEqual([]);

    for (const data of [`a:${job.id}:retryportal:WRONGnonce`, `a:${job.id + 1}:retryportal:${nonce}`, `a:${job.id}:retryportal`]) {
      await press(h, msg, data);
    }
    expect(h.tasks.forJob(job.id)).toHaveLength(0);
    expect(h.client.answered).toHaveLength(3);
    expect(h.client.edits).toEqual([]);
  });

  test("a portal button on an expired job says so", async () => {
    const h = harness();
    const job = unconfirmedJob(h);
    await h.notifier.onStateChange(job);
    const msg = lastSent(h);
    h.repo.update(job.id, { state: "expired", reason: "no_answer_7d" });
    await press(h, msg, buttonData(msg).find((d) => d.includes(":retryportal:")) ?? "");
    expect(h.client.answered.at(-1)?.text).toBe("This job expired");
    expect(h.tasks.forJob(job.id)).toHaveLength(0);
  });

  test("a form hand-off is unchanged: form answers, form link, resume file, no Naukri text", async () => {
    const h = harness();
    const FORM = "https://jobs.example.com/apply/1";
    const job = h.repo.insertJob({ sourceKind: "text", sourceText: POST, sourceUrl: null });
    h.repo.recordApplication({
      jobId: job.id,
      channel: "form",
      target: FORM,
      status: "failed",
      payloadJson: JSON.stringify({ url: FORM, fills: [{ label: "First name", value: "Test" }], resumeLabel: "General", outcome: "validation_error" }),
      error: null,
    });
    h.repo.update(job.id, {
      triageJson: JSON.stringify(triage({ applyUrls: [FORM] })),
      dedupKey: "acme|react developer",
      state: "needs_user",
      reason: "form: validation_error",
      pendingData: JSON.stringify({
        kind: "channels",
        channels: { form: { state: "needs_user", reason: "validation_error" }, portal: { state: "sent", reason: null, url: NAUKRI } },
      }),
    });
    await h.notifier.onStateChange(h.repo.get(job.id) as JobRow);
    expect(h.client.docs).toHaveLength(1);
    const text = lastSent(h).text;
    expect(text).toContain(FORM);
    expect(text).toContain("First name: Test");
    expect(text).not.toContain(NAUKRI);
    expect(text).not.toMatch(/Naukri tab/);
  });
});

describe("portal outcomes", () => {
  test("a portal job gets its outcome even though the chat never heard of it, once", async () => {
    const h = harness();
    const job = portalJob(h, { state: "sent", reason: null, memo: { state: "sent", reason: null } });
    await h.notifier.onStateChange(job);
    expect(h.client.sent).toHaveLength(1);
    const text = lastSent(h).text;
    expect(text).toContain("Acme");
    expect(text).toContain("React Developer");
    expect(text).toContain("Status: sent");
    expect(text).toMatch(/Naukri: sent/);
    expect(text).toContain(`/jobs/${job.id}`);
    expect(text).not.toContain("purple-monkey");
    expect(ref(h, lastSent(h).messageId)).toMatchObject({ jobId: job.id, kind: "summary" });

    await h.notifier.onStateChange(job);
    expect(h.client.sent).toHaveLength(1);
  });

  test("the outcome message has the same Naukri line as the intake summary, once, above the Why line", async () => {
    const h = harness();
    const job = portalJob(h, {
      state: "failed",
      reason: "portal: portal_interrupted",
      memo: { state: "failed", reason: "portal_interrupted" },
    });
    await h.notifier.onStateChange(job);
    const text = lastSent(h).text;
    const lines = text.split("\n");
    const summaryLine = formatSummary(job)
      .split("\n")
      .find((l) => l.startsWith("Naukri:"));
    expect(summaryLine).toBe("Naukri: failed (portal_interrupted)");
    expect(lines.filter((l) => l.startsWith("Naukri:"))).toEqual([summaryLine]);
    expect(lines.findIndex((l) => l.startsWith("Naukri:"))).toBeLessThan(lines.findIndex((l) => l.startsWith("Why:")));
    expect(lines.findIndex((l) => l.startsWith("Why:"))).toBeLessThan(lines.findIndex((l) => l.startsWith("Job page:")));
  });

  test("a failed portal task says why in plain words", async () => {
    const h = harness();
    const job = portalJob(h, {
      state: "failed",
      reason: "portal: portal_interrupted",
      memo: { state: "failed", reason: "portal_interrupted" },
    });
    await h.notifier.onStateChange(job);
    const text = lastSent(h).text;
    expect(text).toMatch(/Naukri: failed/);
    expect(text).toMatch(/restart/i);
    expect(buttonTexts(lastSent(h))).toEqual([]);
  });

  test("a practiced portal job gets a message too", async () => {
    const h = harness({ settings: { practiceMode: true } });
    await h.notifier.onStateChange(portalJob(h, { state: "practiced", reason: null, memo: { state: "practiced", reason: null } }));
    expect(lastSent(h).text).toMatch(/Naukri: practiced/);
  });

  test("a queued portal job (waiting for the extension) sends nothing", async () => {
    const h = harness();
    await h.notifier.onStateChange(
      portalJob(h, { state: "ready", reason: "portal_queued", memo: { state: "ready", reason: "portal_queued" } }),
    );
    expect(h.client.sent).toEqual([]);
  });

  test("a job without a portal result that the chat never heard of still gets no outcome", async () => {
    const h = harness();
    const job = h.repo.insertJob({ sourceKind: "text", sourceText: POST, sourceUrl: null });
    const sent = h.repo.update(job.id, {
      triageJson: JSON.stringify(triage()),
      state: "sent",
      pendingData: JSON.stringify({ kind: "channels", channels: { email: { state: "sent", reason: null } } }),
    });
    await h.notifier.onStateChange(sent);
    expect(h.client.sent).toEqual([]);
  });
});
