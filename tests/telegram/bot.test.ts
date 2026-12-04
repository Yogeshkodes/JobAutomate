import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SetupRequiredError, type Ai, type EmailDraft, type FormAnswers, type Triage } from "../../src/ai/types.js";
import { Vault } from "../../src/accounts/vault.js";
import { type EmailSender, type OutgoingEmail } from "../../src/apply/emailSender.js";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import type { Secrets } from "../../src/config/secrets.js";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo, type JobRow } from "../../src/db/jobs.js";
import type { FetchFn, JobInput } from "../../src/intake/intake.js";
import type { PipelineDeps } from "../../src/pipeline/processJob.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { addResume, loadProfile, saveProfile } from "../../src/profile/store.js";
import { createBot, formatSummary, HELP_TEXT, type Notifier } from "../../src/telegram/bot.js";
import { TelegramError, type Button, type TelegramClient, type TelegramUpdate } from "../../src/telegram/client.js";
import { createTelegramState, type TelegramState } from "../../src/telegram/state.js";

const CHAT = 4242;
const POST = "Acme is hiring a React Developer. Send your CV to hr@acme.com. Secret sauce: purple-monkey-dishwasher.";
const SECRETS: Secrets = { anthropicApiKey: "sk-ant-test-1234567890", gmailAddress: "me@gmail.com", gmailAppPassword: "abcd efgh ijkl mnop" };

const tmpDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

class FakeAi implements Ai {
  triageCalls = 0;
  inputs: JobInput[] = [];
  triageResult: Triage;
  constructor(triage: Triage) {
    this.triageResult = triage;
  }
  async triage(input: JobInput): Promise<Triage> {
    this.triageCalls += 1;
    this.inputs.push(input);
    return this.triageResult;
  }
  async writeEmail(): Promise<EmailDraft> {
    return { subject: "Application", body: "Hello, I would like to apply.", factsUsed: [], unknownQuestion: null };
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
    fitReason: "Strong match because of purple-monkey-dishwasher",
    resumeId: null,
    postText: POST,
    ...overrides,
  };
}

type Sent = { chatId: number; text: string; opts?: { replyTo?: number; buttons?: Button[][] } };

/** A fake Telegram: serves queued updates by offset like the real API, and records what the bot sends. */
class FakeClient implements TelegramClient {
  updates: TelegramUpdate[] = [];
  offsets: number[] = [];
  sent: Sent[] = [];
  files = new Map<string, { filePath: string; size: number | undefined; bytes: Uint8Array }>();
  fileCalls: string[] = [];
  downloads: { filePath: string; maxBytes: number }[] = [];
  answered: string[] = [];
  downloadError: Error | null = null;
  /** Scripted getUpdates results for run(): a TelegramError throws, an array is returned. After the script, polls wait for abort. */
  script: (TelegramError | TelegramUpdate[])[] | null = null;
  private nextMessageId = 1000;

  async getUpdates(offset: number, _timeoutSec: number, signal?: AbortSignal): Promise<TelegramUpdate[]> {
    this.offsets.push(offset);
    if (this.script !== null) {
      const step = this.script.shift();
      if (step instanceof TelegramError) throw step;
      if (step !== undefined) return step;
      // Like the real client: an abort ends the wait with a "network" error.
      await new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new TelegramError("network", "Could not reach Telegram (getUpdates)");
    }
    // Like Telegram: calling with an offset confirms (forgets) every update below it; offset 0 returns all unconfirmed ones.
    if (offset > 0) this.updates = this.updates.filter((u) => u.update_id >= offset);
    return this.updates;
  }

  async sendMessage(chatId: number, text: string, opts?: { replyTo?: number; buttons?: Button[][] }) {
    this.sent.push({ chatId, text, ...(opts ? { opts } : {}) });
    return { messageId: this.nextMessageId++ };
  }
  async sendDocument(): Promise<{ messageId: number }> {
    throw new Error("the bot never sends documents in this task");
  }
  async getFile(fileId: string) {
    this.fileCalls.push(fileId);
    const f = this.files.get(fileId);
    if (!f) throw new TelegramError("bad_request", "no such file");
    return { filePath: f.filePath, size: f.size };
  }
  async downloadFile(filePath: string, maxBytes: number): Promise<Uint8Array> {
    this.downloads.push({ filePath, maxBytes });
    if (this.downloadError) throw this.downloadError;
    const f = [...this.files.values()].find((x) => x.filePath === filePath);
    if (!f) throw new TelegramError("bad_request", "no such file");
    if (f.bytes.length > maxBytes) throw new TelegramError("bad_request", "too large");
    return f.bytes;
  }
  async answerCallbackQuery(id: string): Promise<void> {
    this.answered.push(id);
  }
  async editMessageReplyMarkup(): Promise<void> {}
}

type HarnessOpts = { paired?: boolean; secretsNull?: boolean; dir?: string; triage?: Partial<Triage>; fetchFn?: FetchFn };

function harness(opts: HarnessOpts = {}) {
  const dataDir = opts.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-bot-"));
  if (opts.dir === undefined) tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  saveProfile(paths, { ...emptyProfile(), fullName: "Test User" });
  if (loadProfile(paths)?.resumes.length === 0) addResume(paths, "General", "cv.pdf", new Uint8Array([1, 2, 3]));
  saveSettings(paths, { ...DEFAULT_SETTINGS, practiceMode: true });

  let secrets: Secrets | null = opts.secretsNull ? null : { ...SECRETS, ...(opts.paired ? { telegramChatId: CHAT } : {}) };
  const savedChatIds: number[] = [];
  const repo = new JobRepo(openDb(":memory:"));
  const ai = new FakeAi(triage(opts.triage));
  const fetched: string[] = [];
  const fetchFn: FetchFn =
    opts.fetchFn ??
    (async (url) => {
      fetched.push(String(url));
      throw new Error("no network in tests");
    });
  const pipeline: PipelineDeps = {
    repo,
    ai,
    sender: new FakeSender(),
    paths,
    getProfile: (): Profile => loadProfile(paths) ?? emptyProfile(),
    getSettings: () => loadSettings(paths),
    now: () => new Date(),
    openPage: async () => {
      throw new Error("no browser in bot tests");
    },
    vault: new Vault(paths),
    mail: { fetchSince: async () => [] },
    getSecrets: () => secrets,
  };

  const client = new FakeClient();
  const state: TelegramState = createTelegramState(paths);
  const replies: Parameters<Notifier["handleReply"]>[0][] = [];
  const callbacks: Parameters<Notifier["handleCallback"]>[0][] = [];
  const notifier: Notifier = {
    handleReply: async (r) => void replies.push(r),
    handleCallback: async (q) => void callbacks.push(q),
  };
  const sleeps: number[] = [];
  const hooks: { afterSleep?: (count: number) => void } = {};
  const clock = { ms: Date.parse("2026-12-04T10:00:00.000Z") };
  const bot = createBot({
    client,
    state,
    getSecrets: () => secrets,
    saveChatId: (id) => {
      savedChatIds.push(id);
      if (secrets !== null) secrets = { ...secrets, telegramChatId: id };
    },
    pipeline,
    fetchFn,
    notifier,
    now: () => new Date(clock.ms),
    sleep: async (ms) => {
      sleeps.push(ms);
      hooks.afterSleep?.(sleeps.length);
    },
  });
  return {
    bot,
    client,
    state,
    paths,
    repo,
    ai,
    pipeline,
    notifier,
    replies,
    callbacks,
    savedChatIds,
    clock,
    sleeps,
    hooks,
    fetched,
    secrets: () => secrets,
    setSecrets: (s: Secrets | null) => {
      secrets = s;
    },
  };
}

type Msg = NonNullable<TelegramUpdate["message"]>;
const text = (updateId: number, chatId: number, body: string, extra: Record<string, unknown> = {}): TelegramUpdate => ({
  update_id: updateId,
  message: { message_id: updateId * 10, chat: { id: chatId, type: "private" }, text: body, ...extra } as Msg,
});
const message = (updateId: number, chatId: number, fields: Record<string, unknown>): TelegramUpdate => ({
  update_id: updateId,
  message: { message_id: updateId * 10, chat: { id: chatId, type: "private" }, ...fields } as Msg,
});

const lastReply = (h: { client: FakeClient }): string => h.client.sent.at(-1)?.text ?? "";

describe("pairing", () => {
  test("the right code binds the chat, rotates the code, clears old message links and says Paired", async () => {
    const h = harness();
    const code = h.state.getPairingCode();
    h.state.rememberMessage(5, { jobId: 1, kind: "question" });
    h.state.addPendingDelivery(1);
    h.client.updates = [text(1, CHAT, `/start ${code}`)];
    await h.bot.pollOnce();
    expect(h.savedChatIds).toEqual([CHAT]);
    expect(h.client.sent).toEqual([{ chatId: CHAT, text: "Paired" }]);
    expect(h.state.getPairingCode()).not.toBe(code);
    expect(h.state.lookupMessage(5)).toBeUndefined();
    expect(h.state.listPendingDeliveries()).toEqual([]);
    expect(h.repo.list()).toHaveLength(0);
  });

  test("the code is compared case-insensitively and may carry the bot name", async () => {
    const h = harness();
    const code = h.state.getPairingCode();
    h.client.updates = [text(1, CHAT, `/start@JobAutomateBot ${code.toLowerCase()}`)];
    await h.bot.pollOnce();
    expect(h.savedChatIds).toEqual([CHAT]);
    expect(lastReply(h)).toBe("Paired");
  });

  test("a wrong code gets Wrong code, binds nothing and keeps the code", async () => {
    const h = harness();
    const code = h.state.getPairingCode();
    h.client.updates = [text(1, CHAT, "/start ABCDEFGH"), text(2, CHAT, `/start ${code}X`)];
    await h.bot.pollOnce();
    expect(h.client.sent.map((s) => s.text)).toEqual(["Wrong code", "Wrong code"]);
    expect(h.savedChatIds).toEqual([]);
    expect(h.state.getPairingCode()).toBe(code);
  });

  test("a bare /start while unpaired explains how to pair and binds nothing", async () => {
    const h = harness();
    h.client.updates = [text(1, CHAT, "/start")];
    await h.bot.pollOnce();
    expect(lastReply(h)).toMatch(/pairing code/i);
    expect(h.savedChatIds).toEqual([]);
  });

  test("other messages while unpaired are ignored: no reply, no job", async () => {
    const h = harness();
    h.client.updates = [text(1, CHAT, POST), message(2, CHAT, { sticker: { file_id: "s" } })];
    await h.bot.pollOnce();
    expect(h.client.sent).toEqual([]);
    expect(h.repo.list()).toHaveLength(0);
    expect(h.ai.triageCalls).toBe(0);
  });

  test("a code is single-use: the same code from another chat after pairing does nothing", async () => {
    const h = harness();
    const code = h.state.getPairingCode();
    h.client.updates = [text(1, CHAT, `/start ${code}`), text(2, 777, `/start ${code}`)];
    await h.bot.pollOnce();
    expect(h.savedChatIds).toEqual([CHAT]);
    expect(h.client.sent.map((s) => s.chatId)).toEqual([CHAT]);
  });

  test.each(["group", "supergroup", "channel"])(
    "/start <code> from a %s chat is ignored without a reply and without using the code (final review M-c)",
    async (type) => {
      const h = harness();
      const code = h.state.getPairingCode();
      h.client.updates = [
        { update_id: 1, message: { message_id: 10, chat: { id: -100123, type }, text: `/start ${code}` } },
        { update_id: 2, message: { message_id: 20, chat: { id: -100123, type }, text: "/start" } },
        { update_id: 3, message: { message_id: 30, chat: { id: -100123, type }, text: "/start WRONGCODE" } },
      ];
      await h.bot.pollOnce();
      expect(h.savedChatIds).toEqual([]);
      expect(h.client.sent).toEqual([]);
      expect(h.state.getPairingCode()).toBe(code);
      expect(h.state.getOffset()).toBe(4);

      // The code still works from the owner's private chat.
      h.client.updates = [text(5, CHAT, `/start ${code}`)];
      await h.bot.pollOnce();
      expect(h.savedChatIds).toEqual([CHAT]);
    },
  );

  test("a chat without a type is not a private chat and cannot pair", async () => {
    const h = harness();
    const code = h.state.getPairingCode();
    h.client.updates = [{ update_id: 1, message: { message_id: 10, chat: { id: CHAT }, text: `/start ${code}` } }];
    await h.bot.pollOnce();
    expect(h.savedChatIds).toEqual([]);
    expect(h.state.getPairingCode()).toBe(code);
  });

  test("with no saved setup at all the bot ignores every update", async () => {
    const h = harness({ secretsNull: true });
    const code = h.state.getPairingCode();
    h.client.updates = [text(1, CHAT, `/start ${code}`), text(2, CHAT, POST)];
    await h.bot.pollOnce();
    expect(h.client.sent).toEqual([]);
    expect(h.savedChatIds).toEqual([]);
    expect(h.repo.list()).toHaveLength(0);
  });

  test("unpairing on the setup page (chat id removed) makes the bot ignore the old chat again", async () => {
    const h = harness({ paired: true });
    h.setSecrets({ ...SECRETS });
    h.client.updates = [text(1, CHAT, POST)];
    await h.bot.pollOnce();
    expect(h.client.sent).toEqual([]);
    expect(h.repo.list()).toHaveLength(0);
  });
});

describe("authorisation once paired", () => {
  test("a stranger gets no reply and creates no job, whatever they send", async () => {
    const h = harness({ paired: true });
    const code = h.state.getPairingCode();
    h.state.rememberMessage(50, { jobId: 3, kind: "question" });
    h.client.updates = [
      text(1, 999, POST),
      text(2, 999, `/start ${code}`),
      text(3, 999, "yes", { reply_to_message: { message_id: 50 } }),
      message(4, 999, { photo: [{ file_id: "p1", file_size: 10 }] }),
      message(5, 999, { sticker: { file_id: "s" } }),
      { update_id: 6, callback_query: { id: "cb", from: { id: 999 }, data: "done:3", message: { message_id: 50, chat: { id: 999 } } } },
    ];
    await h.bot.pollOnce();
    expect(h.client.sent).toEqual([]);
    expect(h.client.answered).toEqual([]);
    expect(h.client.fileCalls).toEqual([]);
    expect(h.repo.list()).toHaveLength(0);
    expect(h.replies).toEqual([]);
    expect(h.callbacks).toEqual([]);
    expect(h.state.getOffset()).toBe(7);
  });
});

describe("intake from the bound chat", () => {
  test("a text post becomes a job, runs the pipeline and gets a summary without the post text", async () => {
    const h = harness({ paired: true });
    h.client.updates = [text(1, CHAT, POST)];
    await h.bot.pollOnce();
    const jobs = h.repo.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ sourceKind: "text", sourceText: POST, state: "practiced" });
    expect(h.ai.inputs[0]).toMatchObject({ kind: "text", text: POST });
    expect(h.client.sent).toHaveLength(1);
    const reply = lastReply(h);
    expect(h.client.sent[0]?.chatId).toBe(CHAT);
    expect(reply).toContain("Acme");
    expect(reply).toContain("React Developer");
    expect(reply).toContain("90");
    expect(reply).toMatch(/email:\s*practiced/i);
    expect(reply).toContain(`/jobs/${jobs[0]?.id}`);
    expect(reply).not.toContain("purple-monkey-dishwasher");
    expect(reply).not.toContain("hr@acme.com");
    expect(reply).not.toContain("Send your CV");
  });

  test("a forwarded message is handled like a text post", async () => {
    const h = harness({ paired: true });
    h.client.updates = [text(1, CHAT, POST, { forward_origin: { type: "user" }, forward_date: 1 })];
    await h.bot.pollOnce();
    expect(h.repo.list()).toHaveLength(1);
    expect(h.repo.list()[0]?.sourceKind).toBe("text");
  });

  test("a bare link is fetched and becomes a url job", async () => {
    const fetchedUrls: string[] = [];
    const h = harness({
      paired: true,
      fetchFn: async (url) => {
        fetchedUrls.push(url);
        return { ok: true, status: 200, text: async () => `<html><body>${POST}</body></html>` };
      },
    });
    h.client.updates = [text(1, CHAT, "https://jobs.example/opening/1")];
    await h.bot.pollOnce();
    expect(fetchedUrls).toEqual(["https://jobs.example/opening/1"]);
    expect(h.repo.list()[0]).toMatchObject({ sourceKind: "url", sourceUrl: "https://jobs.example/opening/1" });
    expect(h.repo.list()[0]?.sourceText).toContain("Acme is hiring");
  });

  test("text that merely contains a link is a text post and fetches nothing", async () => {
    const h = harness({ paired: true });
    h.client.updates = [text(1, CHAT, `${POST} Details: https://jobs.example/1`)];
    await h.bot.pollOnce();
    expect(h.fetched).toEqual([]);
    expect(h.repo.list()[0]?.sourceKind).toBe("text");
  });

  test("a LinkedIn link gets the friendly text, no network call and no job", async () => {
    const h = harness({ paired: true });
    h.client.updates = [text(1, CHAT, "https://www.linkedin.com/jobs/view/123")];
    await h.bot.pollOnce();
    expect(lastReply(h)).toBe("LinkedIn links cannot be read. Send the post text or a screenshot instead.");
    expect(h.fetched).toEqual([]);
    expect(h.repo.list()).toHaveLength(0);
  });

  test("a photo is downloaded (largest size, 5 MB cap) and becomes an image job with the caption as note", async () => {
    const h = harness({ paired: true });
    h.client.files.set("big", { filePath: "photos/file_1.jpg", size: 2000, bytes: new Uint8Array([1, 2, 3, 4]) });
    h.client.updates = [
      message(1, CHAT, {
        caption: "Acme hiring",
        photo: [
          { file_id: "small", width: 90, height: 90, file_size: 500 },
          { file_id: "big", width: 1280, height: 960, file_size: 2000 },
        ],
      }),
    ];
    await h.bot.pollOnce();
    expect(h.client.fileCalls).toEqual(["big"]);
    expect(h.client.downloads).toEqual([{ filePath: "photos/file_1.jpg", maxBytes: 5 * 1024 * 1024 }]);
    expect(h.ai.inputs[0]).toMatchObject({ kind: "image", mediaType: "image/jpeg", note: "Acme hiring" });
    expect(h.repo.list()[0]).toMatchObject({ sourceKind: "image", sourceText: "Acme hiring" });
    expect(lastReply(h)).toContain("Acme");
  });

  test("a screenshot sent as an image file (document) is handled like a photo", async () => {
    const h = harness({ paired: true });
    h.client.files.set("doc", { filePath: "documents/file_2.png", size: 10, bytes: new Uint8Array([9, 9]) });
    h.client.updates = [message(1, CHAT, { document: { file_id: "doc", mime_type: "image/png", file_size: 10 } })];
    await h.bot.pollOnce();
    expect(h.ai.inputs[0]).toMatchObject({ kind: "image", mediaType: "image/png" });
    expect(h.repo.list()).toHaveLength(1);
  });

  test("an unsupported image type (gif) is refused with the intake message", async () => {
    const h = harness({ paired: true });
    h.client.files.set("gif", { filePath: "documents/a.gif", size: 10, bytes: new Uint8Array([1]) });
    h.client.updates = [message(1, CHAT, { document: { file_id: "gif", mime_type: "image/gif", file_size: 10 } })];
    await h.bot.pollOnce();
    expect(lastReply(h)).toMatch(/PNG, JPEG or WebP/);
    expect(h.repo.list()).toHaveLength(0);
  });

  test.each([
    ["sticker", { sticker: { file_id: "s" } }],
    ["voice", { voice: { file_id: "v", duration: 3 } }],
    ["video", { video: { file_id: "v", duration: 3 } }],
    ["pdf document", { document: { file_id: "d", mime_type: "application/pdf" } }],
    ["document without a type", { document: { file_id: "d" } }],
    ["contact", { contact: { phone_number: "1", first_name: "x" } }],
  ])("a %s gets the help text and no job", async (_name, fields) => {
    const h = harness({ paired: true });
    h.client.updates = [message(1, CHAT, fields)];
    await h.bot.pollOnce();
    expect(lastReply(h)).toBe(HELP_TEXT);
    expect(HELP_TEXT).toContain("Send the job post as text, a link or a screenshot");
    expect(h.repo.list()).toHaveLength(0);
    expect(h.client.fileCalls).toEqual([]);
  });

  test("/help, /start and other commands from the bound chat get the help text, not a job", async () => {
    const h = harness({ paired: true });
    h.client.updates = [text(1, CHAT, "/help"), text(2, CHAT, "/start"), text(3, CHAT, "/start SOMECODE"), text(4, CHAT, "/whatever")];
    await h.bot.pollOnce();
    expect(h.client.sent.map((s) => s.text)).toEqual([HELP_TEXT, HELP_TEXT, HELP_TEXT, HELP_TEXT]);
    expect(h.repo.list()).toHaveLength(0);
    expect(h.ai.triageCalls).toBe(0);
  });

  test("a message with only spaces gets the intake message and no job", async () => {
    const h = harness({ paired: true });
    h.client.updates = [text(1, CHAT, "   ")];
    await h.bot.pollOnce();
    expect(lastReply(h)).toMatch(/Nothing to read/);
    expect(h.repo.list()).toHaveLength(0);
  });

  test("text over 50,000 characters is refused politely and creates no job", async () => {
    const h = harness({ paired: true });
    h.client.updates = [text(1, CHAT, "a".repeat(50_001))];
    await h.bot.pollOnce();
    expect(lastReply(h)).toMatch(/very long/i);
    expect(h.repo.list()).toHaveLength(0);
    expect(h.ai.triageCalls).toBe(0);
  });

  test("a photo declared larger than 5 MB is refused before any download", async () => {
    const h = harness({ paired: true });
    h.client.updates = [message(1, CHAT, { photo: [{ file_id: "huge", file_size: 5 * 1024 * 1024 + 1 }] })];
    await h.bot.pollOnce();
    expect(lastReply(h)).toMatch(/5 MB/);
    expect(h.client.fileCalls).toEqual([]);
    expect(h.client.downloads).toEqual([]);
    expect(h.repo.list()).toHaveLength(0);
  });

  test("a photo whose real size (from getFile) is over 5 MB is refused before the download", async () => {
    const h = harness({ paired: true });
    h.client.files.set("p", { filePath: "photos/x.jpg", size: 6 * 1024 * 1024, bytes: new Uint8Array([1]) });
    h.client.updates = [message(1, CHAT, { photo: [{ file_id: "p" }] })];
    await h.bot.pollOnce();
    expect(lastReply(h)).toMatch(/5 MB/);
    expect(h.client.downloads).toEqual([]);
    expect(h.repo.list()).toHaveLength(0);
  });

  test("a download that fails gets a friendly message and creates no job", async () => {
    const h = harness({ paired: true });
    h.client.files.set("p", { filePath: "photos/x.jpg", size: 10, bytes: new Uint8Array([1]) });
    h.client.downloadError = new TelegramError("network", "The file download was interrupted");
    h.client.updates = [message(1, CHAT, { photo: [{ file_id: "p", file_size: 10 }] })];
    await h.bot.pollOnce();
    expect(lastReply(h)).toMatch(/could not download/i);
    expect(h.repo.list()).toHaveLength(0);
    expect(h.state.getOffset()).toBe(2);
  });

  test("the summary is remembered as the job's message, so the notifier knows the job came from Telegram", async () => {
    const h = harness({ paired: true });
    h.client.updates = [text(1, CHAT, POST)];
    await h.bot.pollOnce();
    const job = h.repo.list()[0];
    expect(job).toBeDefined();
    // The fake client numbers its messages from 1000; the summary is the only message sent.
    expect(h.client.sent).toHaveLength(1);
    expect(h.state.lookupMessage(1000)).toEqual({ jobId: job?.id, kind: "summary" });
    expect(h.state.jobHasMessages(job?.id ?? -1)).toBe(true);
  });

  test("a failed job's summary is remembered too, and a message that is not a job leaves no record", async () => {
    const h = harness({ paired: true });
    h.pipeline.ai.triage = async () => {
      throw new SetupRequiredError();
    };
    h.client.updates = [text(1, CHAT, POST), text(2, CHAT, "https://www.linkedin.com/jobs/view/123")];
    await h.bot.pollOnce();
    const job = h.repo.list()[0];
    expect(h.state.lookupMessage(1000)).toEqual({ jobId: job?.id, kind: "summary" });
    // The LinkedIn rejection (second message) belongs to no job.
    expect(h.state.lookupMessage(1001)).toBeUndefined();
  });

  test("a job that fails in the pipeline still gets a summary with the state and a safe reason", async () => {
    const h = harness({ paired: true });
    h.pipeline.ai.triage = async () => {
      throw new SetupRequiredError();
    };
    h.client.updates = [text(1, CHAT, POST)];
    await h.bot.pollOnce();
    expect(h.repo.list()[0]?.state).toBe("failed");
    expect(lastReply(h)).toMatch(/failed/i);
    expect(lastReply(h)).toContain("Finish setup first.");
    expect(lastReply(h)).not.toContain("purple-monkey-dishwasher");
  });
});

describe("replies and buttons go to the notifier", () => {
  test("a reply to a tracked message is delegated and creates no job", async () => {
    const h = harness({ paired: true });
    h.state.rememberMessage(50, { jobId: 3, kind: "question" });
    h.client.updates = [text(1, CHAT, "five years", { reply_to_message: { message_id: 50 } })];
    await h.bot.pollOnce();
    expect(h.replies).toEqual([
      { chatId: CHAT, messageId: 10, replyToMessageId: 50, text: "five years", ref: { jobId: 3, kind: "question" } },
    ]);
    expect(h.repo.list()).toHaveLength(0);
    expect(h.client.sent).toEqual([]);
  });

  test("a reply to a message the bot does not remember gets a hint and creates no job (final review M-b)", async () => {
    const h = harness({ paired: true });
    h.client.updates = [text(1, CHAT, "yes", { reply_to_message: { message_id: 51 } })];
    await h.bot.pollOnce();
    expect(h.replies).toEqual([]);
    expect(h.repo.list()).toHaveLength(0);
    expect(h.ai.triageCalls).toBe(0);
    expect(h.client.sent).toEqual([
      { chatId: CHAT, text: "I don't remember that message — send the job post again, or answer from the job page" },
    ]);
    expect(h.state.getOffset()).toBe(2);
  });

  test("a forwarded post that is not a reply is still a normal new post", async () => {
    const h = harness({ paired: true });
    h.client.updates = [text(1, CHAT, POST, { forward_origin: { type: "user" } })];
    await h.bot.pollOnce();
    expect(h.repo.list()).toHaveLength(1);
  });

  test("a plain message is never an answer, even while a question is pending", async () => {
    const h = harness({ paired: true });
    h.state.rememberMessage(50, { jobId: 3, kind: "question" });
    h.client.updates = [text(1, CHAT, POST)];
    await h.bot.pollOnce();
    expect(h.replies).toEqual([]);
    expect(h.repo.list()).toHaveLength(1);
  });

  test("a callback query from the bound chat is delegated", async () => {
    const h = harness({ paired: true });
    h.client.updates = [
      { update_id: 1, callback_query: { id: "cb1", from: { id: 5 }, data: "done:3", message: { message_id: 60, chat: { id: CHAT } } } },
    ];
    await h.bot.pollOnce();
    expect(h.callbacks).toEqual([{ id: "cb1", chatId: CHAT, messageId: 60, data: "done:3" }]);
  });

  test("a callback query without data or message is answered and ignored", async () => {
    const h = harness({ paired: true });
    h.client.updates = [
      { update_id: 1, callback_query: { id: "cb1", from: { id: 5 }, message: { message_id: 60, chat: { id: CHAT } } } },
      { update_id: 2, callback_query: { id: "cb2", from: { id: 5 }, data: "x" } },
    ];
    await h.bot.pollOnce();
    expect(h.callbacks).toEqual([]);
    expect(h.client.answered).toEqual(["cb1"]);
  });
});

describe("offset and errors", () => {
  test("the offset moves past each handled update and is stored", async () => {
    const h = harness({ paired: true });
    h.client.updates = [text(5, CHAT, POST), text(6, CHAT, "/help")];
    await h.bot.pollOnce();
    expect(h.client.offsets).toEqual([0]);
    expect(h.state.getOffset()).toBe(7);
    await h.bot.pollOnce();
    expect(h.client.offsets).toEqual([0, 7]);
  });

  test("the offset is saved after every update, not once at the end", async () => {
    const h = harness({ paired: true });
    const seen: number[] = [];
    h.notifier.handleCallback = async () => {
      seen.push(h.state.getOffset());
    };
    h.client.updates = [
      { update_id: 8, callback_query: { id: "a", data: "x", message: { message_id: 1, chat: { id: CHAT } } } },
      { update_id: 9, callback_query: { id: "b", data: "y", message: { message_id: 1, chat: { id: CHAT } } } },
    ];
    await h.bot.pollOnce();
    expect(seen).toEqual([0, 9]);
    expect(h.state.getOffset()).toBe(10);
  });

  test("a failing state write does not replay the update on the next poll", async () => {
    const h = harness({ paired: true });
    const realSet = h.state.setOffset.bind(h.state);
    let failWrites = true;
    h.state.setOffset = (n: number) => {
      if (failWrites) throw new Error("EPERM: file locked");
      realSet(n);
    };
    h.client.updates = [text(5, CHAT, POST)];
    await h.bot.pollOnce();
    expect(h.repo.list()).toHaveLength(1);
    failWrites = false;
    await h.bot.pollOnce();
    expect(h.client.offsets).toEqual([0, 6]);
    expect(h.repo.list()).toHaveLength(1);
  });

  describe("a quiet week", () => {
    const DAY = 24 * 60 * 60 * 1000;

    test("after 7 quiet days the next poll starts again from offset 0 and picks up a low random id", async () => {
      const h = harness({ paired: true });
      h.client.updates = [text(5_000_000, CHAT, POST)];
      await h.bot.pollOnce();
      expect(h.state.getOffset()).toBe(5_000_001);

      h.clock.ms += 7 * DAY;
      h.client.updates = [text(42, CHAT, "/help")];
      await h.bot.pollOnce();
      expect(h.client.offsets).toEqual([0, 0]);
      expect(h.client.sent.at(-1)?.text).toBe(HELP_TEXT);
      expect(h.state.getOffset()).toBe(43);
    });

    test("after 1 quiet day the normal offset is used", async () => {
      const h = harness({ paired: true });
      h.client.updates = [text(5, CHAT, POST)];
      await h.bot.pollOnce();
      h.clock.ms += DAY;
      await h.bot.pollOnce();
      expect(h.client.offsets).toEqual([0, 6]);
      expect(h.state.getOffset()).toBe(6);
    });

    test("the reset replays nothing Telegram already confirmed, and happens once per quiet spell", async () => {
      const h = harness({ paired: true });
      h.client.updates = [text(5, CHAT, POST)];
      await h.bot.pollOnce();
      await h.bot.pollOnce(); // confirms update 5 (offset 6): the fake no longer serves it
      h.clock.ms += 8 * DAY;
      await h.bot.pollOnce(); // reset to 0; the fake models Telegram and serves only unconfirmed updates
      await h.bot.pollOnce();
      expect(h.client.offsets).toEqual([0, 6, 0, 0]);
      expect(h.repo.list()).toHaveLength(1);
    });

    test("a state with an offset but no recorded time (older file) is reset once", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-bot-"));
      tmpDirs.push(dir);
      const first = harness({ paired: true, dir });
      first.state.setOffset(9);
      const file = first.paths.telegramStateFile;
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      delete raw.lastUpdateAt;
      fs.writeFileSync(file, JSON.stringify(raw));

      const second = harness({ paired: true, dir });
      await second.bot.pollOnce();
      await second.bot.pollOnce();
      expect(second.client.offsets).toEqual([0, 0]);
    });

    test("a fresh state (offset 0) is not reset and nothing is stored for it", async () => {
      const h = harness({ paired: true });
      await h.bot.pollOnce();
      expect(h.client.offsets).toEqual([0]);
      expect(h.state.getOffset()).toBe(0);
    });
  });

  test("a restart does not replay handled updates", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-bot-"));
    tmpDirs.push(dir);
    const first = harness({ paired: true, dir });
    first.client.updates = [text(1, CHAT, POST)];
    await first.bot.pollOnce();
    expect(first.repo.list()).toHaveLength(1);

    const second = harness({ paired: true, dir });
    second.client.updates = first.client.updates;
    await second.bot.pollOnce();
    expect(second.client.offsets).toEqual([2]);
    expect(second.repo.list()).toHaveLength(0);
    expect(second.client.sent).toEqual([]);
  });

  test("an update that throws is logged without its content, skipped, and the offset still advances", async () => {
    const h = harness({ paired: true });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    h.notifier.handleCallback = async () => {
      throw new Error("TOP-SECRET-TEXT in the message");
    };
    h.client.updates = [
      { update_id: 1, callback_query: { id: "a", data: "x", message: { message_id: 1, chat: { id: CHAT } } } },
      text(2, CHAT, POST),
    ];
    await h.bot.pollOnce();
    expect(h.repo.list()).toHaveLength(1);
    expect(h.state.getOffset()).toBe(3);
    expect(log).toHaveBeenCalled();
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).not.toContain("TOP-SECRET-TEXT");
    expect(logged).not.toContain("purple-monkey-dishwasher");
  });

  test("a failed reply send is logged and skipped like any other update failure", async () => {
    const h = harness({ paired: true });
    vi.spyOn(console, "error").mockImplementation(() => {});
    h.client.sendMessage = async () => {
      throw new TelegramError("network", "Could not reach Telegram (sendMessage)");
    };
    h.client.updates = [text(1, CHAT, "/help"), text(2, CHAT, "/help")];
    await h.bot.pollOnce();
    expect(h.state.getOffset()).toBe(3);
  });

  test("a updates with no message or callback (for example only an id) are skipped and passed", async () => {
    const h = harness({ paired: true });
    h.client.updates = [{ update_id: 3 }];
    await h.bot.pollOnce();
    expect(h.client.sent).toEqual([]);
    expect(h.state.getOffset()).toBe(4);
  });

  test("an aborted poll is not a failure: pollOnce resolves quietly and the offset is untouched", async () => {
    const h = harness({ paired: true });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    h.client.script = [];
    const ctrl = new AbortController();
    const done = h.bot.pollOnce(ctrl.signal);
    ctrl.abort();
    await expect(done).resolves.toBeUndefined();
    expect(log).not.toHaveBeenCalled();
    expect(h.state.getOffset()).toBe(0);
  });

  test("a failed poll that was not aborted rejects so run can back off", async () => {
    const h = harness({ paired: true });
    h.client.script = [new TelegramError("network", "Could not reach Telegram (getUpdates)")];
    await expect(h.bot.pollOnce(new AbortController().signal)).rejects.toBeInstanceOf(TelegramError);
  });

  test("an abort between two updates of one batch stops handling the rest, which stay unread", async () => {
    const h = harness({ paired: true });
    const ctrl = new AbortController();
    h.notifier.handleCallback = async () => ctrl.abort();
    h.client.updates = [
      { update_id: 1, callback_query: { id: "a", data: "x", message: { message_id: 1, chat: { id: CHAT } } } },
      text(2, CHAT, POST),
    ];
    await h.bot.pollOnce(ctrl.signal);
    expect(h.repo.list()).toHaveLength(0);
    expect(h.state.getOffset()).toBe(2);
  });
});

describe("run", () => {
  const net = () => new TelegramError("network", "Could not reach Telegram (getUpdates)");

  test("backs off 1 s, 2 s, 4 s ... up to 60 s on errors, then goes back to 1 s after a good poll", async () => {
    const h = harness({ paired: true });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ctrl = new AbortController();
    h.client.script = [net(), net(), net(), net(), net(), net(), net(), net(), [], net()];
    h.hooks.afterSleep = (count) => {
      if (count === 9) ctrl.abort();
    };
    await h.bot.run(ctrl.signal);
    expect(h.sleeps).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 1000]);
  });

  test("handles updates, keeps polling, and stops quietly on abort", async () => {
    const h = harness({ paired: true });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const ctrl = new AbortController();
    h.client.script = [[text(1, CHAT, POST)], [text(2, CHAT, "/help")]];
    const run = h.bot.run(ctrl.signal);
    await vi.waitFor(() => expect(h.client.sent).toHaveLength(2));
    ctrl.abort();
    await expect(run).resolves.toBeUndefined();
    expect(h.state.getOffset()).toBe(3);
    expect(h.sleeps).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });

  test("returns at once when the signal is already aborted", async () => {
    const h = harness({ paired: true });
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(h.bot.run(ctrl.signal)).resolves.toBeUndefined();
    expect(h.client.offsets).toEqual([]);
  });

  test("an error is logged by kind only; a rejected token is called out", async () => {
    const h = harness({ paired: true });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const ctrl = new AbortController();
    h.client.script = [new TelegramError("unauthorized", "Telegram rejected the bot token: Unauthorized")];
    h.hooks.afterSleep = () => ctrl.abort();
    await h.bot.run(ctrl.signal);
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toMatch(/token/i);
    expect(logged).not.toContain("Unauthorized");
  });

  test("the real sleep ends as soon as the signal aborts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-bot-"));
    tmpDirs.push(dir);
    const h = harness({ paired: true, dir });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const client = new FakeClient();
    client.script = [net()];
    const bot = createBot({
      client,
      state: createTelegramState(resolvePaths(dir)),
      getSecrets: () => h.secrets(),
      saveChatId: () => {},
      pipeline: h.pipeline,
      fetchFn: async () => {
        throw new Error("none");
      },
      notifier: h.notifier,
    });
    const ctrl = new AbortController();
    const started = Date.now();
    const run = bot.run(ctrl.signal);
    await vi.waitFor(() => expect(client.offsets).toHaveLength(1));
    ctrl.abort();
    await run;
    expect(Date.now() - started).toBeLessThan(900);
  });
});

describe("formatSummary", () => {
  const job = (overrides: Partial<JobRow>): JobRow => ({
    id: 7,
    sourceKind: "text",
    sourceText: "SECRET POST TEXT",
    sourceUrl: null,
    dedupKey: null,
    state: "needs_user",
    reason: "form: captcha",
    triageJson: JSON.stringify(triage({ company: "Globex", role: "Engineer", fitScore: 71.6 })),
    pendingQuestion: null,
    pendingData: JSON.stringify({
      kind: "channels",
      channels: { email: { state: "skipped", reason: "no_valid_recipient" }, form: { state: "needs_user", reason: "captcha" } },
    }),
    factCheckRounds: 0,
    remindedAt: null,
    origin: "user",
    stateChangedAt: null,
    createdAt: "2026-12-04T00:00:00.000Z",
    updatedAt: "2026-12-04T00:00:00.000Z",
    ...overrides,
  });

  test("lists company, role, rounded fit, each channel's outcome and the local job path", () => {
    const s = formatSummary(job({}));
    expect(s).toContain("Globex");
    expect(s).toContain("Engineer");
    expect(s).toMatch(/72/);
    expect(s).toMatch(/email:\s*skipped \(no_valid_recipient\)/i);
    expect(s).toMatch(/form:\s*needs_user \(captcha\)/i);
    expect(s).toContain("/jobs/7");
    expect(s).not.toContain("SECRET POST TEXT");
    expect(s).not.toContain("purple-monkey-dishwasher");
  });

  test("a Naukri job shows its portal state next to the email line, and the job reason is not repeated", () => {
    const s = formatSummary(
      job({
        state: "ready",
        reason: "portal_queued",
        pendingData: JSON.stringify({
          kind: "channels",
          channels: {
            email: { state: "skipped", reason: "no_valid_recipient" },
            portal: { state: "ready", reason: "portal_queued", url: "https://www.naukri.com/job-listings-x-1" },
          },
        }),
      }),
    );
    const lines = s.split("\n");
    expect(lines).toContain("Email: skipped (no_valid_recipient)");
    expect(lines).toContain("Naukri: ready (portal_queued)");
    expect(lines).toContain("Status: ready");
    expect(lines.indexOf("Email: skipped (no_valid_recipient)")).toBeLessThan(lines.indexOf("Naukri: ready (portal_queued)"));
    expect(lines.indexOf("Naukri: ready (portal_queued)")).toBeLessThan(lines.indexOf("Job page: /jobs/7"));
    expect(s).not.toContain("https://www.naukri.com");
  });

  test("a job with only a portal memo shows one Naukri line and no duplicate job reason", () => {
    const s = formatSummary(
      job({
        state: "failed",
        reason: "portal: portal_interrupted",
        pendingData: JSON.stringify({ kind: "channels", channels: { portal: { state: "failed", reason: "portal_interrupted", url: "" } } }),
      }),
    );
    expect(s.split("\n").filter((l) => l.startsWith("Naukri:"))).toEqual(["Naukri: failed (portal_interrupted)"]);
    expect(s).toContain("Status: failed");
    expect(s).not.toContain("portal: portal_interrupted");
  });

  test("a dropped low-fit job shows the short reason code, not the model's explanation", () => {
    const s = formatSummary(job({ state: "dropped", reason: "low_fit: Too junior because of purple-monkey-dishwasher", pendingData: null }));
    expect(s).toMatch(/dropped/i);
    expect(s).toMatch(/low_fit/);
    expect(s).not.toContain("purple-monkey-dishwasher");
  });

  test("a job without triage still gets a short summary", () => {
    const s = formatSummary(job({ triageJson: null, state: "failed", reason: "Could not reach Claude. Check the internet connection and retry.", pendingData: null }));
    expect(s).toMatch(/failed/i);
    expect(s).toContain("Could not reach Claude");
    expect(s).toContain("/jobs/7");
  });

  test("a job waiting for an answer says so", () => {
    const s = formatSummary(job({ state: "needs_input", reason: null, pendingQuestion: "What is your notice period?", pendingData: null }));
    expect(s).toMatch(/needs_input/);
  });

  test("a very long company or reason is cut so the summary stays short", () => {
    const long = "x".repeat(5000);
    const s = formatSummary(
      job({ triageJson: JSON.stringify(triage({ company: long, role: long })), reason: long, state: "failed", pendingData: null }),
    );
    expect(s.length).toBeLessThan(1000);
  });

  test("broken pending data or triage JSON does not throw", () => {
    expect(() => formatSummary(job({ triageJson: "{nope", pendingData: "[]" }))).not.toThrow();
  });
});
