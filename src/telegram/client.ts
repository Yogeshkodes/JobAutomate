import fs from "node:fs";
import { z } from "zod";

/**
 * A small typed client for the Telegram Bot API, built on `fetch` (injectable, so tests never touch
 * the real API). Method names, parameters and response shapes follow https://core.telegram.org/bots/api.
 *
 * The bot token is part of every request URL, so nothing here ever puts a URL, the token, or the
 * original network error (which can quote the URL) into an error message, a log line or a result.
 */

export type TelegramErrorCode = "unauthorized" | "rate_limited" | "bad_request" | "network";

export class TelegramError extends Error {
  readonly code: TelegramErrorCode;
  readonly retryAfterSec?: number;

  constructor(code: TelegramErrorCode, message: string, retryAfterSec?: number) {
    super(message);
    this.name = "TelegramError";
    this.code = code;
    if (retryAfterSec !== undefined) this.retryAfterSec = retryAfterSec;
  }
}

const UpdateSchema = z.looseObject({
  update_id: z.number().int(),
  message: z
    .looseObject({
      message_id: z.number().int(),
      chat: z.looseObject({ id: z.number().int(), type: z.string().optional() }),
      text: z.string().optional(),
      caption: z.string().optional(),
      photo: z
        .array(
          z.looseObject({
            file_id: z.string(),
            width: z.number().optional(),
            height: z.number().optional(),
            file_size: z.number().optional(),
          }),
        )
        .optional(),
      document: z
        .looseObject({
          file_id: z.string(),
          mime_type: z.string().optional(),
          file_size: z.number().optional(),
        })
        .optional(),
      reply_to_message: z.looseObject({ message_id: z.number().int() }).optional(),
      forward_origin: z.looseObject({}).optional(),
      forward_date: z.number().optional(),
    })
    .optional(),
  callback_query: z
    .looseObject({
      id: z.string(),
      from: z.looseObject({ id: z.number().int() }).optional(),
      data: z.string().optional(),
      message: z
        .looseObject({ message_id: z.number().int(), chat: z.looseObject({ id: z.number().int() }) })
        .optional(),
    })
    .optional(),
});

export type TelegramUpdate = z.infer<typeof UpdateSchema>;

// What is left of an update that failed the full check: just its id, so the caller can still move
// the offset past it. Without this one odd update would be re-delivered, and fail, forever.
const UpdateIdSchema = z.looseObject({ update_id: z.number().int() });

/**
 * The top-level field names of an entry (Telegram's own names, such as "message"), never any value,
 * so a log line says what kind of update was skipped without quoting what a user wrote.
 */
function describeKind(entry: unknown): string {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return entry === null ? "null" : Array.isArray(entry) ? "array" : typeof entry;
  }
  const names = Object.keys(entry).filter((key) => /^[A-Za-z0-9_]{1,40}$/.test(key));
  return `fields: ${names.slice(0, 20).join(", ") || "none"}`;
}

/**
 * Keeps every well-formed update; a malformed one is reduced to `{ update_id }` and logged by field
 * names only; entries with no id are dropped (and logged the same way).
 */
function parseUpdates(result: unknown): TelegramUpdate[] | null {
  if (!Array.isArray(result)) return null;
  const updates: TelegramUpdate[] = [];
  for (const entry of result) {
    const full = UpdateSchema.safeParse(entry);
    if (full.success) {
      updates.push(full.data);
      continue;
    }
    const idOnly = UpdateIdSchema.safeParse(entry);
    if (idOnly.success) {
      console.error(`Telegram update ${idOnly.data.update_id} has an unrecognised shape and was skipped (${describeKind(entry)}).`);
      updates.push({ update_id: idOnly.data.update_id });
    } else {
      console.error(`A Telegram update without a usable id was dropped (${describeKind(entry)}).`);
    }
  }
  return updates;
}

const SentMessageSchema = z.looseObject({ message_id: z.number().int() });
const FileSchema = z.looseObject({ file_path: z.string().optional(), file_size: z.number().optional() });
const EditResultSchema = z.union([z.boolean(), SentMessageSchema]);

export type Button = { text: string; data: string };

export type TelegramClient = {
  /**
   * Long poll. `offset` is the next update id wanted; pass a signal to stop a poll that is waiting
   * (an abort surfaces as a "network" error, so callers check `signal.aborted` first). Each update is
   * checked on its own: a malformed one comes back as `{ update_id }` alone, never failing the batch.
   */
  getUpdates(offset: number, timeoutSec: number, signal?: AbortSignal): Promise<TelegramUpdate[]>;
  sendMessage(chatId: number, text: string, opts?: { replyTo?: number; buttons?: Button[][] }): Promise<{ messageId: number }>;
  sendDocument(chatId: number, filePath: string, filename: string, caption?: string): Promise<{ messageId: number }>;
  getFile(fileId: string): Promise<{ filePath: string; size: number | undefined }>;
  downloadFile(filePath: string, maxBytes: number): Promise<Uint8Array>;
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void>;
  /** `null` removes the inline keyboard. */
  editMessageReplyMarkup(chatId: number, messageId: number, buttons: Button[][] | null): Promise<void>;
};

export type TelegramClock = { now(): number; sleep(ms: number): Promise<void> };

const realClock: TelegramClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const API = "https://api.telegram.org";
const MAX_TEXT = 4000; // Telegram allows 4096; leave room.
const MAX_CAPTION = 1024;
const MAX_CALLBACK_TEXT = 200;
const MAX_CALLBACK_DATA_BYTES = 64;
const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
const MIN_SEND_GAP_MS = 1000;
const MAX_429_RETRIES = 2;
const MAX_RETRY_WAIT_SEC = 60;
const REQUEST_TIMEOUT_MS = 30_000;
const POLL_GRACE_MS = 15_000;

/** Cuts text to `max` UTF-16 units, ending in an ellipsis, without splitting a surrogate pair. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max - 1);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

export function createTelegramClient(
  token: string,
  fetchImpl: typeof fetch = fetch,
  clock: TelegramClock = realClock,
): TelegramClient {
  // Replace the token (and the token-bearing URL prefix) in any text that came from outside.
  const scrub = (text: string): string =>
    text
      .split(token)
      .join("<token>")
      .replace(/https?:\/\/\S+/g, "<url>");

  const failure = (status: number, description: string, retryAfterSec?: number): TelegramError => {
    const detail = scrub(description);
    if (status === 429) return new TelegramError("rate_limited", `Telegram rate limit: ${detail}`, retryAfterSec);
    if (status === 401) return new TelegramError("unauthorized", `Telegram rejected the bot token: ${detail}`);
    if (status >= 500) return new TelegramError("network", `Telegram server error ${status}: ${detail}`);
    return new TelegramError("bad_request", `Telegram refused the request (${status}): ${detail}`);
  };

  async function request(method: string, init: RequestInit): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchImpl(`${API}/bot${token}/${method}`, init);
    } catch {
      // The original error can quote the URL, which contains the token: drop it entirely.
      throw new TelegramError("network", `Could not reach Telegram (${method})`);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new TelegramError("network", `Telegram sent an unreadable response (${method}, HTTP ${response.status})`);
    }
    const parsed = z
      .looseObject({
        ok: z.boolean(),
        result: z.unknown().optional(),
        description: z.string().optional(),
        error_code: z.number().optional(),
        parameters: z.looseObject({ retry_after: z.number().optional() }).optional(),
      })
      .safeParse(body);
    if (!parsed.success) throw new TelegramError("network", `Telegram sent an unexpected response (${method})`);
    const env = parsed.data;
    if (!env.ok) {
      const status = env.error_code ?? response.status;
      // The token is part of every method URL, and Telegram answers 404 when it does not exist.
      if (status === 404) throw new TelegramError("unauthorized", "Telegram does not know this bot token");
      throw failure(status, env.description ?? `error ${status}`, env.parameters?.retry_after);
    }
    return env.result;
  }

  async function call<S extends z.ZodType>(method: string, payload: object, schema: S, signal?: AbortSignal): Promise<z.infer<S>> {
    const init: RequestInit = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      ...(signal ? { signal } : {}),
    };
    return validate(method, await request(method, init), schema);
  }

  function validate<S extends z.ZodType>(method: string, result: unknown, schema: S): z.infer<S> {
    const parsed = schema.safeParse(result);
    if (!parsed.success) throw new TelegramError("network", `Telegram sent an unexpected response (${method})`);
    return parsed.data;
  }

  // One send at a time, at least MIN_SEND_GAP_MS apart (Telegram limits how fast a bot may send).
  let queueTail: Promise<unknown> = Promise.resolve();
  let lastSendEnd = Number.NEGATIVE_INFINITY;

  function enqueueSend<T>(task: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const wait = lastSendEnd + MIN_SEND_GAP_MS - clock.now();
      if (wait > 0) await clock.sleep(wait);
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            return await task();
          } catch (err) {
            const retry = err instanceof TelegramError && err.code === "rate_limited" ? err.retryAfterSec : undefined;
            if (retry === undefined || retry > MAX_RETRY_WAIT_SEC || attempt >= MAX_429_RETRIES) throw err;
            await clock.sleep(retry * 1000);
          }
        }
      } finally {
        lastSendEnd = clock.now();
      }
    };
    const result = queueTail.then(run, run);
    queueTail = result.catch(() => undefined);
    return result;
  }

  const toMarkup = (buttons: Button[][]) => ({
    inline_keyboard: buttons.map((row) =>
      row.map((b) => {
        if (Buffer.byteLength(b.data, "utf8") > MAX_CALLBACK_DATA_BYTES) {
          throw new TelegramError("bad_request", "Button data is longer than 64 bytes");
        }
        return { text: b.text, callback_data: b.data };
      }),
    ),
  });

  return {
    async getUpdates(offset, timeoutSec, signal) {
      const timeout = AbortSignal.timeout(timeoutSec * 1000 + POLL_GRACE_MS);
      const result = await call(
        "getUpdates",
        { offset, timeout: timeoutSec, allowed_updates: ["message", "callback_query"] },
        z.unknown(),
        signal ? AbortSignal.any([signal, timeout]) : timeout,
      );
      const updates = parseUpdates(result);
      if (updates === null) throw new TelegramError("network", "Telegram sent an unexpected response (getUpdates)");
      return updates;
    },

    async sendMessage(chatId, text, opts) {
      const payload: Record<string, unknown> = { chat_id: chatId, text: truncate(text, MAX_TEXT) };
      if (opts?.replyTo !== undefined) {
        payload["reply_parameters"] = { message_id: opts.replyTo, allow_sending_without_reply: true };
      }
      if (opts?.buttons !== undefined && opts.buttons.length > 0) payload["reply_markup"] = toMarkup(opts.buttons);
      const sent = await enqueueSend(() => call("sendMessage", payload, SentMessageSchema, AbortSignal.timeout(REQUEST_TIMEOUT_MS)));
      return { messageId: sent.message_id };
    },

    async sendDocument(chatId, filePath, filename, caption) {
      let bytes: Buffer;
      try {
        bytes = fs.readFileSync(filePath);
      } catch {
        throw new TelegramError("bad_request", "Could not read the file to send");
      }
      if (bytes.length > MAX_DOCUMENT_BYTES) throw new TelegramError("bad_request", "The file is too large to send (over 50 MB)");
      const sent = await enqueueSend(async () => {
        // A fresh FormData per attempt: a retry after a 429 must not reuse a consumed body.
        const form = new FormData();
        form.set("chat_id", String(chatId));
        if (caption !== undefined) form.set("caption", truncate(caption, MAX_CAPTION));
        form.set("document", new Blob([new Uint8Array(bytes)]), filename);
        const result = await request("sendDocument", { method: "POST", body: form, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        return validate("sendDocument", result, SentMessageSchema);
      });
      return { messageId: sent.message_id };
    },

    async getFile(fileId) {
      const file = await call("getFile", { file_id: fileId }, FileSchema, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
      if (file.file_path === undefined) throw new TelegramError("bad_request", "Telegram has no download path for this file");
      return { filePath: file.file_path, size: file.file_size };
    },

    async downloadFile(filePath, maxBytes) {
      if (!isSafeFilePath(filePath)) throw new TelegramError("bad_request", "Unexpected file path from Telegram");
      let response: Response;
      try {
        response = await fetchImpl(`${API}/file/bot${token}/${filePath}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      } catch {
        throw new TelegramError("network", "Could not download the file from Telegram");
      }
      if (!response.ok) throw failure(response.status, `file download failed (HTTP ${response.status})`);
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new TelegramError("bad_request", `The file is larger than the ${maxBytes} byte limit`);
      }
      try {
        return await readLimited(response, maxBytes);
      } catch (err) {
        if (err instanceof TelegramError) throw err;
        throw new TelegramError("network", "The file download was interrupted");
      }
    },

    async answerCallbackQuery(callbackQueryId, text) {
      const payload: Record<string, unknown> = { callback_query_id: callbackQueryId };
      if (text !== undefined) payload["text"] = truncate(text, MAX_CALLBACK_TEXT);
      await call("answerCallbackQuery", payload, z.unknown(), AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    },

    async editMessageReplyMarkup(chatId, messageId, buttons) {
      const payload = {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: buttons === null ? { inline_keyboard: [] } : toMarkup(buttons),
      };
      await call("editMessageReplyMarkup", payload, EditResultSchema, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    },
  };
}

/** file_path comes from Telegram, but it is spliced into a URL, so refuse anything that could change the URL. */
function isSafeFilePath(filePath: string): boolean {
  if (filePath === "" || filePath.startsWith("/") || filePath.includes("://")) return false;
  if (/[?#\\]/.test(filePath)) return false;
  return !filePath.split("/").some((part) => part === ".." || part === ".");
}

async function readLimited(response: Response, maxBytes: number): Promise<Uint8Array> {
  const tooBig = () => new TelegramError("bad_request", `The file is larger than the ${maxBytes} byte limit`);
  if (response.body === null) {
    const all = new Uint8Array(await response.arrayBuffer());
    if (all.length > maxBytes) throw tooBig();
    return all;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooBig();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
