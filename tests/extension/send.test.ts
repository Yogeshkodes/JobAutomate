import { describe, expect, it } from "vitest";
import {
  DEFAULT_PORT,
  appUrl,
  loadSettings,
  parsePort,
  saveSettings,
  sendToApp,
} from "../../extension/lib/send.js";

const TOKEN = "ab".repeat(32);
const payload = { url: "https://example.com/j", title: "Job", text: "Body" };

type Call = { url: string; init: RequestInit };

function fakeFetch(respond: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("parsePort", () => {
  it("accepts numbers and numeric strings in range", () => {
    expect(parsePort(4477)).toBe(4477);
    expect(parsePort(" 8080 ")).toBe(8080);
    expect(parsePort("65535")).toBe(65535);
  });

  it("rejects everything else", () => {
    for (const bad of [0, 65536, -1, 1.5, "abc", "", "80x", null, undefined, NaN]) {
      expect(parsePort(bad)).toBeUndefined();
    }
  });
});

describe("appUrl", () => {
  it("builds a 127.0.0.1 URL", () => {
    expect(appUrl(4477, "/api/intake")).toBe("http://127.0.0.1:4477/api/intake");
    expect(appUrl(4477, "/jobs/7")).toBe("http://127.0.0.1:4477/jobs/7");
  });
});

describe("sendToApp", () => {
  it("posts the payload with the bearer token and returns the job path", async () => {
    const { calls, fetchImpl } = fakeFetch(() => json(202, { jobId: 7, path: "/jobs/7" }));
    const result = await sendToApp({ port: 4477, token: TOKEN, payload, fetchImpl });
    expect(result).toEqual({ ok: true, jobPath: "/jobs/7", jobId: 7 });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("http://127.0.0.1:4477/api/intake");
    expect(call.init.method).toBe("POST");
    const headers = call.init.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(call.init.body as string)).toEqual(payload);
  });

  it("sends no cookies, follows no redirects and does not cache", async () => {
    const { calls, fetchImpl } = fakeFetch(() => json(202, { jobId: 1, path: "/jobs/1" }));
    await sendToApp({ port: 4477, token: TOKEN, payload, fetchImpl });
    const init = calls[0]!.init;
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("error");
    expect(init.cache).toBe("no-store");
  });

  it("accepts the port as a string", async () => {
    const { calls, fetchImpl } = fakeFetch(() => json(202, { jobId: 1, path: "/jobs/1" }));
    await sendToApp({ port: "5000", token: TOKEN, payload, fetchImpl });
    expect(calls[0]!.url).toBe("http://127.0.0.1:5000/api/intake");
  });

  it("explains when the app is not running (network error)", async () => {
    const fetchImpl = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    const result = await sendToApp({ port: 4477, token: TOKEN, payload, fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not running/i);
    expect(result.error).toMatch(/4477/);
  });

  it.each([
    [401, /token/i],
    [403, /refused|blocked/i],
    [413, /too large|too big/i],
    [429, /too many|wait/i],
    [500, /error.*500|500/i],
  ])("gives a friendly message for status %i", async (status, pattern) => {
    const { fetchImpl } = fakeFetch(() => new Response("detail the user should not see", { status }));
    const result = await sendToApp({ port: 4477, token: TOKEN, payload, fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(pattern);
    expect(result.error).not.toContain("detail the user should not see");
    expect(result.status).toBe(status);
  });

  it("never puts the token in an error message", async () => {
    for (const status of [401, 403, 413, 429, 500]) {
      const { fetchImpl } = fakeFetch(() => new Response(TOKEN, { status }));
      const result = await sendToApp({ port: 4477, token: TOKEN, payload, fetchImpl });
      expect(result.error).not.toContain(TOKEN);
    }
    const boom = (async () => {
      throw new Error(`failed with ${TOKEN}`);
    }) as unknown as typeof fetch;
    const result = await sendToApp({ port: 4477, token: TOKEN, payload, fetchImpl: boom });
    expect(result.error).not.toContain(TOKEN);
  });

  it("asks for a token before calling the network when none is set", async () => {
    const { calls, fetchImpl } = fakeFetch(() => json(202, {}));
    const result = await sendToApp({ port: 4477, token: "  ", payload, fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/options/i);
    expect(calls).toHaveLength(0);
  });

  it("rejects a bad port before calling the network", async () => {
    const { calls, fetchImpl } = fakeFetch(() => json(202, {}));
    const result = await sendToApp({ port: "nope", token: TOKEN, payload, fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/port/i);
    expect(calls).toHaveLength(0);
  });

  it("times out when the app does not answer", async () => {
    const fetchImpl = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      })) as unknown as typeof fetch;
    const result = await sendToApp({ port: 4477, token: TOKEN, payload, fetchImpl, timeoutMs: 20 });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/did not answer|timed out/i);
  });

  it("still reports success when a 202 body is unreadable, without a job link", async () => {
    const { fetchImpl } = fakeFetch(() => new Response("not json", { status: 202 }));
    const result = await sendToApp({ port: 4477, token: TOKEN, payload, fetchImpl });
    expect(result).toEqual({ ok: true });
  });

  it("drops a job path that is not a plain local path", async () => {
    for (const path of ["https://evil.example/x", "//evil.example/x", "jobs/7", 7, "/logins", "/api/intake", "/jobs/7/done", "/jobs/abc"]) {
      const { fetchImpl } = fakeFetch(() => json(202, { jobId: 7, path }));
      const result = await sendToApp({ port: 4477, token: TOKEN, payload, fetchImpl });
      expect(result.ok).toBe(true);
      expect(result.jobPath).toBeUndefined();
    }
  });
});

function fakeStorage(initial: Record<string, unknown> = {}) {
  const data = { ...initial };
  return {
    data,
    async get(keys: string[]) {
      return Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, data[k]]));
    },
    async set(items: Record<string, unknown>) {
      Object.assign(data, items);
    },
  };
}

describe("loadSettings / saveSettings", () => {
  it("defaults to port 4477 and no token", async () => {
    expect(DEFAULT_PORT).toBe(4477);
    expect(await loadSettings(fakeStorage())).toEqual({ port: 4477, token: "" });
  });

  it("round-trips a saved port and token", async () => {
    const storage = fakeStorage();
    const saved = await saveSettings(storage, { port: "5000", token: ` ${TOKEN} ` });
    expect(saved).toEqual({ ok: true });
    expect(storage.data).toEqual({ port: 5000, token: TOKEN });
    expect(await loadSettings(storage)).toEqual({ port: 5000, token: TOKEN });
  });

  it("refuses an invalid port or an empty token and stores nothing", async () => {
    const storage = fakeStorage();
    const badPort = await saveSettings(storage, { port: "99999", token: TOKEN });
    expect(badPort.ok).toBe(false);
    expect(badPort.error).toMatch(/port/i);
    const noToken = await saveSettings(storage, { port: "4477", token: "   " });
    expect(noToken.ok).toBe(false);
    expect(noToken.error).toMatch(/token/i);
    const spaced = await saveSettings(storage, { port: "4477", token: "ab cd" });
    expect(spaced.ok).toBe(false);
    expect(storage.data).toEqual({});
  });

  it("falls back to the default port when the stored one is invalid", async () => {
    const storage = fakeStorage({ port: "junk", token: TOKEN });
    expect(await loadSettings(storage)).toEqual({ port: 4477, token: TOKEN });
  });
});
