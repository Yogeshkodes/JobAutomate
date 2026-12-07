import {
  APIConnectionError,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  InternalServerError,
  PermissionDeniedError,
  RateLimitError,
} from "@anthropic-ai/sdk";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createKeyPool, type ClaudeClient } from "../../src/ai/keyPool.js";

const KEYS = ["sk-ant-api03-KEYONE-secretvalue", "sk-ant-api03-KEYTWO-secretvalue", "sk-ant-api03-KEYTHREE-secretvalue"];
const KEY_FRAGMENTS = ["KEYONE", "KEYTWO", "KEYTHREE", "secretvalue", "sk-ant"];

const body = (type: string, message: string) => ({ type: "error", error: { type, message } });
const rateLimited = (retryAfter?: string) =>
  new RateLimitError(
    429,
    body("rate_limit_error", "Number of requests has exceeded your rate limit"),
    undefined,
    new Headers(retryAfter === undefined ? {} : { "retry-after": retryAfter }),
  );
const unauthorized = () => new AuthenticationError(401, body("authentication_error", "invalid x-api-key"), undefined, new Headers());
const forbidden = () => new PermissionDeniedError(403, body("permission_error", "not allowed"), undefined, new Headers());
const noCredit = () =>
  new BadRequestError(
    400,
    body("invalid_request_error", "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."),
    undefined,
    new Headers(),
  );
const badRequest = () => new BadRequestError(400, body("invalid_request_error", "max_tokens: too large"), undefined, new Headers());
const serverError = () => new InternalServerError(500, body("api_error", "Internal server error"), undefined, new Headers());

type Fake = {
  client: ClaudeClient;
  create: ReturnType<typeof vi.fn>;
  parse: ReturnType<typeof vi.fn>;
  betaParse: ReturnType<typeof vi.fn>;
};

function fakeClient(): Fake {
  const create = vi.fn();
  const parse = vi.fn();
  const betaParse = vi.fn();
  const client = { messages: { create, parse }, beta: { messages: { parse: betaParse } } } as unknown as ClaudeClient;
  return { client, create, parse, betaParse };
}

let clock: number;
let logs: string[];
let fakes: Fake[];
let madeFor: string[];

function pool(keys: string[] = KEYS) {
  fakes = keys.map(() => fakeClient());
  madeFor = [];
  return createKeyPool(keys, {
    makeClient: (key) => {
      madeFor.push(key);
      const index = keys.indexOf(key);
      const fake = fakes[index];
      if (!fake) throw new Error("unexpected key");
      return fake.client;
    },
    now: () => clock,
    log: (line) => logs.push(line),
  });
}

const PARAMS = { model: "claude-haiku-5-5", max_tokens: 10, messages: [{ role: "user" as const, content: "hi" }] };

beforeEach(() => {
  clock = 1_000_000;
  logs = [];
});

describe("createKeyPool", () => {
  test("uses the first key when it works and never touches the others", async () => {
    const p = pool();
    fakes[0]!.create.mockResolvedValue({ id: "one" });
    await expect(p.messages.create(PARAMS)).resolves.toEqual({ id: "one" });
    expect(fakes[1]!.create).not.toHaveBeenCalled();
    expect(fakes[2]!.create).not.toHaveBeenCalled();
  });

  test("builds one client per key, in the order given", () => {
    pool();
    expect(madeFor).toEqual(KEYS);
  });

  test("passes the call's own arguments (and request options) to the key's client", async () => {
    const p = pool();
    fakes[0]!.create.mockResolvedValue({ id: "one" });
    await p.messages.create(PARAMS, { maxRetries: 0 });
    expect(fakes[0]!.create).toHaveBeenCalledWith(PARAMS, { maxRetries: 0 });
  });

  test("moves to key 2 on a 429", async () => {
    const p = pool();
    fakes[0]!.create.mockRejectedValue(rateLimited("30"));
    fakes[1]!.create.mockResolvedValue({ id: "two" });
    await expect(p.messages.create(PARAMS)).resolves.toEqual({ id: "two" });
    expect(logs.join("\n")).toMatch(/key 1 of 3/);
  });

  test("moves to key 2 on a 401 and skips the rejected key on later calls", async () => {
    const p = pool();
    fakes[0]!.parse.mockRejectedValue(unauthorized());
    fakes[1]!.parse.mockResolvedValue({ id: "two" });
    await expect(p.messages.parse(PARAMS)).resolves.toEqual({ id: "two" });
    // Much later, the rejected key is still skipped (only new secrets bring it back).
    clock += 24 * 60 * 60 * 1000;
    await expect(p.messages.parse(PARAMS)).resolves.toEqual({ id: "two" });
    expect(fakes[0]!.parse).toHaveBeenCalledTimes(1);
    expect(fakes[1]!.parse).toHaveBeenCalledTimes(2);
  });

  test("a 403 also marks the key as rejected", async () => {
    const p = pool();
    fakes[0]!.betaParse.mockRejectedValue(forbidden());
    fakes[1]!.betaParse.mockResolvedValue({ id: "two" });
    await expect(p.beta.messages.parse(PARAMS)).resolves.toEqual({ id: "two" });
    await p.beta.messages.parse(PARAMS);
    expect(fakes[0]!.betaParse).toHaveBeenCalledTimes(1);
  });

  test("returns to a cooled-down key after its retry-after wait", async () => {
    const p = pool();
    fakes[0]!.create.mockRejectedValueOnce(rateLimited("30")).mockResolvedValue({ id: "one" });
    fakes[1]!.create.mockResolvedValue({ id: "two" });
    await expect(p.messages.create(PARAMS)).resolves.toEqual({ id: "two" });

    clock += 29_000;
    await expect(p.messages.create(PARAMS)).resolves.toEqual({ id: "two" });
    expect(fakes[0]!.create).toHaveBeenCalledTimes(1);

    clock += 1_000;
    await expect(p.messages.create(PARAMS)).resolves.toEqual({ id: "one" });
    expect(fakes[0]!.create).toHaveBeenCalledTimes(2);
  });

  test("a 429 without retry-after cools the key for 60 seconds", async () => {
    const p = pool();
    fakes[0]!.create.mockRejectedValueOnce(rateLimited()).mockResolvedValue({ id: "one" });
    fakes[1]!.create.mockResolvedValue({ id: "two" });
    await p.messages.create(PARAMS);
    clock += 59_999;
    await expect(p.messages.create(PARAMS)).resolves.toEqual({ id: "two" });
    clock += 1;
    await expect(p.messages.create(PARAMS)).resolves.toEqual({ id: "one" });
  });

  test("a retry-after given as an HTTP date is honoured", async () => {
    const p = pool();
    const until = new Date(clock + 120_000).toUTCString();
    fakes[0]!.create.mockRejectedValueOnce(rateLimited(until)).mockResolvedValue({ id: "one" });
    fakes[1]!.create.mockResolvedValue({ id: "two" });
    await p.messages.create(PARAMS);
    clock += 100_000;
    await expect(p.messages.create(PARAMS)).resolves.toEqual({ id: "two" });
    clock += 20_000;
    await expect(p.messages.create(PARAMS)).resolves.toEqual({ id: "one" });
  });

  test("a huge retry-after is capped at one hour", async () => {
    const p = pool();
    fakes[0]!.create.mockRejectedValueOnce(rateLimited("999999")).mockResolvedValue({ id: "one" });
    fakes[1]!.create.mockResolvedValue({ id: "two" });
    await p.messages.create(PARAMS);
    clock += 60 * 60 * 1000;
    await expect(p.messages.create(PARAMS)).resolves.toEqual({ id: "one" });
  });

  test("a 400 saying the credit balance is too low cools the key for an hour", async () => {
    const p = pool();
    fakes[0]!.create.mockRejectedValueOnce(noCredit()).mockResolvedValue({ id: "one" });
    fakes[1]!.create.mockResolvedValue({ id: "two" });
    await expect(p.messages.create(PARAMS)).resolves.toEqual({ id: "two" });
    clock += 60 * 60 * 1000 - 1;
    await expect(p.messages.create(PARAMS)).resolves.toEqual({ id: "two" });
    clock += 1;
    await expect(p.messages.create(PARAMS)).resolves.toEqual({ id: "one" });
  });

  test("throws the last error when every key fails", async () => {
    const p = pool();
    const last = rateLimited("10");
    fakes[0]!.create.mockRejectedValue(unauthorized());
    fakes[1]!.create.mockRejectedValue(noCredit());
    fakes[2]!.create.mockRejectedValue(last);
    await expect(p.messages.create(PARAMS)).rejects.toBe(last);
  });

  test("while every key is unusable, the last error is thrown without calling any key", async () => {
    const p = pool();
    const last = unauthorized();
    fakes[0]!.create.mockRejectedValue(rateLimited("60"));
    fakes[1]!.create.mockRejectedValue(rateLimited("60"));
    fakes[2]!.create.mockRejectedValue(last);
    await expect(p.messages.create(PARAMS)).rejects.toBe(last);
    await expect(p.messages.create(PARAMS)).rejects.toBe(last);
    expect(fakes.map((f) => f.create.mock.calls.length)).toEqual([1, 1, 1]);
  });

  test.each([
    ["a 500", serverError],
    ["a network error", () => new APIConnectionError({ message: "Connection error." })],
    ["an abort", () => new APIUserAbortError()],
    ["a 400 that is not about credit", badRequest],
    ["a plain error", () => new TypeError("boom")],
  ])("does not try key 2 on %s", async (_name, make) => {
    const p = pool();
    const err = make();
    fakes[0]!.create.mockRejectedValue(err);
    fakes[1]!.create.mockResolvedValue({ id: "two" });
    await expect(p.messages.create(PARAMS)).rejects.toBe(err);
    expect(fakes[1]!.create).not.toHaveBeenCalled();
    // The key is not marked: the next call uses key 1 again.
    fakes[0]!.create.mockResolvedValue({ id: "one" });
    await expect(p.messages.create(PARAMS)).resolves.toEqual({ id: "one" });
  });

  test("with a single key, calls go straight to that key's client", async () => {
    const p = pool([KEYS[0]!]);
    fakes[0]!.create.mockRejectedValueOnce(rateLimited("60")).mockResolvedValue({ id: "one" });
    await expect(p.messages.create(PARAMS)).rejects.toBeInstanceOf(RateLimitError);
    // Same as before this feature: the next call tries the key again at once.
    await expect(p.messages.create(PARAMS)).resolves.toEqual({ id: "one" });
  });

  test("refuses an empty key list", () => {
    expect(() => createKeyPool([])).toThrow();
  });

  describe("never leaks a key", () => {
    let spies: { mock: { calls: unknown[][] }; mockRestore(): void }[];
    beforeEach(() => {
      spies = (["log", "warn", "error", "info", "debug"] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation(() => {}),
      );
    });
    afterEach(() => {
      for (const s of spies) s.mockRestore();
    });

    test("in thrown messages, pool logs or console output", async () => {
      const p = createKeyPool(KEYS, {
        makeClient: (key) => {
          const fake = fakeClient();
          const index = KEYS.indexOf(key);
          fake.create.mockRejectedValue(index === 0 ? unauthorized() : index === 1 ? noCredit() : rateLimited("5"));
          return fake.client;
        },
        now: () => clock,
      });
      const thrown = await p.messages.create(PARAMS).catch((e: unknown) => e);
      const again = await p.messages.create(PARAMS).catch((e: unknown) => e);
      const texts = [thrown, again]
        .map((e) => (e instanceof Error ? `${e.name} ${e.message} ${e.stack ?? ""}` : String(e)))
        .concat(spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" "))));
      expect(spies.some((s) => s.mock.calls.length > 0)).toBe(true);
      for (const text of texts) {
        for (const fragment of KEY_FRAGMENTS) expect(text).not.toContain(fragment);
      }
    });
  });
});
