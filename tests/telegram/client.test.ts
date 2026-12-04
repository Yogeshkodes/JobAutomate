import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createTelegramClient, TelegramError, type TelegramClient } from "../../src/telegram/client.js";

const TOKEN = "123456:SECRET-token_value";
const BASE = `https://api.telegram.org/bot${TOKEN}`;

type Call = { url: string; init: RequestInit };

/** A fake fetch: answers from a queue of responders and records every call. */
function fakeFetch(...responders: (Response | Error | ((call: Call) => Response))[]) {
  const calls: Call[] = [];
  const queue = [...responders];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = { url: String(input), init: init ?? {} };
    calls.push(call);
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (next === undefined) throw new Error("fakeFetch has no response");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(call) : next.clone();
  }) as typeof fetch;
  return { impl, calls };
}

const ok = (result: unknown): Response => Response.json({ ok: true, result });
const fail = (status: number, error_code: number, description: string, parameters?: object): Response =>
  Response.json({ ok: false, error_code, description, ...(parameters ? { parameters } : {}) }, { status });

function fakeClock() {
  const clock = {
    time: 1_000_000,
    sleeps: [] as number[],
    now: () => clock.time,
    sleep: async (ms: number) => {
      clock.sleeps.push(ms);
      clock.time += ms;
    },
  };
  return clock;
}

const bodyOf = (c: Call): Record<string, unknown> => JSON.parse(String(c.init.body));

function make(...responders: Parameters<typeof fakeFetch>) {
  const f = fakeFetch(...responders);
  const clock = fakeClock();
  const client = createTelegramClient(TOKEN, f.impl, clock);
  return { client, clock, ...f };
}

async function errorOf(p: Promise<unknown>): Promise<TelegramError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(TelegramError);
    return e as TelegramError;
  }
  throw new Error("expected the call to fail");
}

describe("getUpdates", () => {
  test("posts offset, timeout and allowed_updates as JSON and returns the updates", async () => {
    const update = { update_id: 7, message: { message_id: 3, chat: { id: 42 }, text: "hello" } };
    const { client, calls } = make(ok([update]));
    const ctrl = new AbortController();
    const updates = await client.getUpdates(8, 30, ctrl.signal);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE}/getUpdates`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(new Headers(calls[0]?.init.headers).get("content-type")).toBe("application/json");
    expect(bodyOf(calls[0]!)).toEqual({ offset: 8, timeout: 30, allowed_updates: ["message", "callback_query"] });
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.update_id).toBe(7);
    expect(updates[0]?.message?.text).toBe("hello");
  });

  test("keeps photo, reply and callback fields the bot needs", async () => {
    const updates = [
      {
        update_id: 1,
        message: {
          message_id: 5,
          chat: { id: 42 },
          caption: "see this",
          photo: [
            { file_id: "small", width: 90, height: 90, file_size: 1000 },
            { file_id: "big", width: 800, height: 800, file_size: 90000 },
          ],
          reply_to_message: { message_id: 4 },
          forward_origin: { type: "hidden_user", sender_user_name: "x", date: 1 },
        },
      },
      {
        update_id: 2,
        callback_query: { id: "cb1", from: { id: 9 }, data: "done:5", message: { message_id: 6, chat: { id: 42 } } },
      },
    ];
    const { client } = make(ok(updates));
    const got = await client.getUpdates(0, 30);
    expect(got[0]?.message?.photo?.[1]?.file_id).toBe("big");
    expect(got[0]?.message?.reply_to_message?.message_id).toBe(4);
    expect(got[0]?.message?.forward_origin).toBeDefined();
    expect(got[1]?.callback_query).toMatchObject({ id: "cb1", data: "done:5" });
    expect(got[1]?.callback_query?.message?.chat.id).toBe(42);
  });

  test("keeps the document fields the bot needs for screenshots sent as files", async () => {
    const update = {
      update_id: 3,
      message: { message_id: 8, chat: { id: 42 }, document: { file_id: "doc1", mime_type: "image/png", file_size: 123 } },
    };
    const { client } = make(ok([update]));
    const got = await client.getUpdates(0, 30);
    expect(got[0]?.message?.document).toMatchObject({ file_id: "doc1", mime_type: "image/png", file_size: 123 });
  });

  test("a malformed update is skipped but its update_id is still returned so the offset can pass it", async () => {
    const good = { update_id: 10, message: { message_id: 1, chat: { id: 42 }, text: "ok" } };
    const badMessage = { update_id: 11, message: { message_id: "not a number", chat: { id: 42 }, text: "SECRET-TEXT" } };
    const badCallback = { update_id: 12, callback_query: { id: 5 } };
    const { client } = make(ok([good, badMessage, badCallback]));
    const got = await client.getUpdates(0, 30);
    expect(got.map((u) => u.update_id)).toEqual([10, 11, 12]);
    expect(got[0]?.message?.text).toBe("ok");
    expect(got[1]?.message).toBeUndefined();
    expect(got[1]?.callback_query).toBeUndefined();
    expect(JSON.stringify(got[1])).not.toContain("SECRET-TEXT");
    expect(got[2]?.callback_query).toBeUndefined();
  });

  test("an entry without a usable update_id is dropped without failing the whole batch", async () => {
    const good = { update_id: 4, message: { message_id: 1, chat: { id: 42 }, text: "ok" } };
    const { client } = make(ok([{ nothing: true }, { update_id: "x" }, null, good]));
    const got = await client.getUpdates(0, 30);
    expect(got.map((u) => u.update_id)).toEqual([4]);
  });

  test("an update of an unrecognised shape is logged by its field names only, and skipped (final review M-e)", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const bad = { update_id: 11, message: { message_id: "not a number", chat: { id: 42 }, text: "SECRET-TEXT" }, weird_kind: { x: "SECRET-TOO" } };
    const noId = { edited_message: { text: "SECRET-NOID" }, "evil key with SECRET spaces": 1 };
    const good = { update_id: 12, message: { message_id: 1, chat: { id: 42 }, text: "ok" } };
    const { client } = make(ok([bad, noId, good]));
    const got = await client.getUpdates(0, 30);
    vi.restoreAllMocks();

    expect(got.map((u) => u.update_id)).toEqual([11, 12]);
    expect(got[0]?.message).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(2);
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain("11");
    expect(logged).toContain("update_id, message, weird_kind");
    expect(logged).toContain("edited_message");
    expect(logged).not.toMatch(/SECRET/);
    expect(logged).not.toContain(TOKEN);
  });

  test("a well-formed update of a kind the bot does not use is not logged", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { client } = make(ok([{ update_id: 3, my_chat_member: { anything: true } }]));
    const got = await client.getUpdates(0, 30);
    vi.restoreAllMocks();
    expect(got.map((u) => u.update_id)).toEqual([3]);
    expect(log).not.toHaveBeenCalled();
  });

  test("a message carries the chat type", async () => {
    const { client } = make(ok([{ update_id: 1, message: { message_id: 1, chat: { id: 42, type: "private" }, text: "hi" } }]));
    const got = await client.getUpdates(0, 30);
    expect(got[0]?.message?.chat.type).toBe("private");
  });

  test("a result that is not a list fails as a network error without the token", async () => {
    const { client } = make(ok({ not: "a list" }));
    const err = await errorOf(client.getUpdates(0, 30));
    expect(err.code).toBe("network");
    expect(err.message).not.toContain(TOKEN);
  });
});

describe("sendMessage", () => {
  test("sends chat_id and text only: no parse_mode", async () => {
    const { client, calls } = make(ok({ message_id: 99 }));
    const sent = await client.sendMessage(42, "hello *world*");
    expect(sent).toEqual({ messageId: 99 });
    expect(calls[0]?.url).toBe(`${BASE}/sendMessage`);
    expect(bodyOf(calls[0]!)).toEqual({ chat_id: 42, text: "hello *world*" });
    expect(JSON.stringify(bodyOf(calls[0]!))).not.toContain("parse_mode");
  });

  test("replyTo becomes reply_parameters and buttons become an inline keyboard", async () => {
    const { client, calls } = make(ok({ message_id: 100 }));
    await client.sendMessage(42, "Fix?", {
      replyTo: 77,
      buttons: [
        [
          { text: "Yes", data: "yes:1" },
          { text: "No", data: "no:1" },
        ],
        [{ text: "Skip", data: "skip:1" }],
      ],
    });
    expect(bodyOf(calls[0]!)).toEqual({
      chat_id: 42,
      text: "Fix?",
      reply_parameters: { message_id: 77, allow_sending_without_reply: true },
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Yes", callback_data: "yes:1" },
            { text: "No", callback_data: "no:1" },
          ],
          [{ text: "Skip", callback_data: "skip:1" }],
        ],
      },
    });
  });

  test("text over 4000 characters is cut to 4000", async () => {
    const { client, calls } = make(ok({ message_id: 1 }));
    await client.sendMessage(42, "a".repeat(10_000));
    const text = bodyOf(calls[0]!)["text"] as string;
    expect(text).toHaveLength(4000);
    expect(text.endsWith("…")).toBe(true);
  });

  test("a short text is left alone and a cut never splits an emoji", async () => {
    const { client, calls } = make(ok({ message_id: 1 }));
    await client.sendMessage(42, "short");
    expect(bodyOf(calls[0]!)["text"]).toBe("short");
    await client.sendMessage(42, `${"a".repeat(3998)}😀😀`);
    const text = bodyOf(calls[1]!)["text"] as string;
    expect(text.length).toBeLessThanOrEqual(4000);
    expect(text).not.toMatch(/[\ud800-\udbff]…$/);
  });

  test("callback data over 64 bytes is rejected before any request", async () => {
    const { client, calls } = make(ok({ message_id: 1 }));
    const err = await errorOf(client.sendMessage(42, "x", { buttons: [[{ text: "Go", data: "é".repeat(33) }]] }));
    expect(err.code).toBe("bad_request");
    expect(calls).toHaveLength(0);
  });
});

describe("sendDocument", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-tgdoc-"));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test("uploads the file as multipart form data with chat_id and caption", async () => {
    const file = path.join(tmp, "stored-name.pdf");
    fs.writeFileSync(file, Buffer.from("%PDF-fake"));
    const { client, calls } = make(ok({ message_id: 12 }));
    const sent = await client.sendDocument(42, file, "Resume Jane.pdf", "My resume");
    expect(sent).toEqual({ messageId: 12 });
    expect(calls[0]?.url).toBe(`${BASE}/sendDocument`);
    const form = calls[0]?.init.body;
    expect(form).toBeInstanceOf(FormData);
    const fd = form as FormData;
    expect(fd.get("chat_id")).toBe("42");
    expect(fd.get("caption")).toBe("My resume");
    expect(fd.has("parse_mode")).toBe(false);
    const doc = fd.get("document") as File;
    expect(doc.name).toBe("Resume Jane.pdf");
    expect(await doc.text()).toBe("%PDF-fake");
  });

  test("the caption is cut to 1024 characters and may be left out", async () => {
    const file = path.join(tmp, "a.pdf");
    fs.writeFileSync(file, "x");
    const { client, calls } = make(ok({ message_id: 1 }));
    await client.sendDocument(42, file, "a.pdf", "c".repeat(5000));
    expect(((calls[0]?.init.body as FormData).get("caption") as string).length).toBe(1024);
    await client.sendDocument(42, file, "a.pdf");
    expect((calls[1]?.init.body as FormData).has("caption")).toBe(false);
  });

  test("a missing file is a bad_request and nothing is sent", async () => {
    const { client, calls } = make(ok({ message_id: 1 }));
    const err = await errorOf(client.sendDocument(42, path.join(tmp, "nope.pdf"), "nope.pdf"));
    expect(err.code).toBe("bad_request");
    expect(calls).toHaveLength(0);
  });
});

describe("getFile and downloadFile", () => {
  test("getFile returns the path and size", async () => {
    const { client, calls } = make(ok({ file_id: "abc", file_unique_id: "u", file_size: 1234, file_path: "photos/file_1.jpg" }));
    const file = await client.getFile("abc");
    expect(file).toEqual({ filePath: "photos/file_1.jpg", size: 1234 });
    expect(calls[0]?.url).toBe(`${BASE}/getFile`);
    expect(bodyOf(calls[0]!)).toEqual({ file_id: "abc" });
  });

  test("getFile without a file_path is a bad_request", async () => {
    const { client } = make(ok({ file_id: "abc", file_unique_id: "u" }));
    expect((await errorOf(client.getFile("abc"))).code).toBe("bad_request");
  });

  test("downloadFile fetches the file URL and returns the bytes", async () => {
    const { client, calls } = make(new Response(new Uint8Array([1, 2, 3, 4])));
    const bytes = await client.downloadFile("photos/file_1.jpg", 100);
    expect(calls[0]?.url).toBe(`https://api.telegram.org/file/bot${TOKEN}/photos/file_1.jpg`);
    expect(Array.from(bytes)).toEqual([1, 2, 3, 4]);
  });

  test("downloadFile refuses a file whose Content-Length is over maxBytes, without reading it", async () => {
    let pulled = false;
    // highWaterMark 0: the stream is not read ahead, so `pulled` only flips if the client reads the body.
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          pulled = true;
          c.enqueue(new Uint8Array(10));
        },
      },
      { highWaterMark: 0 },
    );
    const { client } = make((): Response => new Response(stream, { headers: { "content-length": "5000" } }));
    const err = await errorOf(client.downloadFile("photos/big.jpg", 1000));
    expect(err.code).toBe("bad_request");
    expect(pulled).toBe(false);
  });

  test("downloadFile stops a body that grows past maxBytes even with no Content-Length", async () => {
    const chunks = [new Uint8Array(600), new Uint8Array(600), new Uint8Array(600)];
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        const next = chunks[sent++];
        if (next) c.enqueue(next);
        else c.close();
      },
    });
    const { client } = make((): Response => new Response(stream));
    const err = await errorOf(client.downloadFile("photos/big.jpg", 1000));
    expect(err.code).toBe("bad_request");
    expect(sent).toBeLessThan(4);
  });

  test("downloadFile rejects a file path that could change the request URL", async () => {
    const { client, calls } = make(new Response(new Uint8Array(1)));
    for (const bad of ["../getMe", "/etc/passwd", "https://evil.example/x", "a?b=c", "a#b", ""]) {
      expect((await errorOf(client.downloadFile(bad, 100))).code).toBe("bad_request");
    }
    expect(calls).toHaveLength(0);
  });

  test("a 404 on download is a bad_request and the message has no token or URL", async () => {
    const { client } = make(new Response("Not Found", { status: 404 }));
    const err = await errorOf(client.downloadFile("photos/gone.jpg", 100));
    expect(err.code).toBe("bad_request");
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain("api.telegram.org");
  });
});

describe("answerCallbackQuery and editMessageReplyMarkup", () => {
  test("answerCallbackQuery sends the id and optional text", async () => {
    const { client, calls } = make(ok(true));
    await client.answerCallbackQuery("cb1", "Done");
    await client.answerCallbackQuery("cb2");
    expect(calls[0]?.url).toBe(`${BASE}/answerCallbackQuery`);
    expect(bodyOf(calls[0]!)).toEqual({ callback_query_id: "cb1", text: "Done" });
    expect(bodyOf(calls[1]!)).toEqual({ callback_query_id: "cb2" });
  });

  test("answerCallbackQuery text is cut to 200 characters", async () => {
    const { client, calls } = make(ok(true));
    await client.answerCallbackQuery("cb1", "t".repeat(500));
    expect((bodyOf(calls[0]!)["text"] as string).length).toBe(200);
  });

  test("editMessageReplyMarkup with null removes the keyboard", async () => {
    const { client, calls } = make(ok({ message_id: 5 }));
    await client.editMessageReplyMarkup(42, 5, null);
    expect(calls[0]?.url).toBe(`${BASE}/editMessageReplyMarkup`);
    expect(bodyOf(calls[0]!)).toEqual({ chat_id: 42, message_id: 5, reply_markup: { inline_keyboard: [] } });
  });

  test("editMessageReplyMarkup accepts a plain true result", async () => {
    const { client } = make(ok(true));
    await expect(client.editMessageReplyMarkup(42, 5, null)).resolves.toBeUndefined();
  });
});

describe("errors", () => {
  test("401 becomes unauthorized and the message has neither the token nor the URL", async () => {
    const { client } = make(fail(401, 401, "Unauthorized"));
    const err = await errorOf(client.sendMessage(42, "hi"));
    expect(err.code).toBe("unauthorized");
    expect(err.message).toContain("Unauthorized");
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain("SECRET");
    expect(err.message).not.toContain("api.telegram.org");
    expect(JSON.stringify(err)).not.toContain(TOKEN);
    expect(err.stack ?? "").not.toContain(TOKEN);
  });

  test("a description that echoes the token is scrubbed", async () => {
    const { client } = make(fail(400, 400, `Bad Request: bad url ${BASE}/sendMessage`));
    const err = await errorOf(client.sendMessage(42, "hi"));
    expect(err.code).toBe("bad_request");
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain("SECRET");
  });

  test("400 and 403 are bad_request", async () => {
    for (const code of [400, 403]) {
      const { client } = make(fail(code, code, "nope"));
      expect((await errorOf(client.getFile("x"))).code).toBe("bad_request");
    }
  });

  test("a 404 on a Bot API method means the token is wrong: unauthorized, with no token in the message", async () => {
    const { client } = make(fail(404, 404, "Not Found"));
    for (const call of [() => client.getUpdates(0, 30), () => client.sendMessage(42, "hi"), () => client.getFile("x")]) {
      const err = await errorOf(call());
      expect(err.code).toBe("unauthorized");
      expect(err.message).not.toContain(TOKEN);
      expect(err.message).not.toContain("api.telegram.org");
    }
  });

  test("a network failure becomes a network error and drops the original message", async () => {
    const original = new Error(`connect ECONNREFUSED while fetching ${BASE}/getUpdates`);
    const { client } = make(original);
    const err = await errorOf(client.getUpdates(0, 30));
    expect(err.code).toBe("network");
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain("SECRET");
    expect(err.cause).toBeUndefined();
  });

  test("a non-JSON gateway error is a network error", async () => {
    const { client } = make(new Response("<html>Bad gateway</html>", { status: 502 }));
    expect((await errorOf(client.getUpdates(0, 30))).code).toBe("network");
  });

  test("a 5xx JSON error is a network error", async () => {
    const { client } = make(fail(502, 502, "Bad Gateway"));
    expect((await errorOf(client.getFile("x"))).code).toBe("network");
  });

  test("results never carry the token", async () => {
    const { client } = make(ok({ message_id: 3 }), ok({ file_id: "a", file_unique_id: "u", file_size: 1, file_path: "p/x.jpg" }));
    const sent = await client.sendMessage(42, "hi");
    const file = await client.getFile("a");
    expect(JSON.stringify([sent, file])).not.toContain("SECRET");
  });

  test("TelegramError is an Error with a name and its code", () => {
    const err = new TelegramError("rate_limited", "slow down", 5);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("TelegramError");
    expect(err.retryAfterSec).toBe(5);
  });
});

describe("send queue", () => {
  test("429 waits retry_after seconds and then repeats the send", async () => {
    const { client, calls, clock } = make(fail(429, 429, "Too Many Requests: retry after 3", { retry_after: 3 }), ok({ message_id: 8 }));
    const sent = await client.sendMessage(42, "hi");
    expect(sent).toEqual({ messageId: 8 });
    expect(calls).toHaveLength(2);
    expect(clock.sleeps).toContain(3000);
  });

  test("429 that keeps coming back ends as rate_limited with retryAfterSec", async () => {
    const { client, calls } = make(fail(429, 429, "Too Many Requests", { retry_after: 2 }));
    const err = await errorOf(client.sendMessage(42, "hi"));
    expect(err.code).toBe("rate_limited");
    expect(err.retryAfterSec).toBe(2);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.length).toBeLessThanOrEqual(4);
  });

  test("a retry_after that is too long to wait for fails at once", async () => {
    const { client, calls, clock } = make(fail(429, 429, "Too Many Requests", { retry_after: 3600 }));
    const err = await errorOf(client.sendMessage(42, "hi"));
    expect(err.code).toBe("rate_limited");
    expect(err.retryAfterSec).toBe(3600);
    expect(calls).toHaveLength(1);
    expect(clock.sleeps).not.toContain(3_600_000);
  });

  test("429 without retry_after still becomes rate_limited", async () => {
    const { client } = make(fail(429, 429, "Too Many Requests"));
    const err = await errorOf(client.getFile("x"));
    expect(err.code).toBe("rate_limited");
  });

  test("two sends in a row are at least one second apart", async () => {
    const { client, clock, calls } = make(ok({ message_id: 1 }));
    await client.sendMessage(42, "one");
    const afterFirst = clock.time;
    await client.sendMessage(42, "two");
    expect(calls).toHaveLength(2);
    expect(clock.sleeps).toEqual([1000]);
    expect(clock.time - afterFirst).toBeGreaterThanOrEqual(1000);
  });

  test("concurrent sends run one at a time, in order", async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const responder = (call: Call): Response => {
      order.push(String(bodyOf(call)["text"]));
      return ok({ message_id: order.length });
    };
    const f = {
      calls: [] as Call[],
      impl: (async (input: string | URL | Request, init?: RequestInit) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 5));
        const call = { url: String(input), init: init ?? {} };
        f.calls.push(call);
        active--;
        return responder(call);
      }) as typeof fetch,
    };
    const client: TelegramClient = createTelegramClient(TOKEN, f.impl, fakeClock());
    const results = await Promise.all([client.sendMessage(1, "a"), client.sendMessage(1, "b"), client.sendMessage(1, "c")]);
    expect(order).toEqual(["a", "b", "c"]);
    expect(maxActive).toBe(1);
    expect(results.map((r) => r.messageId)).toEqual([1, 2, 3]);
  });

  test("a failed send does not block the next one", async () => {
    const { client } = make(fail(400, 400, "Bad Request: chat not found"), ok({ message_id: 4 }));
    await expect(client.sendMessage(1, "a")).rejects.toBeInstanceOf(TelegramError);
    await expect(client.sendMessage(1, "b")).resolves.toEqual({ messageId: 4 });
  });

  test("getUpdates and answerCallbackQuery are not delayed by the send gap", async () => {
    const { client, clock } = make(ok({ message_id: 1 }), ok([]), ok(true));
    await client.sendMessage(1, "a");
    await client.getUpdates(0, 0);
    await client.answerCallbackQuery("cb");
    expect(clock.sleeps).toEqual([]);
  });
});
