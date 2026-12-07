import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Ai, EmailDraft, FormAnswers, Triage } from "../../src/ai/types.js";
import { Vault } from "../../src/accounts/vault.js";
import type { EmailSender, OutgoingEmail } from "../../src/apply/emailSender.js";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import type { Secrets } from "../../src/config/secrets.js";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo, type JobRow } from "../../src/db/jobs.js";
import { agreeQuestion } from "../../src/forms/mapFields.js";
import { CONFIRMED_ANSWER_PREFIX } from "../../src/guard/factCheck.js";
import type { JobInput } from "../../src/intake/intake.js";
import {
  FACT_CHECK_QUESTION_PREFIX,
  answerQuestion,
  channelMemosOf,
  processJob,
  type PipelineDeps,
} from "../../src/pipeline/processJob.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { addResume, loadProfile, saveProfile } from "../../src/profile/store.js";
import { TelegramError, type Button, type TelegramClient, type TelegramUpdate } from "../../src/telegram/client.js";
import { createNotifier, type TelegramNotifier } from "../../src/telegram/notifier.js";
import { createTelegramState, type MessageRef, type TelegramState } from "../../src/telegram/state.js";

const CHAT = 4242;
const STRANGER = 777;
// The marker must never reach Telegram: the job post itself is not echoed (D7).
const POST = "Acme is hiring a React Developer. Send your CV to hr@acme.com. Marker: purple-monkey-dishwasher.";
const APPLY = "https://jobs.example.com/apply/1";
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
  draft: EmailDraft = { subject: "Application", body: "Hello, I would like to apply.", factsUsed: [], unknownQuestion: null };
  writeCalls = 0;
  /** While set, triage waits for it: holds the pipeline queue so later answers pile up behind it. */
  gate: Promise<void> | null = null;
  constructor(public triageResult: Triage) {}
  async triage(): Promise<Triage> {
    if (this.gate) await this.gate;
    return this.triageResult;
  }
  async writeEmail(): Promise<EmailDraft> {
    this.writeCalls += 1;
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

type Sent = { chatId: number; text: string; buttons?: Button[][]; replyTo?: number; messageId: number };
type Doc = { chatId: number; filePath: string; filename: string; caption?: string };

/** Records every call; `failWith` makes the next sends throw. */
class FakeClient implements TelegramClient {
  sent: Sent[] = [];
  docs: Doc[] = [];
  answered: { id: string; text?: string }[] = [];
  edits: { chatId: number; messageId: number; buttons: Button[][] | null }[] = [];
  failWith: Error | null = null;
  failDocsWith: Error | null = null;
  private nextId = 500;

  async getUpdates(): Promise<TelegramUpdate[]> {
    return [];
  }
  async sendMessage(chatId: number, text: string, opts?: { replyTo?: number; buttons?: Button[][] }) {
    if (this.failWith) throw this.failWith;
    const messageId = this.nextId++;
    this.sent.push({
      chatId,
      text,
      messageId,
      ...(opts?.buttons ? { buttons: opts.buttons } : {}),
      ...(opts?.replyTo !== undefined ? { replyTo: opts.replyTo } : {}),
    });
    return { messageId };
  }
  async sendDocument(chatId: number, filePath: string, filename: string, caption?: string) {
    if (this.failDocsWith) throw this.failDocsWith;
    this.docs.push({ chatId, filePath, filename, ...(caption !== undefined ? { caption } : {}) });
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

type HarnessOpts = { settings?: Partial<Settings>; noClient?: boolean; unpaired?: boolean };

function harness(opts: HarnessOpts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-notifier-"));
  tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  saveProfile(paths, { ...emptyProfile(), fullName: "Test User" });
  addResume(paths, "General", "cv.pdf", new Uint8Array([1, 2, 3]));
  const repo = new JobRepo(openDb(":memory:"));
  const ai = new FakeAi(triage());
  const settings: Settings = { ...DEFAULT_SETTINGS, practiceMode: false, ...opts.settings };
  const openPage = vi.fn<PipelineDeps["openPage"]>(async () => {
    throw new Error("no browser in notifier tests");
  });
  const client = new FakeClient();
  const state: TelegramState = createTelegramState(paths);
  let secrets: Secrets | null = opts.unpaired ? { ...SECRETS, telegramChatId: undefined } : SECRETS;
  const holder: { notifier: TelegramNotifier | null } = { notifier: null };
  const pipeline: PipelineDeps = {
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
    getSecrets: () => secrets,
    onStateChange: (job) => holder.notifier?.onStateChange(job),
  };
  const notifier = createNotifier({
    getClient: () => (opts.noClient ? null : client),
    state,
    getSecrets: () => secrets,
    pipeline,
  });
  holder.notifier = notifier;

  const submit = (text = POST) => {
    const job = repo.insertJob({ sourceKind: "text", sourceText: text, sourceUrl: null });
    const input: JobInput = { kind: "text", text, url: null };
    return processJob(job.id, input, pipeline);
  };
  return {
    paths,
    repo,
    ai,
    settings,
    openPage,
    client,
    state,
    notifier,
    pipeline,
    submit,
    setSecrets: (s: Secrets | null) => {
      secrets = s;
    },
  };
}

type H = ReturnType<typeof harness>;

/** A job built straight in the repo, parked on a question of the given kind. */
function parked(h: H, question: string, pendingData: object): JobRow {
  const job = h.repo.insertJob({ sourceKind: "text", sourceText: POST, sourceUrl: null });
  return h.repo.update(job.id, {
    triageJson: JSON.stringify(triage()),
    dedupKey: "acme|react developer",
    state: "needs_input",
    pendingQuestion: question,
    pendingData: JSON.stringify(pendingData),
  });
}

function factCheckJob(h: H): JobRow {
  return parked(h, `${FACT_CHECK_QUESTION_PREFIX} 7 years`, {
    kind: "fact_check",
    items: ["7 years"],
    channel: "email",
    channels: { email: { state: "needs_input", reason: null } },
  });
}

/** A job the form channel handed over, with the prepared answers of its last form attempt. */
function handoffJob(h: H, origin: JobRow["origin"] = "user"): JobRow {
  const job = h.repo.insertJob({ sourceKind: "text", sourceText: POST, sourceUrl: null, origin });
  h.repo.recordApplication({
    jobId: job.id,
    channel: "form",
    target: APPLY,
    status: "failed",
    payloadJson: JSON.stringify({
      url: APPLY,
      fills: [
        { label: "First name", value: "Test" },
        { label: "Confirm Password", value: "hunter2-secret" },
        { label: "Years of React", value: "5" },
      ],
      resumeLabel: "General",
      screenshotPath: null,
      outcome: "validation_error",
      detail: "Fix the errors",
    }),
    error: "Fix the errors",
  });
  return h.repo.update(job.id, {
    triageJson: JSON.stringify(triage({ contactEmails: [], applyUrls: [APPLY] })),
    dedupKey: "acme|react developer",
    state: "needs_user",
    reason: "form: validation_error",
    pendingData: JSON.stringify({ kind: "channels", channels: { form: { state: "needs_user", reason: "validation_error" } } }),
  });
}

/** A job whose real form submit got no clear answer (D4): only Retry form once or Mark as done may move it. */
function unconfirmedJob(h: H, retriesUsed = 0): JobRow {
  const job = h.repo.insertJob({ sourceKind: "text", sourceText: POST, sourceUrl: null });
  const row = (outcome: string) => ({
    jobId: job.id,
    channel: "form" as const,
    target: APPLY,
    status: "failed" as const,
    payloadJson: JSON.stringify({ url: APPLY, fills: [{ label: "First name", value: "Test" }], resumeLabel: "General", outcome }),
    error: outcome,
  });
  h.repo.recordApplication(row("unconfirmed"));
  for (let i = 0; i < retriesUsed; i++) h.repo.recordApplication(row("error"));
  return h.repo.update(job.id, {
    triageJson: JSON.stringify(triage({ contactEmails: [], applyUrls: [APPLY] })),
    dedupKey: "acme|react developer",
    state: "failed",
    reason: "form: unconfirmed_submit",
    pendingData: JSON.stringify({ kind: "channels", channels: { form: { state: "failed", reason: "unconfirmed_submit" } } }),
  });
}

const allText = (h: H): string => h.client.sent.map((s) => s.text).join("\n---\n");
const lastSent = (h: H): Sent => {
  const last = h.client.sent.at(-1);
  if (!last) throw new Error("nothing was sent");
  return last;
};
const ref = (h: H, messageId: number): MessageRef => {
  const r = h.state.lookupMessage(messageId);
  if (!r) throw new Error(`message ${messageId} is not remembered`);
  return r;
};
const buttonData = (sent: Sent): string[] => (sent.buttons ?? []).flat().map((b) => b.data);
const buttonTexts = (sent: Sent): string[] => (sent.buttons ?? []).flat().map((b) => b.text);
const press = (h: H, sent: Sent, data: string, chatId = CHAT, id = "cb1") =>
  h.notifier.handleCallback({ id, chatId, messageId: sent.messageId, data });
const reply = (h: H, sent: Sent, text: string) =>
  h.notifier.handleReply({ chatId: CHAT, messageId: 9000, replyToMessageId: sent.messageId, text, ref: ref(h, sent.messageId) });

describe("questions (D4)", () => {
  test("a needs_input job sends its question once, with company and role, and remembers the message", async () => {
    const h = harness();
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await h.submit();
    expect(job.state).toBe("needs_input");
    expect(h.client.sent).toHaveLength(1);
    const q = lastSent(h);
    expect(q.chatId).toBe(CHAT);
    expect(q.text).toContain("What is your notice period?");
    expect(q.text).toContain("Acme");
    expect(q.text).toContain("React Developer");
    expect(q.text).not.toContain("purple-monkey");
    expect(q.buttons).toBeUndefined();
    expect(ref(h, q.messageId)).toMatchObject({ jobId: job.id, kind: "question" });

    // The same row again, and a web answer that brings back the same question, send nothing new.
    await h.notifier.onStateChange(job);
    const again = await answerQuestion(job.id, "I am not sure", h.pipeline);
    expect(again.pendingQuestion).toBe("What is your notice period?");
    expect(h.client.sent).toHaveLength(1);
  });

  test("a new question for the same job is sent as a new message", async () => {
    const h = harness();
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await h.submit();
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your expected CTC?" };
    await answerQuestion(job.id, "30 days", h.pipeline);
    expect(h.client.sent).toHaveLength(2);
    expect(lastSent(h).text).toContain("What is your expected CTC?");
  });

  test("a reply answers the job through answerQuestion and the outcome is reported", async () => {
    const h = harness();
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await h.submit();
    const q = lastSent(h);
    h.ai.draft = { subject: "A", body: "Hello, I would like to apply.", factsUsed: [], unknownQuestion: null };
    await reply(h, q, "  30 days  ");
    const done = h.repo.get(job.id);
    expect(done?.state).toBe("sent");
    expect(loadProfile(h.paths)?.answers["what is your notice period?"]).toBe("30 days");
    // The job was waiting on Telegram, so its outcome goes there too.
    expect(h.client.sent).toHaveLength(2);
    expect(lastSent(h).text).toContain("Status: sent");
    expect(allText(h)).not.toContain("purple-monkey");
  });

  test("a reply that brings back the same question asks it again, so the user sees the result", async () => {
    const h = harness();
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    await h.submit();
    await reply(h, lastSent(h), "not sure");
    expect(h.client.sent).toHaveLength(2);
    expect(lastSent(h).text).toContain("What is your notice period?");
  });

  test("a reply to a question that is no longer open is refused and changes nothing", async () => {
    const h = harness();
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await h.submit();
    const first = lastSent(h);
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your expected CTC?" };
    await answerQuestion(job.id, "30 days", h.pipeline);
    const before = h.repo.get(job.id);

    await reply(h, first, "12 LPA");
    expect(lastSent(h).text).toBe("That question is no longer open");
    expect(lastSent(h).replyTo).toBe(9000);
    expect(h.repo.get(job.id)).toEqual(before);
    expect(loadProfile(h.paths)?.answers["what is your expected ctc?"]).toBeUndefined();
  });

  test("a reply about an expired job says so", async () => {
    const h = harness();
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await h.submit();
    const q = lastSent(h);
    h.repo.update(job.id, { state: "expired", reason: "no_answer_7d" });
    await reply(h, q, "30 days");
    expect(lastSent(h).text).toBe("This job expired");
    expect(h.repo.get(job.id)?.state).toBe("expired");
  });

  test("a reply to a hand-off message is not taken as an answer", async () => {
    const h = harness();
    const job = handoffJob(h);
    await h.notifier.onStateChange(job);
    const msg = lastSent(h);
    await reply(h, msg, "done");
    expect(h.repo.get(job.id)?.state).toBe("needs_user");
    expect(lastSent(h).replyTo).toBe(9000);
  });

  test("an empty reply (a photo with no caption) asks for text", async () => {
    const h = harness();
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await h.submit();
    await reply(h, lastSent(h), "   ");
    expect(lastSent(h).text).toMatch(/text/i);
    expect(h.repo.get(job.id)?.state).toBe("needs_input");
  });

  test("fact-check, consent and recipient questions get Yes / No buttons; plain questions do not", async () => {
    const h = harness();
    await h.notifier.onStateChange(factCheckJob(h));
    const fact = lastSent(h);
    expect(buttonTexts(fact)).toEqual(["Yes", "No"]);
    for (const data of buttonData(fact)) {
      expect(data).toMatch(/^a:\d+:(yes|no):[A-Za-z0-9_-]+$/);
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
    }
    expect(ref(h, fact.messageId).nonce).toBeTruthy();

    await h.notifier.onStateChange(parked(h, agreeQuestion("I accept the privacy policy"), { kind: "question", channel: "form" }));
    expect(buttonTexts(lastSent(h))).toEqual(["Yes", "No"]);

    await h.notifier.onStateChange(
      parked(h, "Confirm the email address(es) read from the screenshot: hr@acme.com", {
        kind: "recipient_confirm",
        addresses: ["hr@acme.com"],
        channel: "email",
      }),
    );
    expect(buttonTexts(lastSent(h))).toEqual(["Yes", "No"]);

    await h.notifier.onStateChange(parked(h, "What is your notice period?", { kind: "question", channel: "email" }));
    expect(lastSent(h).buttons).toBeUndefined();

    // Every message carries its own nonce.
    const nonces = h.client.sent.map((s) => h.state.lookupMessage(s.messageId)?.nonce).filter(Boolean);
    expect(new Set(nonces).size).toBe(nonces.length);
  });

  test("Yes on a fact-check question confirms the claim, removes the buttons and answers the press", async () => {
    const h = harness();
    const job = factCheckJob(h);
    await h.notifier.onStateChange(job);
    const q = lastSent(h);
    const yes = buttonData(q)[0] ?? "";
    await press(h, q, yes);
    const answers = loadProfile(h.paths)?.answers ?? {};
    expect(answers[`${FACT_CHECK_QUESTION_PREFIX} 7 years`.toLowerCase()]).toBe(`${CONFIRMED_ANSWER_PREFIX}7 years`);
    expect(h.repo.get(job.id)?.state).toBe("sent");
    expect(h.client.edits).toContainEqual({ chatId: CHAT, messageId: q.messageId, buttons: null });
    expect(h.client.answered.map((a) => a.id)).toEqual(["cb1"]);
  });

  test("No on a fact-check question is stored as a plain no, which never approves the claim", async () => {
    const h = harness();
    const job = factCheckJob(h);
    await h.notifier.onStateChange(job);
    const q = lastSent(h);
    await press(h, q, buttonData(q)[1] ?? "");
    expect(loadProfile(h.paths)?.answers[`${FACT_CHECK_QUESTION_PREFIX} 7 years`.toLowerCase()]).toBe("no");
  });

  test("a second press of the same button is refused", async () => {
    const h = harness();
    const job = factCheckJob(h);
    await h.notifier.onStateChange(job);
    const q = lastSent(h);
    const yes = buttonData(q)[0] ?? "";
    await press(h, q, yes, CHAT, "cb1");
    const after = h.repo.get(job.id);
    await press(h, q, yes, CHAT, "cb2");
    expect(h.repo.get(job.id)).toEqual(after);
    expect(h.client.answered.at(-1)).toMatchObject({ id: "cb2" });
    expect(h.client.answered.at(-1)?.text).toBeTruthy();
  });

  test("Yes on a question that has changed since is refused", async () => {
    const h = harness();
    const job = factCheckJob(h);
    await h.notifier.onStateChange(job);
    const q = lastSent(h);
    h.repo.update(job.id, { pendingQuestion: "Something else?", pendingData: JSON.stringify({ kind: "question" }) });
    await press(h, q, buttonData(q)[0] ?? "");
    expect(h.client.answered.at(-1)?.text).toBe("That question is no longer open");
    expect(h.repo.get(job.id)?.state).toBe("needs_input");
  });
});

describe("a stale answer queued behind other pipeline runs (I1)", () => {
  const claim = (years: number): EmailDraft => ({
    subject: "A",
    body: `I have ${years} years of React experience.`,
    factsUsed: [],
    unknownQuestion: null,
  });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

  /** Holds the pipeline queue with another job's run; `release` lets it (and everything behind it) go. */
  function holdQueue(h: H): { release(): Promise<void> } {
    let open: () => void = () => undefined;
    h.ai.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const blocker = h.submit("Globex needs a Node developer. Mail jobs@globex.com");
    return {
      release: async () => {
        // The blocker is dropped on fit, so it asks nothing and sends nothing.
        h.ai.triageResult = triage({ fitScore: 0 });
        open();
        await blocker;
      },
    };
  }

  test("Yes pressed for fact-check Q1 while a queued web answer moves the job to Q2 confirms nothing and tells the user", async () => {
    const h = harness();
    h.ai.draft = claim(7);
    const job = await h.submit();
    const q1 = lastSent(h);
    expect(buttonTexts(q1)).toEqual(["Yes", "No"]);
    expect(h.ai.writeCalls).toBe(1);

    const hold = holdQueue(h);
    await tick();
    h.ai.draft = claim(12);
    const web = answerQuestion(job.id, "no", h.pipeline);
    // Q1 is still the open question here, so the press is accepted and queued behind the web answer.
    const pressed = press(h, q1, buttonData(q1)[0] ?? "");
    await tick();
    await hold.release();
    await Promise.all([web, pressed]);

    const after = h.repo.get(job.id);
    expect(after?.state).toBe("needs_input");
    expect(after?.pendingQuestion).toContain("(12)");
    expect(h.ai.writeCalls).toBe(2);
    expect((h.pipeline.sender as FakeSender).sent).toHaveLength(0);
    const answers = loadProfile(h.paths)?.answers ?? {};
    expect(Object.values(answers)).toEqual(["no"]);
    expect(Object.values(answers).some((v) => v.startsWith(CONFIRMED_ANSWER_PREFIX))).toBe(false);
    // The user saw the new question (once, with its own buttons) and was told the old one is closed.
    expect(lastSent(h).text).toBe("That question is no longer open");
    const q2 = h.client.sent.filter((s) => s.text.includes("(12)"));
    expect(q2).toHaveLength(1);
    expect(buttonTexts(q2[0] as Sent)).toEqual(["Yes", "No"]);
  });

  test("a text reply to plain Q1 queued behind a web answer that brings Q2 is not saved under Q2", async () => {
    const h = harness();
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await h.submit();
    const q1 = lastSent(h);

    const hold = holdQueue(h);
    await tick();
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your expected CTC?" };
    const web = answerQuestion(job.id, "30 days", h.pipeline);
    const replied = reply(h, q1, "12 LPA");
    await tick();
    await hold.release();
    await Promise.all([web, replied]);

    const after = h.repo.get(job.id);
    expect(after?.state).toBe("needs_input");
    expect(after?.pendingQuestion).toBe("What is your expected CTC?");
    expect(h.ai.writeCalls).toBe(2);
    const answers = loadProfile(h.paths)?.answers ?? {};
    expect(answers["what is your notice period?"]).toBe("30 days");
    expect(answers["what is your expected ctc?"]).toBeUndefined();
    expect(Object.values(answers)).not.toContain("12 LPA");
    expect(lastSent(h).text).toBe("That question is no longer open");
  });

  test("the stale refusal keeps the new question's notification: it is not asked again", async () => {
    const h = harness();
    h.ai.draft = claim(7);
    const job = await h.submit();
    const q1 = lastSent(h);
    const hold = holdQueue(h);
    await tick();
    h.ai.draft = claim(12);
    const web = answerQuestion(job.id, "no", h.pipeline);
    const pressed = press(h, q1, buttonData(q1)[0] ?? "");
    await tick();
    await hold.release();
    await Promise.all([web, pressed]);

    const before = h.client.sent.length;
    await h.notifier.onStateChange(h.repo.get(job.id) as JobRow);
    expect(h.client.sent).toHaveLength(before);
  });

  test("a stale Yes for an expired job still says the job expired", async () => {
    const h = harness();
    h.ai.draft = claim(7);
    const job = await h.submit();
    const q1 = lastSent(h);
    const hold = holdQueue(h);
    await tick();
    const pressed = press(h, q1, buttonData(q1)[0] ?? "");
    await tick();
    h.repo.update(job.id, { state: "expired", reason: "no_answer_7d" });
    await hold.release();
    await pressed;
    expect(lastSent(h).text).toBe("This job expired");
    expect(h.repo.get(job.id)?.state).toBe("expired");
    expect(loadProfile(h.paths)?.answers ?? {}).toEqual({});
  });
});

describe("hand-off (D5)", () => {
  test("sends why, company, role, link, prepared answers without passwords, the resume and Mark as done", async () => {
    const h = harness();
    const job = handoffJob(h);
    await h.notifier.onStateChange(job);

    expect(h.client.docs).toHaveLength(1);
    const doc = h.client.docs[0];
    expect(doc?.chatId).toBe(CHAT);
    expect(doc?.filename).toBe("cv.pdf");
    const rel = path.relative(h.paths.resumesDir, doc?.filePath ?? "");
    expect(rel.startsWith("..") || path.isAbsolute(rel)).toBe(false);
    expect(fs.existsSync(doc?.filePath ?? "")).toBe(true);

    const msg = lastSent(h);
    expect(msg.text).toContain("Acme");
    expect(msg.text).toContain("React Developer");
    expect(msg.text).toContain(APPLY);
    expect(msg.text).toMatch(/validation/i);
    expect(msg.text).toContain("First name: Test");
    expect(msg.text).toContain("Years of React: 5");
    expect(msg.text).not.toMatch(/password/i);
    expect(msg.text).not.toContain("hunter2");
    expect(allText(h)).not.toContain("purple-monkey");
    expect(buttonTexts(msg)).toEqual(["Mark as done"]);
    expect(ref(h, msg.messageId)).toMatchObject({ jobId: job.id, kind: "handoff" });

    // Not sent twice for the same hand-off.
    await h.notifier.onStateChange(job);
    expect(h.client.sent).toHaveLength(1);
    expect(h.client.docs).toHaveLength(1);
  });

  test("Mark as done records the form through the shared pipeline function", async () => {
    const h = harness();
    const job = handoffJob(h);
    await h.notifier.onStateChange(job);
    const msg = lastSent(h);
    await press(h, msg, buttonData(msg)[0] ?? "");

    const done = h.repo.get(job.id);
    expect(done?.state).toBe("sent");
    if (!done) throw new Error("job vanished");
    expect(channelMemosOf(done).form).toEqual({ state: "sent", reason: "done_by_user" });
    const marked = h.repo.applicationsFor(job.id).filter((a) => a.status === "sent");
    expect(marked).toHaveLength(1);
    expect(marked[0]?.target).toBe(APPLY);
    expect(h.client.edits).toContainEqual({ chatId: CHAT, messageId: msg.messageId, buttons: null });
    expect(h.client.answered.map((a) => a.id)).toEqual(["cb1"]);
    expect(lastSent(h).text).toContain("Status: sent");
  });

  test("an unconfirmed submit offers Retry form once, which runs the form channel once", async () => {
    const h = harness();
    const job = unconfirmedJob(h);
    await h.notifier.onStateChange(job);
    const msg = lastSent(h);
    expect(buttonTexts(msg)).toEqual(["Mark as done", "Retry form once"]);
    expect(msg.text).toMatch(/unconfirmed|may have gone through/i);

    const retry = buttonData(msg).find((d) => d.includes(":retryform:")) ?? "";
    await press(h, msg, retry);
    expect(h.openPage).toHaveBeenCalledTimes(1);
    expect(h.client.edits).toContainEqual({ chatId: CHAT, messageId: msg.messageId, buttons: null });
  });

  test("Retry form once is not offered after its one retry, and an old button is refused", async () => {
    const h = harness();
    const job = unconfirmedJob(h);
    await h.notifier.onStateChange(job);
    const old = lastSent(h);
    const retry = buttonData(old).find((d) => d.includes(":retryform:")) ?? "";

    // The one retry was used meanwhile (for example from the web page).
    h.repo.recordApplication({
      jobId: job.id,
      channel: "form",
      target: APPLY,
      status: "failed",
      payloadJson: JSON.stringify({ outcome: "error" }),
      error: "form_error",
    });
    await press(h, old, retry);
    expect(h.openPage).not.toHaveBeenCalled();
    expect(h.client.answered.at(-1)?.text).toMatch(/can't be retried/);

    const used = unconfirmedJob(h, 1);
    await h.notifier.onStateChange(used);
    expect(buttonTexts(lastSent(h))).toEqual(["Mark as done"]);
  });

  test("Retry form once is not offered while practice mode is on", async () => {
    const h = harness({ settings: { practiceMode: true } });
    await h.notifier.onStateChange(unconfirmedJob(h));
    expect(buttonTexts(lastSent(h))).toEqual(["Mark as done"]);
  });

  test("a resume whose stored path leads outside the resumes folder is not sent", async () => {
    const h = harness();
    const profile = loadProfile(h.paths) ?? emptyProfile();
    saveProfile(h.paths, { ...profile, resumes: [{ id: "../../escape", label: "Evil", fileName: "x.pdf" }] });
    await h.notifier.onStateChange(handoffJob(h));
    expect(h.client.docs).toHaveLength(0);
    expect(h.client.sent).toHaveLength(1);
  });
});

describe("buttons are only for the bound chat", () => {
  test("a press from another chat is ignored entirely", async () => {
    const h = harness();
    const job = handoffJob(h);
    await h.notifier.onStateChange(job);
    const msg = lastSent(h);
    await press(h, msg, buttonData(msg)[0] ?? "", STRANGER);
    expect(h.repo.get(job.id)?.state).toBe("needs_user");
    expect(h.client.answered).toEqual([]);
    expect(h.client.edits).toEqual([]);
  });

  test("a wrong nonce, a wrong job id or malformed data does nothing to the job", async () => {
    const h = harness();
    const job = handoffJob(h);
    await h.notifier.onStateChange(job);
    const msg = lastSent(h);
    const good = buttonData(msg)[0] ?? "";
    const nonce = good.split(":")[3] ?? "";
    for (const data of [`a:${job.id}:done:WRONGnonce`, `a:${job.id + 1}:done:${nonce}`, "garbage", `a:${job.id}:yes:${nonce}`]) {
      await press(h, msg, data);
    }
    expect(h.repo.get(job.id)?.state).toBe("needs_user");
    expect(h.client.answered).toHaveLength(4);
    expect(h.client.edits).toEqual([]);
  });

  test("buttons on an expired job say so", async () => {
    const h = harness();
    const job = handoffJob(h);
    await h.notifier.onStateChange(job);
    const msg = lastSent(h);
    h.repo.update(job.id, { state: "expired", reason: "no_answer_7d" });
    await press(h, msg, buttonData(msg)[0] ?? "");
    expect(h.client.answered.at(-1)?.text).toBe("This job expired");
    expect(h.repo.get(job.id)?.state).toBe("expired");
  });
});

describe("outcome messages", () => {
  test("a job Telegram never heard of gets no outcome message", async () => {
    const h = harness();
    const job = await h.submit();
    expect(job.state).toBe("sent");
    expect(h.client.sent).toEqual([]);
  });

  test("a job whose intake summary the bot recorded (it came from Telegram) gets its later outcomes", async () => {
    const h = harness();
    const job = await h.submit();
    expect(h.client.sent).toEqual([]);
    // What the bot does after replying to a message that created the job.
    h.state.rememberMessage(900, { jobId: job.id, kind: "summary" });

    await h.notifier.onStateChange(h.repo.update(job.id, { state: "failed", reason: "form: unconfirmed_submit" }));
    expect(h.client.sent).toHaveLength(1);
    expect(lastSent(h).text).toContain("Status: failed");
    expect(lastSent(h).text).not.toContain("purple-monkey");
    expect(ref(h, lastSent(h).messageId)).toMatchObject({ jobId: job.id, kind: "summary" });
  });

  test("an expired job gets a final message only when the chat knew the job", async () => {
    const h = harness();
    const known = parked(h, "What is your notice period?", { kind: "question" });
    h.state.rememberMessage(900, { jobId: known.id, kind: "summary" });
    const unknown = parked(h, "What is your expected CTC?", { kind: "question" });
    await h.notifier.sweep(at(7 * 24 + 1));
    expect(h.repo.get(known.id)?.state).toBe("expired");
    expect(h.repo.get(unknown.id)?.state).toBe("expired");
    expect(h.client.sent).toHaveLength(1);
    expect(lastSent(h).text).toMatch(/expired/i);
    expect(lastSent(h).text).toContain(`job ${known.id}`);
  });
});

describe("found jobs (D12): the daily digest reports their outcomes", () => {
  const submitFound = (h: H) => {
    const job = h.repo.insertJob({ sourceKind: "text", sourceText: POST, sourceUrl: null, origin: "search" });
    return processJob(job.id, { kind: "text", text: POST, url: null }, h.pipeline);
  };

  test("a found job that is practiced, sent, dropped or failed gets no outcome message", async () => {
    const h = harness();
    // Through the pipeline: the question goes out, the answer ends in a sent email, and that outcome is not reported.
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await submitFound(h);
    expect(job.state).toBe("needs_input");
    expect(h.client.sent).toHaveLength(1);
    h.ai.draft = { subject: "A", body: "Hello, I would like to apply.", factsUsed: [], unknownQuestion: null };
    await reply(h, lastSent(h), "30 days");
    expect(h.repo.get(job.id)?.state).toBe("sent");
    expect(h.client.sent).toHaveLength(1);

    // Every outcome state, on a found job the chat already knows.
    const known = h.repo.insertJob({ sourceKind: "text", sourceText: POST, sourceUrl: null, origin: "search" });
    h.state.rememberMessage(901, { jobId: known.id, kind: "summary" });
    for (const [state, reason] of [
      ["practiced", null],
      ["sent", null],
      ["dropped", "low_fit: not a match"],
      ["failed", "email: smtp_error"],
    ] as const) {
      await h.notifier.onStateChange(h.repo.update(known.id, { triageJson: JSON.stringify(triage()), state, reason }));
    }
    expect(h.client.sent).toHaveLength(1);
  });

  test("a found job with a question still gets the question at once", async () => {
    const h = harness();
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await submitFound(h);
    expect(job.origin).toBe("search");
    expect(h.client.sent).toHaveLength(1);
    expect(lastSent(h).text).toContain("What is your notice period?");
    expect(ref(h, lastSent(h).messageId)).toMatchObject({ jobId: job.id, kind: "question" });
  });

  test("a found job hand-off is still sent", async () => {
    const h = harness();
    const job = handoffJob(h, "search");
    await h.notifier.onStateChange(job);
    expect(h.client.sent).toHaveLength(1);
    expect(lastSent(h).text).toContain("Over to you");
    expect(buttonTexts(lastSent(h))).toEqual(["Mark as done"]);

    // An unconfirmed submit is a hand-off too, so it is still sent for a found job.
    const unconfirmed = h.repo.insertJob({ sourceKind: "text", sourceText: POST, sourceUrl: null, origin: "search" });
    h.repo.recordApplication({
      jobId: unconfirmed.id,
      channel: "form",
      target: APPLY,
      status: "failed",
      payloadJson: JSON.stringify({ url: APPLY, fills: [], resumeLabel: "General", outcome: "unconfirmed" }),
      error: "unconfirmed",
    });
    await h.notifier.onStateChange(
      h.repo.update(unconfirmed.id, {
        triageJson: JSON.stringify(triage({ contactEmails: [], applyUrls: [APPLY] })),
        state: "failed",
        reason: "form: unconfirmed_submit",
        pendingData: JSON.stringify({ kind: "channels", channels: { form: { state: "failed", reason: "unconfirmed_submit" } } }),
      }),
    );
    expect(h.client.sent).toHaveLength(2);
    expect(buttonTexts(lastSent(h))).toContain("Mark as done");
  });

  test("a shared job's outcome message is unchanged", async () => {
    const h = harness();
    const job = h.repo.insertJob({ sourceKind: "text", sourceText: POST, sourceUrl: null });
    h.state.rememberMessage(900, { jobId: job.id, kind: "summary" });
    await h.notifier.onStateChange(h.repo.update(job.id, { triageJson: JSON.stringify(triage()), state: "sent" }));
    expect(h.client.sent).toHaveLength(1);
    expect(lastSent(h).text).toContain("Status: sent");
  });
});

describe("best-effort delivery (D10)", () => {
  test("a Telegram failure queues the job for redelivery and the job is unaffected", async () => {
    const h = harness();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.client.failWith = new TelegramError("network", "Could not reach Telegram (sendMessage)");
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await h.submit();
    expect(job.state).toBe("needs_input");
    expect(h.repo.get(job.id)?.pendingQuestion).toBe("What is your notice period?");
    expect(h.state.listPendingDeliveries()).toEqual([job.id]);

    // Once Telegram works again the question goes out (the sweep will call this) and leaves the queue.
    h.client.failWith = null;
    await h.notifier.onStateChange(h.repo.get(job.id) ?? job);
    expect(h.client.sent).toHaveLength(1);
    expect(h.state.listPendingDeliveries()).toEqual([]);
  });

  test("a failed resume upload queues the hand-off too", async () => {
    const h = harness();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.client.failDocsWith = new TelegramError("network", "Could not reach Telegram (sendDocument)");
    const job = handoffJob(h);
    await expect(h.notifier.onStateChange(job)).resolves.toBeUndefined();
    expect(h.state.listPendingDeliveries()).toEqual([job.id]);
  });

  test("a job that stops waiting leaves the redelivery queue", async () => {
    const h = harness();
    const job = handoffJob(h);
    h.state.addPendingDelivery(job.id);
    await h.notifier.onStateChange(h.repo.update(job.id, { state: "dropped", reason: "duplicate" }));
    expect(h.state.listPendingDeliveries()).toEqual([]);
  });

  test("errors are logged without the token or message text", async () => {
    const h = harness();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.client.failWith = new TelegramError("network", "bot123:SECRET-TOKEN What is your notice period?");
    await h.notifier.onStateChange(parked(h, "What is your notice period?", { kind: "question" }));
    const logged = errors.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("TelegramError");
    expect(logged).not.toContain("SECRET");
    expect(logged).not.toContain("notice period");
  });
});

describe("Telegram is optional", () => {
  test("without a client nothing is sent or queued", async () => {
    const h = harness({ noClient: true });
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await h.submit();
    expect(job.state).toBe("needs_input");
    expect(h.client.sent).toEqual([]);
    expect(h.state.listPendingDeliveries()).toEqual([]);
  });

  test("without a bound chat nothing is sent or queued", async () => {
    const h = harness({ unpaired: true });
    await h.notifier.onStateChange(handoffJob(h));
    expect(h.client.sent).toEqual([]);
    expect(h.client.docs).toEqual([]);
    expect(h.state.listPendingDeliveries()).toEqual([]);
  });

  test("a question that appears while the bot has no client is queued for the next sweep (final review M-a)", async () => {
    const h = harness({ noClient: true });
    h.setSecrets({ ...SECRETS, telegramBotToken: "123:abc" });
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await h.submit();
    expect(job.state).toBe("needs_input");
    expect(h.client.sent).toEqual([]);
    expect(h.state.listPendingDeliveries()).toEqual([job.id]);
  });

  test("a hand-off that appears before pairing is queued too", async () => {
    const h = harness({ unpaired: true });
    h.setSecrets({ ...SECRETS, telegramBotToken: "123:abc", telegramChatId: undefined });
    const job = handoffJob(h);
    await h.notifier.onStateChange(job);
    expect(h.client.sent).toEqual([]);
    expect(h.state.listPendingDeliveries()).toEqual([job.id]);
  });

  test("the queued question goes out on the sweep once the bot is back", async () => {
    const down = harness({ noClient: true });
    down.setSecrets({ ...SECRETS, telegramBotToken: "123:abc" });
    down.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await down.submit();
    expect(down.state.listPendingDeliveries()).toEqual([job.id]);

    const up = createNotifier({
      getClient: () => down.client,
      state: down.state,
      getSecrets: () => ({ ...SECRETS, telegramBotToken: "123:abc" }),
      pipeline: down.pipeline,
    });
    await up.sweep(new Date());
    expect(down.client.sent.map((s) => s.text).join("\n")).toContain("notice period");
    expect(down.state.listPendingDeliveries()).toEqual([]);
  });

  test("an outcome with no client is not queued: only questions and hand-offs are redelivered", async () => {
    const h = harness({ noClient: true });
    h.setSecrets({ ...SECRETS, telegramBotToken: "123:abc" });
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: null };
    const job = await h.submit();
    expect(job.state).not.toBe("needs_input");
    expect(h.state.listPendingDeliveries()).toEqual([]);
  });

  test("without secrets at all nothing is sent", async () => {
    const h = harness();
    h.setSecrets(null);
    await h.notifier.onStateChange(handoffJob(h));
    expect(h.client.sent).toEqual([]);
  });

  test("sweep with nothing to do resolves and sends nothing", async () => {
    const h = harness();
    await expect(h.notifier.sweep(new Date())).resolves.toBeUndefined();
    expect(h.client.sent).toEqual([]);
  });
});

// The fake clock: the sweep is told what time it is, so no test waits or touches the real timer.
const HOUR = 60 * 60 * 1000;
const at = (hours: number): Date => new Date(Date.now() + hours * HOUR);

/** The job's row as the database holds it, with the timestamps pushed back like an old row. */
function rewind(h: H, jobId: number, columns: { state_changed_at?: string | null; updated_at?: string }): void {
  const db = (h.repo as unknown as { db: DatabaseSync }).db;
  for (const [column, value] of Object.entries(columns)) {
    db.prepare(`UPDATE jobs SET ${column} = ? WHERE id = ?`).run(value, jobId);
  }
}

describe("sweep: reminders and expiry (D6)", () => {
  async function askedJob(h: H): Promise<JobRow> {
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await h.submit();
    expect(job.state).toBe("needs_input");
    expect(h.client.sent).toHaveLength(1);
    return job;
  }

  test("no reminder before the job has waited 24 hours", async () => {
    const h = harness();
    const job = await askedJob(h);
    await h.notifier.sweep(at(23));
    expect(h.client.sent).toHaveLength(1);
    expect(h.repo.get(job.id)?.remindedAt).toBeNull();
  });

  test("one reminder at 24 hours: the question again, with company and role, that can be answered by reply", async () => {
    const h = harness();
    const job = await askedJob(h);
    const now = at(25);
    await h.notifier.sweep(now);

    expect(h.client.sent).toHaveLength(2);
    const reminder = lastSent(h);
    expect(reminder.chatId).toBe(CHAT);
    expect(reminder.text).toMatch(/reminder/i);
    expect(reminder.text).toContain("What is your notice period?");
    expect(reminder.text).toContain("Acme");
    expect(reminder.text).toContain("React Developer");
    expect(reminder.text).not.toContain("purple-monkey");
    expect(h.repo.get(job.id)?.remindedAt).toBe(now.toISOString());
    expect(ref(h, reminder.messageId)).toMatchObject({ jobId: job.id, kind: "question" });

    // The reminder is a real question message: replying to it answers the job.
    h.ai.draft = { subject: "A", body: "Hello, I would like to apply.", factsUsed: [], unknownQuestion: null };
    await reply(h, reminder, "30 days");
    expect(h.repo.get(job.id)?.state).toBe("sent");
  });

  test("a confirmation question's reminder keeps its Yes / No buttons", async () => {
    const h = harness();
    const job = factCheckJob(h);
    await h.notifier.onStateChange(job);
    await h.notifier.sweep(at(25));
    expect(h.client.sent).toHaveLength(2);
    const reminder = lastSent(h);
    expect(buttonTexts(reminder)).toEqual(["Yes", "No"]);
    h.ai.draft = { subject: "A", body: "Hello, I would like to apply.", factsUsed: [], unknownQuestion: null };
    await press(h, reminder, buttonData(reminder)[0] ?? "");
    expect(h.repo.get(job.id)?.state).toBe("sent");
  });

  test("a second sweep does not remind again", async () => {
    const h = harness();
    await askedJob(h);
    await h.notifier.sweep(at(25));
    await h.notifier.sweep(at(26));
    await h.notifier.sweep(at(100));
    expect(h.client.sent).toHaveLength(2);
  });

  test("a hand-off job is reminded too, without sending the resume file again, and Mark as done still works", async () => {
    const h = harness();
    const job = handoffJob(h);
    await h.notifier.onStateChange(job);
    expect(h.client.docs).toHaveLength(1);
    await h.notifier.sweep(at(25));

    expect(h.client.docs).toHaveLength(1);
    expect(h.client.sent).toHaveLength(2);
    const reminder = lastSent(h);
    expect(reminder.text).toMatch(/reminder/i);
    expect(reminder.text).toContain("Acme");
    expect(reminder.text).toContain(APPLY);
    expect(reminder.text).not.toContain("hunter2-secret");
    expect(buttonTexts(reminder)).toContain("Mark as done");
    expect(h.repo.get(job.id)?.remindedAt).not.toBeNull();

    await press(h, reminder, buttonData(reminder)[0] ?? "");
    expect(h.repo.get(job.id)?.state).toBe("sent");
  });

  test("jobs that are not waiting are never reminded", async () => {
    const h = harness();
    const sent = await h.submit();
    expect(sent.state).toBe("sent");
    await h.notifier.sweep(at(25));
    expect(h.client.sent).toEqual([]);
    expect(h.repo.get(sent.id)?.remindedAt).toBeNull();
  });

  test("expiry at 7 days: the job becomes expired (no_answer_7d) and the chat gets a final message", async () => {
    const h = harness();
    const job = await askedJob(h);
    await h.notifier.sweep(at(7 * 24 + 1));

    expect(h.repo.get(job.id)).toMatchObject({ state: "expired", reason: "no_answer_7d", pendingQuestion: null });
    // The question, then one final message: no reminder on the way out.
    expect(h.client.sent).toHaveLength(2);
    const last = lastSent(h);
    expect(last.text).toMatch(/expired/i);
    expect(last.text).toContain("Acme");
    expect(last.text).toContain(`/jobs/${job.id}`);
    expect(last.text).not.toContain("purple-monkey");
    expect(last.buttons).toBeUndefined();

    await h.notifier.sweep(at(7 * 24 + 2));
    expect(h.client.sent).toHaveLength(2);
  });

  test("a hand-off job expires after 7 days too, and 6 days 23 hours is still waiting", async () => {
    const h = harness();
    const job = handoffJob(h);
    await h.notifier.onStateChange(job);
    await h.notifier.sweep(at(7 * 24 - 1));
    expect(h.repo.get(job.id)?.state).toBe("needs_user");
    await h.notifier.sweep(at(7 * 24 + 1));
    expect(h.repo.get(job.id)).toMatchObject({ state: "expired", reason: "no_answer_7d" });
  });

  test("a reply or a button on an expired job is refused with 'This job expired'", async () => {
    const h = harness();
    const question = await askedJob(h);
    const q = lastSent(h);
    await h.notifier.sweep(at(7 * 24 + 1));
    await reply(h, q, "30 days");
    expect(lastSent(h).text).toBe("This job expired");
    expect(loadProfile(h.paths)?.answers["what is your notice period?"]).toBeUndefined();
    expect(h.repo.get(question.id)?.state).toBe("expired");

    const confirm = factCheckJob(h);
    await h.notifier.onStateChange(confirm);
    const withButtons = lastSent(h);
    await h.notifier.sweep(at(7 * 24 + 1));
    expect(h.repo.get(confirm.id)?.state).toBe("expired");
    await press(h, withButtons, buttonData(withButtons)[0] ?? "", CHAT, "late");
    expect(h.client.answered.at(-1)).toEqual({ id: "late", text: "This job expired" });

    const handoff = handoffJob(h);
    await h.notifier.onStateChange(handoff);
    const doneButtons = lastSent(h);
    await h.notifier.sweep(at(7 * 24 + 1));
    await press(h, doneButtons, buttonData(doneButtons)[0] ?? "", CHAT, "late2");
    expect(h.client.answered.at(-1)).toEqual({ id: "late2", text: "This job expired" });
    expect(h.repo.get(handoff.id)?.state).toBe("expired");
    expect(h.repo.applicationsFor(handoff.id).filter((a) => a.status === "sent")).toEqual([]);
  });

  test("an old row without state_changed_at is aged by updated_at", async () => {
    const h = harness();
    const job = await askedJob(h);
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * HOUR).toISOString();
    rewind(h, job.id, { state_changed_at: null, updated_at: eightDaysAgo });
    expect(h.repo.get(job.id)?.stateChangedAt).toBeNull();
    await h.notifier.sweep(new Date());
    expect(h.repo.get(job.id)?.state).toBe("expired");

    const second = await (async () => {
      const other = factCheckJob(h);
      await h.notifier.onStateChange(other);
      return other;
    })();
    const thirtyHoursAgo = new Date(Date.now() - 30 * HOUR).toISOString();
    rewind(h, second.id, { state_changed_at: null, updated_at: thirtyHoursAgo });
    const before = h.client.sent.length;
    await h.notifier.sweep(new Date());
    expect(h.client.sent.length).toBe(before + 1);
    expect(h.repo.get(second.id)?.remindedAt).not.toBeNull();
    // Writing the reminder must not make the old row look new: its age is kept.
    expect(h.repo.get(second.id)?.stateChangedAt).toBe(thirtyHoursAgo);
  });

  test("a job that waits again after moving on gets a fresh reminder", async () => {
    const h = harness();
    const job = await askedJob(h);
    await h.notifier.sweep(at(25));
    expect(h.repo.get(job.id)?.remindedAt).not.toBeNull();

    // The user answers; the run comes back with another question (same state, new question).
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your expected CTC?" };
    await answerQuestion(job.id, "30 days", h.pipeline);
    expect(h.repo.get(job.id)?.state).toBe("needs_input");
    expect(h.repo.get(job.id)?.remindedAt).toBeNull();

    const before = h.client.sent.length;
    await h.notifier.sweep(at(25));
    expect(h.client.sent.length).toBe(before + 1);
    expect(lastSent(h).text).toContain("What is your expected CTC?");
    expect(lastSent(h).text).toMatch(/reminder/i);
  });

  test("a question answered late in the week is not expired by the first question's age", async () => {
    const h = harness();
    const job = await askedJob(h);
    // Answered, and the run asks the next question now: that wait starts now.
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your expected CTC?" };
    await answerQuestion(job.id, "30 days", h.pipeline);
    const stamped = h.repo.get(job.id)?.stateChangedAt ?? "";
    expect(stamped >= (job.stateChangedAt ?? "")).toBe(true);
    await h.notifier.sweep(at(6 * 24));
    expect(h.repo.get(job.id)?.state).toBe("needs_input");
  });

  test("a question that failed to send is redelivered, and not also reminded in the same sweep", async () => {
    const h = harness();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.client.failWith = new TelegramError("network", "Could not reach Telegram (sendMessage)");
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await h.submit();
    expect(h.state.listPendingDeliveries()).toEqual([job.id]);
    h.client.failWith = null;

    const now = at(25);
    await h.notifier.sweep(now);
    expect(h.client.sent).toHaveLength(1);
    expect(lastSent(h).text).not.toMatch(/reminder/i);
    expect(h.state.listPendingDeliveries()).toEqual([]);
    // It was just told, so the reminder is used up.
    expect(h.repo.get(job.id)?.remindedAt).toBe(now.toISOString());
    await h.notifier.sweep(at(26));
    expect(h.client.sent).toHaveLength(1);
  });

  test("a hand-off that failed to send is redelivered by the sweep", async () => {
    const h = harness();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.client.failWith = new TelegramError("network", "Could not reach Telegram (sendMessage)");
    const job = handoffJob(h);
    await h.notifier.onStateChange(job);
    expect(h.state.listPendingDeliveries()).toEqual([job.id]);
    h.client.failWith = null;
    await h.notifier.sweep(new Date());
    expect(h.state.listPendingDeliveries()).toEqual([]);
    expect(lastSent(h).text).toContain("Over to you");
  });

  test("a pending delivery that expires is dropped, not redelivered", async () => {
    const h = harness();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.client.failWith = new TelegramError("network", "Could not reach Telegram (sendMessage)");
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const job = await h.submit();
    h.client.failWith = null;
    await h.notifier.sweep(at(7 * 24 + 1));
    expect(h.repo.get(job.id)?.state).toBe("expired");
    expect(h.state.listPendingDeliveries()).toEqual([]);
    // The chat never heard of this job, so there is nothing to close out.
    expect(h.client.sent).toEqual([]);
  });

  test("a pending delivery of a job that no longer exists is dropped", async () => {
    const h = harness();
    h.state.addPendingDelivery(9999);
    await h.notifier.sweep(new Date());
    expect(h.state.listPendingDeliveries()).toEqual([]);
  });

  test("a failed reminder is retried on the next sweep and never touches the job", async () => {
    const h = harness();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const job = await askedJob(h);
    h.client.failWith = new TelegramError("network", "bot123:SECRET-TOKEN What is your notice period?");
    await expect(h.notifier.sweep(at(25))).resolves.toBeUndefined();
    expect(h.repo.get(job.id)).toMatchObject({ state: "needs_input", remindedAt: null });
    const logged = errors.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("TelegramError");
    expect(logged).not.toContain("SECRET");
    expect(logged).not.toContain("notice period");

    h.client.failWith = null;
    await h.notifier.sweep(at(25));
    expect(h.client.sent).toHaveLength(2);
    expect(h.repo.get(job.id)?.remindedAt).not.toBeNull();
  });

  test("a failed final message does not stop the job from expiring", async () => {
    const h = harness();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const job = await askedJob(h);
    h.client.failWith = new TelegramError("network", "Could not reach Telegram (sendMessage)");
    await expect(h.notifier.sweep(at(7 * 24 + 1))).resolves.toBeUndefined();
    expect(h.repo.get(job.id)?.state).toBe("expired");
  });

  test("without a Telegram client the sweep still expires jobs but sends nothing and sets no reminder", async () => {
    const h = harness({ noClient: true });
    h.ai.draft = { subject: "A", body: "Hello", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const waiting = await h.submit();
    const handoff = handoffJob(h);

    await h.notifier.sweep(at(25));
    expect(h.client.sent).toEqual([]);
    expect(h.repo.get(waiting.id)).toMatchObject({ state: "needs_input", remindedAt: null });
    expect(h.repo.get(handoff.id)).toMatchObject({ state: "needs_user", remindedAt: null });

    await h.notifier.sweep(at(7 * 24 + 1));
    expect(h.client.sent).toEqual([]);
    expect(h.repo.get(waiting.id)).toMatchObject({ state: "expired", reason: "no_answer_7d" });
    expect(h.repo.get(handoff.id)).toMatchObject({ state: "expired", reason: "no_answer_7d" });
  });

  test("without a bound chat the sweep also expires and sends nothing", async () => {
    const h = harness({ unpaired: true });
    const handoff = handoffJob(h);
    await h.notifier.sweep(at(25));
    await h.notifier.sweep(at(7 * 24 + 1));
    expect(h.client.sent).toEqual([]);
    expect(h.repo.get(handoff.id)?.state).toBe("expired");
  });

  test("a job answered while the sweep waited in the queue is not expired", async () => {
    const h = harness();
    const job = await askedJob(h);
    h.ai.draft = { subject: "A", body: "Hello, I would like to apply.", factsUsed: [], unknownQuestion: null };
    // The answer is queued first; the sweep's expiry re-checks the job inside the queue.
    const answered = answerQuestion(job.id, "30 days", h.pipeline);
    const swept = h.notifier.sweep(at(7 * 24 + 1));
    await Promise.all([answered, swept]);
    expect(h.repo.get(job.id)?.state).toBe("sent");
  });
});
