import crypto from "node:crypto";
import { z } from "zod";
import { TriageSchema } from "../ai/types.js";
import type { Secrets } from "../config/secrets.js";
import type { JobRow } from "../db/jobs.js";
import { IntakeError, normaliseIntake, type FetchFn, type ImageMediaType, type JobInput } from "../intake/intake.js";
import { processJob, type PipelineDeps } from "../pipeline/processJob.js";
import { TelegramError, type TelegramClient, type TelegramUpdate } from "./client.js";
import type { MessageRef, TelegramState } from "./state.js";

/**
 * The Telegram bot loop: pairing (D2), authorisation, and turning messages into jobs (D3).
 *
 * Only one chat is ever served: the one bound by `/start <pairing code>`. Updates from any other chat
 * are dropped without a reply, so a stranger who finds the bot learns nothing. Question replies and
 * button presses from the bound chat are handed to the notifier (Task 4).
 *
 * Nothing here logs message text, file names, the bot token or a pairing code: failures are logged
 * by error kind only.
 */

/** Sent for anything that is not a job post, and for commands. */
export const HELP_TEXT = "Send the job post as text, a link or a screenshot.";

const PAIR_HINT = "To pair this chat, send /start followed by the pairing code shown on the setup page.";
const WRONG_CODE = "Wrong code";
const UNKNOWN_REPLY = "I don't remember that message — send the job post again, or answer from the job page";
const PAIRED = "Paired";
const IMAGE_TOO_LARGE = "That image is too large. Send a screenshot under 5 MB.";
const DOWNLOAD_FAILED = "Could not download that image. It must be under 5 MB. Send it again or paste the text instead.";

const POLL_TIMEOUT_SEC = 30;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/**
 * Telegram picks a random next update id after a week without updates, so an offset older than this is
 * not trusted. Six days leaves a day of margin.
 */
const QUIET_RESET_MS = 6 * 24 * 60 * 60 * 1000;
const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 60_000;

/** Handles what the bound chat sends back about questions and hand-offs. Implemented by Task 4. */
export type Notifier = {
  /** The user replied (Telegram "reply to") to a message the bot remembers; `ref` says which job and kind. */
  handleReply(reply: {
    chatId: number;
    messageId: number;
    replyToMessageId: number;
    text: string;
    ref: MessageRef;
  }): Promise<void>;
  /** The user pressed an inline button; `data` is the button's callback data. */
  handleCallback(query: { id: string; chatId: number; messageId: number; data: string }): Promise<void>;
};

export type BotDeps = {
  client: TelegramClient;
  state: TelegramState;
  getSecrets(): Secrets | null;
  /** Stores the bound chat id in the secrets file (and tells the rest of the app). */
  saveChatId(id: number): void;
  pipeline: PipelineDeps;
  fetchFn: FetchFn;
  notifier: Notifier;
  /** The clock; tests pass a fake. Defaults to the system time. */
  now?: () => Date;
  /** Waits `ms`, ending early when the signal aborts. Tests pass a fake; the default uses a timer. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

export type Bot = {
  /** One long poll: fetches updates and handles them. Resolves quietly when `signal` aborts. */
  pollOnce(signal?: AbortSignal): Promise<void>;
  /** Polls until `signal` aborts, backing off (1 s up to 60 s) after errors. */
  run(signal: AbortSignal): Promise<void>;
};

type Message = NonNullable<TelegramUpdate["message"]>;
type CallbackQuery = NonNullable<TelegramUpdate["callback_query"]>;

type ImageRef = { fileId: string; declaredSize: number | undefined; mediaType: string };

const START_COMMAND = /^\/start(?:@\w+)?(?:\s+(\S+))?$/i;
const ANY_COMMAND = /^\/[A-Za-z0-9_]+(?:@\w+)?(?:\s|$)/;

function codesMatch(given: string, expected: string): boolean {
  const a = Buffer.from(given.trim().toUpperCase());
  const b = Buffer.from(expected.toUpperCase());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** The largest photo size, or an image sent as a file; null for everything else. */
function imageOf(msg: Message): ImageRef | null {
  if (msg.photo !== undefined && msg.photo.length > 0) {
    const area = (p: { width?: number | undefined; height?: number | undefined }) => (p.width ?? 0) * (p.height ?? 0);
    const largest = msg.photo.reduce((best, p) => (area(p) >= area(best) ? p : best));
    // Telegram always converts photos to JPEG.
    return { fileId: largest.file_id, declaredSize: largest.file_size, mediaType: "image/jpeg" };
  }
  const doc = msg.document;
  if (doc?.mime_type !== undefined && doc.mime_type.toLowerCase().startsWith("image/")) {
    return { fileId: doc.file_id, declaredSize: doc.file_size, mediaType: doc.mime_type };
  }
  return null;
}

function clip(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

const ChannelMemo = z.looseObject({ state: z.string(), reason: z.string().nullable().optional() });
// Only the channel memo is read here; processJob.ts owns the full shape of pending_data.
const PendingChannelsSchema = z.looseObject({
  channels: z.looseObject({ email: ChannelMemo.optional(), form: ChannelMemo.optional(), portal: ChannelMemo.optional() }).optional(),
});

function parseJson(json: string | null): unknown {
  if (json === null) return undefined;
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/**
 * The one-message reply after a job ran (D3): company, role, fit, the outcome of each channel and the
 * local job page. The job post itself is never echoed, and neither is the model's fit explanation.
 */
export function formatSummary(job: JobRow): string {
  const triage = TriageSchema.safeParse(parseJson(job.triageJson));
  const channels = PendingChannelsSchema.safeParse(parseJson(job.pendingData));
  const memos = channels.success ? channels.data.channels : undefined;
  const lines: string[] = [];

  if (triage.success) {
    const { company, role, fitScore } = triage.data;
    lines.push(`${clip(company, 100) || "Unknown company"} - ${clip(role, 100) || "Unknown role"}`);
    const fit = Number.isNaN(fitScore) ? 0 : Math.min(100, Math.max(0, fitScore));
    lines.push(`Fit: ${Math.round(fit)}/100`);
  } else {
    lines.push("Job post received");
  }

  const reason = job.reason === null ? "" : job.reason.startsWith("low_fit:") ? "low_fit" : clip(job.reason, 120);
  // With per-channel lines those carry the reasons; the job's own reason only adds to the picture without them.
  const showReason = reason !== "" && memos?.email === undefined && memos?.form === undefined && memos?.portal === undefined;
  lines.push(`Status: ${job.state}${showReason ? ` (${reason})` : ""}`);

  for (const [label, memo] of [["Email", memos?.email], ["Form", memos?.form], ["Naukri", memos?.portal]] as const) {
    if (memo === undefined) continue;
    const why = memo.reason ? ` (${clip(memo.reason, 120)})` : "";
    lines.push(`${label}: ${clip(memo.state, 30)}${why}`);
  }

  lines.push(`Job page: /jobs/${job.id}`);
  return lines.join("\n");
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** Error kind and code frames only: the message of an error can quote the user's text or a URL. */
function describeError(err: unknown): string {
  if (err instanceof TelegramError) return `TelegramError/${err.code}`;
  return err instanceof Error ? err.name : typeof err;
}

function logFailure(what: string, err: unknown): void {
  const frames = (err instanceof Error ? (err.stack ?? "") : "")
    .split("\n")
    .filter((line) => line.trimStart().startsWith("at "))
    .slice(0, 4);
  console.error(`${what} (${describeError(err)}).`, frames.join("\n"));
}

export function createBot(deps: BotDeps): Bot {
  const { client, state, notifier } = deps;
  const sleep = deps.sleep ?? abortableSleep;
  const now = deps.now ?? (() => new Date());

  const say = (chatId: number, text: string) => client.sendMessage(chatId, text);

  /**
   * `/start <code>` while nobody is paired. Any other message from a stranger is ignored. Only a
   * private chat can pair: a group would let every member create jobs and press hand-off buttons,
   * so `/start` from a group, supergroup or channel is ignored and does not use up the code.
   */
  async function pairing(chatId: number, msg: Message): Promise<void> {
    if (msg.chat.type !== "private") return;
    const start = msg.text === undefined ? null : START_COMMAND.exec(msg.text.trim());
    if (start === null) return;
    const code = start[1];
    if (code === undefined) {
      await say(chatId, PAIR_HINT);
      return;
    }
    if (!codesMatch(code, state.getPairingCode())) {
      await say(chatId, WRONG_CODE);
      return;
    }
    // Links to messages of an earlier chat must not carry over to the new one.
    state.clearChatLinks();
    deps.saveChatId(chatId);
    // The code is single-use.
    state.rotatePairingCode();
    await say(chatId, PAIRED);
  }

  async function downloadImage(image: ImageRef): Promise<{ mediaType: string; bytes: Uint8Array } | string> {
    if (image.declaredSize !== undefined && image.declaredSize > MAX_IMAGE_BYTES) return IMAGE_TOO_LARGE;
    try {
      const file = await client.getFile(image.fileId);
      if (file.size !== undefined && file.size > MAX_IMAGE_BYTES) return IMAGE_TOO_LARGE;
      return { mediaType: image.mediaType, bytes: await client.downloadFile(file.filePath, MAX_IMAGE_BYTES) };
    } catch (err) {
      if (err instanceof TelegramError) return DOWNLOAD_FAILED;
      throw err;
    }
  }

  async function runJob(chatId: number, input: JobInput): Promise<void> {
    const { repo } = deps.pipeline;
    const job = repo.insertJob({
      sourceKind: input.kind === "image" ? "image" : input.url ? "url" : "text",
      sourceText: input.kind === "image" ? input.note : input.text,
      sourceUrl: input.kind === "text" ? input.url : null,
    });
    const done = await processJob(job.id, input, deps.pipeline);
    const sent = await say(chatId, formatSummary(done));
    // The notifier sends later outcomes (a retry, a daily-sweep send, an expiry) only for jobs the chat
    // has heard about: this record is how a job that came from Telegram becomes one of them.
    state.rememberMessage(sent.messageId, { jobId: job.id, kind: "summary" });
  }

  async function intake(chatId: number, msg: Message): Promise<void> {
    const body = msg.text ?? msg.caption ?? "";
    const image = imageOf(msg);
    let raw: { text: string; image?: { mediaType: string; bytes: Uint8Array } };
    if (image !== null) {
      const downloaded = await downloadImage(image);
      if (typeof downloaded === "string") {
        await say(chatId, downloaded);
        return;
      }
      raw = { text: body, image: downloaded };
    } else if (msg.text !== undefined) {
      raw = { text: body };
    } else {
      await say(chatId, HELP_TEXT);
      return;
    }

    let input: JobInput;
    try {
      input = await normaliseIntake(raw, deps.fetchFn);
    } catch (err) {
      if (!(err instanceof IntakeError)) throw err;
      // The intake messages are written for the user (LinkedIn, too long, unsupported image, ...).
      await say(chatId, err.message);
      return;
    }
    await runJob(chatId, input);
  }

  async function fromBoundChat(chatId: number, msg: Message): Promise<void> {
    const replyTo = msg.reply_to_message?.message_id;
    if (replyTo !== undefined) {
      const ref = state.lookupMessage(replyTo);
      if (ref !== undefined) {
        await notifier.handleReply({
          chatId,
          messageId: msg.message_id,
          replyToMessageId: replyTo,
          text: msg.text ?? msg.caption ?? "",
          ref,
        });
        return;
      }
      // Older than the newest 500, sent before an Unpair, or its link was never saved: treating the
      // reply ("yes", "5 years") as a job post would run triage on it and leave a junk job.
      await say(chatId, UNKNOWN_REPLY);
      return;
    }
    if (msg.text !== undefined && ANY_COMMAND.test(msg.text.trimStart())) {
      await say(chatId, HELP_TEXT);
      return;
    }
    await intake(chatId, msg);
  }

  async function fromCallback(query: CallbackQuery, boundChat: number | undefined): Promise<void> {
    const chatId = query.message?.chat.id;
    if (boundChat === undefined || query.message === undefined || chatId !== boundChat) return;
    if (query.data === undefined) {
      await client.answerCallbackQuery(query.id);
      return;
    }
    await notifier.handleCallback({ id: query.id, chatId, messageId: query.message.message_id, data: query.data });
  }

  async function handleUpdate(update: TelegramUpdate): Promise<void> {
    // Read on every update: the setup page can pair or unpair while the bot is running.
    const secrets = deps.getSecrets();
    if (secrets === null) return;
    const boundChat = secrets.telegramChatId;
    if (update.callback_query !== undefined) return fromCallback(update.callback_query, boundChat);
    const msg = update.message;
    if (msg === undefined) return;
    if (boundChat === undefined) return pairing(msg.chat.id, msg);
    if (msg.chat.id !== boundChat) return;
    return fromBoundChat(msg.chat.id, msg);
  }

  // The offset is kept in memory and only mirrored to disk: if the state file cannot be written
  // (on Windows an antivirus or indexer can briefly lock it), updates must still never be replayed.
  let memoryOffset: number | null = null;
  const currentOffset = (): number => {
    if (memoryOffset !== null) return memoryOffset;
    try {
      memoryOffset = state.getOffset();
    } catch (err) {
      logFailure("Telegram offset could not be read; starting from the newest updates", err);
      memoryOffset = 0;
    }
    return memoryOffset;
  };
  // When the offset last moved: undefined = not loaded yet, null = never recorded.
  let memoryLastUpdateMs: number | null | undefined;
  const lastUpdateMs = (): number | null => {
    if (memoryLastUpdateMs !== undefined) return memoryLastUpdateMs;
    let stored: string | undefined;
    try {
      stored = state.getLastUpdateAt();
    } catch {
      // currentOffset() already logged an unreadable state file.
    }
    const ms = stored === undefined ? Number.NaN : Date.parse(stored);
    memoryLastUpdateMs = Number.isNaN(ms) ? null : ms;
    return memoryLastUpdateMs;
  };
  /**
   * After a quiet spell the stored offset may be higher than the ids Telegram now hands out, which
   * would make the bot skip every update. Polling with offset 0 returns all unconfirmed updates, and
   * Telegram forgets the ones already confirmed, so nothing handled before is replayed (apart from,
   * at worst, the last one, whose confirmation is the next poll; intake dedup covers that).
   */
  const resetOffsetAfterQuietSpell = (): void => {
    if (currentOffset() === 0) return;
    const at = now();
    const last = lastUpdateMs();
    if (last !== null && at.getTime() - last <= QUIET_RESET_MS) return;
    memoryOffset = 0;
    memoryLastUpdateMs = at.getTime();
    try {
      state.resetOffset(at);
    } catch (err) {
      logFailure("Telegram offset could not be reset; polling from the newest updates anyway", err);
    }
  };
  const advanceOffset = (next: number): void => {
    const at = now();
    memoryOffset = Math.max(currentOffset(), next);
    memoryLastUpdateMs = at.getTime();
    try {
      state.setOffset(memoryOffset, at);
    } catch (err) {
      logFailure("Telegram offset could not be saved; will retry on the next update", err);
    }
  };

  async function pollOnce(signal?: AbortSignal): Promise<void> {
    let updates: TelegramUpdate[];
    resetOffsetAfterQuietSpell();
    try {
      updates = await client.getUpdates(currentOffset(), POLL_TIMEOUT_SEC, signal);
    } catch (err) {
      // An abort surfaces as a "network" error from the client; it is a stop request, not a failure.
      if (signal?.aborted) return;
      throw err;
    }
    for (const update of updates) {
      if (signal?.aborted) return;
      try {
        await handleUpdate(update);
      } catch (err) {
        logFailure(`Telegram update ${update.update_id} failed and was skipped`, err);
      }
      // Saved per update, whether it worked or not, so a restart never replays it (and one bad update cannot stall the bot).
      advanceOffset(update.update_id + 1);
    }
  }

  async function run(signal: AbortSignal): Promise<void> {
    let backoff = BACKOFF_START_MS;
    while (!signal.aborted) {
      try {
        await pollOnce(signal);
        backoff = BACKOFF_START_MS;
      } catch (err) {
        if (signal.aborted) break;
        if (err instanceof TelegramError && err.code === "unauthorized") {
          console.error("Telegram rejected the bot token. Check it on the setup page.");
        } else {
          logFailure("Telegram polling failed; will retry", err);
        }
        await sleep(backoff, signal);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      }
    }
  }

  return { pollOnce, run };
}
