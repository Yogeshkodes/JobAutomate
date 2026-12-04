import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { openDb } from "../../src/db/db.js";
import { SearchRepo } from "../../src/search/repo.js";
import { createSearchHttp, USER_AGENT, type FetchLike, type SearchHttp } from "../../src/search/http.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

const START = Date.parse("2026-12-04T10:00:00.000Z");
const realFetch: FetchLike = (url, init) => fetch(url, init);

type Setup = {
  http: SearchHttp;
  repo: SearchRepo;
  sleeps: number[];
  seenUrls: string[];
  advance(ms: number): void;
  clock(): number;
};

function setup(
  over: { fetchImpl?: FetchLike; timeoutMs?: number; maxBytes?: number; hostGapMs?: Record<string, number> } = {},
): Setup {
  const repo = new SearchRepo(openDb(":memory:"));
  let t = START;
  const sleeps: number[] = [];
  const seenUrls: string[] = [];
  const inner = over.fetchImpl ?? realFetch;
  const fetchImpl: FetchLike = (url, init) => {
    seenUrls.push(url);
    return inner(url, init);
  };
  const http = createSearchHttp({
    fetchImpl,
    repo,
    now: () => new Date(t),
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    ...(over.timeoutMs !== undefined ? { timeoutMs: over.timeoutMs } : {}),
    ...(over.maxBytes !== undefined ? { maxBytes: over.maxBytes } : {}),
    ...(over.hostGapMs !== undefined ? { hostGapMs: over.hostGapMs } : {}),
  });
  return { http, repo, sleeps, seenUrls, advance: (ms) => (t += ms), clock: () => t };
}

let server: FixtureServer;
beforeEach(async () => {
  server = await startFixtureServer();
});
afterEach(async () => {
  await server.close();
});

const robotsRequests = () => server.requests.filter((r) => r.url === "/robots.txt");
const redirectTo = (to: string) => server.url(`/redirect?to=${encodeURIComponent(to)}`);

describe("USER_AGENT", () => {
  test("is the D3 string with the package version and no personal data", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"), "utf8"),
    ) as { version: string };
    expect(USER_AGENT).toBe(`JobAutomate/${pkg.version} (self-hosted personal job search; respects robots.txt)`);
  });
});

describe("LinkedIn", () => {
  test("a LinkedIn URL is refused before any request", async () => {
    const s = setup();
    for (const url of [
      "https://www.linkedin.com/jobs",
      "https://linkedin.com/jobs/1",
      "https://uk.linkedin.com/x",
      "https://lnkd.in/abc",
      "https://www.linkedin.com./jobs",
    ]) {
      expect(await s.http.get(url)).toEqual({ kind: "blocked", why: "linkedin" });
    }
    expect(await s.http.postJson("https://www.linkedin.com/api", {})).toEqual({ kind: "blocked", why: "linkedin" });
    expect(s.seenUrls).toEqual([]);
    expect(server.requests).toHaveLength(0);
  });

  test("a redirect to LinkedIn is not followed", async () => {
    const s = setup();
    const out = await s.http.get(redirectTo("https://lnkd.in/x"));
    expect(out).toEqual({ kind: "blocked", why: "linkedin" });
    // The fixture server was asked for the redirect, but nothing was ever requested from LinkedIn's host.
    expect(s.seenUrls.some((u) => new URL(u).hostname === "lnkd.in")).toBe(false);
    expect(s.seenUrls.some((u) => u.includes("/redirect?to="))).toBe(true);
  });
});

describe("redirects", () => {
  test("a redirect to an allowed page is followed up to 3 hops", async () => {
    const s = setup();
    const target = server.url("/status/200");
    const threeHops = redirectTo(redirectTo(redirectTo(target)));
    const out = await s.http.get(threeHops);
    expect(out.kind).toBe("ok");
    if (out.kind === "ok") {
      expect(out.text).toBe("ok");
      expect(out.url).toBe(target);
    }
  });

  test("4 hops give too_many_redirects", async () => {
    const s = setup();
    const out = await s.http.get(redirectTo(redirectTo(redirectTo(redirectTo(server.url("/status/200"))))));
    expect(out).toEqual({ kind: "error", code: "too_many_redirects" });
  });

  test("each hop is checked against robots.txt", async () => {
    server.robots = "disallow-private";
    const s = setup();
    const out = await s.http.get(redirectTo("/private/page"));
    expect(out).toEqual({ kind: "blocked", why: "robots" });
    expect(server.requests.some((r) => r.url === "/private/page")).toBe(false);
  });
});

describe("robots.txt", () => {
  test("robots disallow blocks", async () => {
    server.robots = "disallow-private";
    const s = setup();
    expect(await s.http.get(server.url("/private/x"))).toEqual({ kind: "blocked", why: "robots" });
    expect(await s.http.get(server.url("/api/remote-jobs?limit=100"))).toEqual({ kind: "blocked", why: "robots" });
    expect((await s.http.get(server.url("/status/200"))).kind).toBe("ok");
    expect(server.requests.some((r) => r.url.startsWith("/private"))).toBe(false);
  });

  test("a POST is checked against robots.txt too", async () => {
    server.robots = "disallow-private";
    const s = setup();
    expect(await s.http.postJson(server.url("/private/search"), { q: "x" })).toEqual({ kind: "blocked", why: "robots" });
    expect(server.requests.some((r) => r.method === "POST")).toBe(false);
  });

  test("robots 404 allows", async () => {
    const s = setup();
    expect((await s.http.get(server.url("/status/200"))).kind).toBe("ok");
  });

  test("robots 500 blocks for now, and is tried again after an hour", async () => {
    server.robotsStatus = 500;
    const s = setup();
    expect(await s.http.get(server.url("/status/200"))).toEqual({ kind: "blocked", why: "robots" });
    expect(await s.http.get(server.url("/status/200"))).toEqual({ kind: "blocked", why: "robots" });
    expect(robotsRequests()).toHaveLength(1);
    expect(server.requests.some((r) => r.url === "/status/200")).toBe(false);

    server.robotsStatus = null;
    s.advance(61 * 60_000);
    expect((await s.http.get(server.url("/status/200"))).kind).toBe("ok");
    expect(robotsRequests()).toHaveLength(2);
  });

  test("a robots.txt network error blocks for now", async () => {
    const s = setup({
      fetchImpl: (url, init) =>
        url.endsWith("/robots.txt") ? Promise.reject(new Error("boom")) : realFetch(url, init),
    });
    expect(await s.http.get(server.url("/status/200"))).toEqual({ kind: "blocked", why: "robots" });
    expect(s.repo.robots(new URL(server.url("/")).origin)?.status).toBe(0);
  });

  test("robots 403 counts as no rules (4xx allows)", async () => {
    server.robotsStatus = 403;
    const s = setup();
    expect((await s.http.get(server.url("/status/200"))).kind).toBe("ok");
  });

  test("robots 429 blocks for now", async () => {
    server.robotsStatus = 429;
    const s = setup();
    expect(await s.http.get(server.url("/status/200"))).toEqual({ kind: "blocked", why: "robots" });
  });

  test("robots is fetched once per origin per 24 h", async () => {
    server.robots = "allow-all";
    const s = setup();
    await s.http.get(server.url("/status/200"));
    await s.http.get(server.url("/status/404"));
    expect(robotsRequests()).toHaveLength(1);
    s.advance(23 * 3_600_000);
    await s.http.get(server.url("/status/200"));
    expect(robotsRequests()).toHaveLength(1);
    s.advance(2 * 3_600_000);
    await s.http.get(server.url("/status/200"));
    expect(robotsRequests()).toHaveLength(2);
  });

  test("the cached robots.txt is stored in the repo and survives a new client", async () => {
    server.robots = "disallow-private";
    const first = setup();
    await first.http.get(server.url("/status/200"));
    const origin = new URL(server.url("/")).origin;
    const stored = first.repo.robots(origin);
    expect(stored?.status).toBe(200);
    expect(stored?.body).toContain("Disallow: /private");

    const second = createSearchHttp({
      fetchImpl: realFetch,
      repo: first.repo,
      now: () => new Date(first.clock()),
      sleep: async () => {},
    });
    expect(await second.get(server.url("/private/x"))).toEqual({ kind: "blocked", why: "robots" });
    expect(robotsRequests()).toHaveLength(1);
  });

  test("content signal ai-input=no blocks the host", async () => {
    server.robots = "ai-input-no";
    const s = setup();
    expect(await s.http.get(server.url("/status/200"))).toEqual({ kind: "blocked", why: "content_signal" });
    expect(server.requests.some((r) => r.url === "/status/200")).toBe(false);
  });

  test("a content signal that only refuses ai-train does not block", async () => {
    server.robots = "remoteok";
    const s = setup();
    expect((await s.http.get(server.url("/status/200"))).kind).toBe("ok");
  });

  test("the robots.txt request itself carries no conditional headers", async () => {
    const s = setup();
    await s.http.get(server.url("/etag"), { conditional: true });
    const robots = robotsRequests()[0];
    expect(robots?.headers["if-none-match"]).toBeUndefined();
    expect(robots?.headers["if-modified-since"]).toBeUndefined();
  });
});

describe("per-host gap", () => {
  test("requests to one host wait the gap", async () => {
    const s = setup();
    await s.http.get(server.url("/status/200"));
    await s.http.get(server.url("/status/200"));
    // robots.txt is the first request; every later request waits 2 s after the one before it.
    expect(s.sleeps).toEqual([2000, 2000]);
  });

  test("Crawl-delay raises the gap", async () => {
    server.robots = "crawl-delay-5";
    const s = setup();
    await s.http.get(server.url("/status/200"));
    await s.http.get(server.url("/status/200"));
    expect(s.sleeps).toEqual([5000, 5000]);
  });

  test("a gap from hostGapMs applies to that host, and a lower Crawl-delay does not shrink it", async () => {
    server.robots = "lever";
    const s = setup({ hostGapMs: { "127.0.0.1": 31_000 } });
    await s.http.get(server.url("/status/200"));
    expect(s.sleeps).toEqual([31_000]);
  });

  test("remotive.com defaults to a 31 s gap", async () => {
    const calls: string[] = [];
    const s = setup({
      fetchImpl: async (url) => {
        calls.push(url);
        return { status: url.endsWith("/robots.txt") ? 404 : 200, headers: { get: () => null }, text: async () => "[]" };
      },
    });
    await s.http.get("https://remotive.com/api/remote-jobs?limit=1");
    // The robots.txt request counts as a request to the host, so the first real request already waits.
    expect(s.sleeps).toEqual([31_000]);
    await s.http.get("https://remotive.com/api/remote-jobs?limit=2");
    expect(s.sleeps).toEqual([31_000, 31_000]);
    expect(calls).toHaveLength(3);
  });

  test("no sleep when enough time has already passed", async () => {
    const s = setup();
    await s.http.get(server.url("/status/200"));
    s.advance(10_000);
    s.sleeps.length = 0;
    await s.http.get(server.url("/status/200"));
    expect(s.sleeps).toEqual([]);
  });
});

describe("status handling", () => {
  test("429 with Retry-After: 120 gives rate_limited 120000", async () => {
    const s = setup();
    expect(await s.http.get(server.url("/status/429?retry-after=120"))).toEqual({
      kind: "rate_limited",
      retryAfterMs: 120_000,
    });
  });

  test("Retry-After as an HTTP date is read against the clock", async () => {
    const s = setup();
    const date = new Date(START + 90_000).toUTCString();
    const out = await s.http.get(server.url(`/status/429?retry-after=${encodeURIComponent(date)}`));
    // Two sleeps (gap after robots) move the fake clock before the response is read.
    expect(out.kind).toBe("rate_limited");
    if (out.kind === "rate_limited") expect(out.retryAfterMs).toBe(90_000 - 2000);
  });

  test("503 without a header gives rate_limited 3600000", async () => {
    const s = setup();
    expect(await s.http.get(server.url("/status/503"))).toEqual({ kind: "rate_limited", retryAfterMs: 3_600_000 });
  });

  test("an unreadable Retry-After falls back to 1 h", async () => {
    const s = setup();
    expect(await s.http.get(server.url("/status/429?retry-after=soon"))).toEqual({
      kind: "rate_limited",
      retryAfterMs: 3_600_000,
    });
  });

  test("403 gives blocked forbidden and is never retried with another user agent", async () => {
    const s = setup();
    expect(await s.http.get(server.url("/status/403"))).toEqual({ kind: "blocked", why: "forbidden" });
    const hits = server.requests.filter((r) => r.url === "/status/403");
    expect(hits).toHaveLength(1);
  });

  test("500 gives error http_status 500", async () => {
    const s = setup();
    expect(await s.http.get(server.url("/status/500"))).toEqual({ kind: "error", code: "http_status", status: 500 });
  });

  test("404 gives error http_status 404", async () => {
    const s = setup();
    expect(await s.http.get(server.url("/status/404"))).toEqual({ kind: "error", code: "http_status", status: 404 });
  });

  test("a network failure gives error network", async () => {
    const s = setup({
      fetchImpl: (url, init) =>
        url.endsWith("/robots.txt") ? realFetch(url, init) : Promise.reject(new TypeError("fetch failed")),
    });
    expect(await s.http.get(server.url("/status/200"))).toEqual({ kind: "error", code: "network" });
  });

  test("a bad URL gives error bad_url, and so does a non-http scheme", async () => {
    const s = setup();
    expect(await s.http.get("not a url")).toEqual({ kind: "error", code: "bad_url" });
    expect(await s.http.get("file:///etc/passwd")).toEqual({ kind: "error", code: "bad_url" });
    expect(s.seenUrls).toEqual([]);
  });

  test("a 200 gives ok with the text, final URL, status and headers", async () => {
    const s = setup();
    const out = await s.http.get(server.url("/etag"));
    expect(out.kind).toBe("ok");
    if (out.kind === "ok") {
      expect(out.status).toBe(200);
      expect(out.url).toBe(server.url("/etag"));
      expect(JSON.parse(out.text)).toEqual({ path: "/etag" });
      expect(out.headers.get("etag")).toBe('"fixture-v1"');
    }
  });
});

describe("conditional requests", () => {
  test("ETag round trip", async () => {
    const s = setup();
    const url = server.url("/etag");
    expect((await s.http.get(url, { conditional: true })).kind).toBe("ok");
    expect(s.repo.validators(url)).toEqual({ etag: '"fixture-v1"', lastModified: null });
    expect(await s.http.get(url, { conditional: true })).toEqual({ kind: "not_modified" });
    const gets = server.requests.filter((r) => r.url === "/etag");
    expect(gets[0]?.headers["if-none-match"]).toBeUndefined();
    expect(gets[1]?.headers["if-none-match"]).toBe('"fixture-v1"');
  });

  test("Last-Modified round trip", async () => {
    const s = setup();
    const url = server.url("/lastmod");
    expect((await s.http.get(url, { conditional: true })).kind).toBe("ok");
    expect(s.repo.validators(url)).toEqual({ etag: null, lastModified: "Wed, 01 Dec 2027 00:00:00 GMT" });
    expect(await s.http.get(url, { conditional: true })).toEqual({ kind: "not_modified" });
    const gets = server.requests.filter((r) => r.url === "/lastmod");
    expect(gets[1]?.headers["if-modified-since"]).toBe("Wed, 01 Dec 2027 00:00:00 GMT");
  });

  test("without conditional: true nothing is stored or sent", async () => {
    const s = setup();
    const url = server.url("/etag");
    await s.http.get(url);
    expect(s.repo.validators(url)).toBeNull();
    expect((await s.http.get(url)).kind).toBe("ok");
    expect(server.requests.filter((r) => r.url === "/etag").every((r) => r.headers["if-none-match"] === undefined)).toBe(true);
  });
});

describe("limits", () => {
  test("a body over the cap gives too_large (Content-Length known)", async () => {
    const s = setup({ maxBytes: 1000 });
    expect(await s.http.get(server.url("/big?bytes=5000"))).toEqual({ kind: "error", code: "too_large" });
    expect((await s.http.get(server.url("/big?bytes=900"))).kind).toBe("ok");
  });

  test("a body over the cap gives too_large (no Content-Length)", async () => {
    const s = setup({
      maxBytes: 1000,
      fetchImpl: async (url) => ({
        status: url.endsWith("/robots.txt") ? 404 : 200,
        headers: { get: () => null },
        text: async () => "é".repeat(600),
      }),
    });
    // 600 two-byte characters are 1200 bytes.
    expect(await s.http.get("https://example.test/big")).toEqual({ kind: "error", code: "too_large" });
  });

  test("a slow server gives timeout", async () => {
    const s = setup({ timeoutMs: 200 });
    expect(await s.http.get(server.url("/slow?ms=1000"))).toEqual({ kind: "error", code: "timeout" });
  });

  test("a response that stalls while the body is read gives timeout", async () => {
    const s = setup({
      timeoutMs: 100,
      fetchImpl: (url, init) =>
        Promise.resolve({
          status: url.endsWith("/robots.txt") ? 404 : 200,
          headers: { get: () => null },
          text: () =>
            new Promise<string>((_, reject) => {
              init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
            }),
        }),
    });
    expect(await s.http.get("https://example.test/stall")).toEqual({ kind: "error", code: "timeout" });
  });
});

describe("what is sent", () => {
  test("every request sends the exact USER_AGENT and no cookie", async () => {
    const s = setup();
    await s.http.get(server.url("/status/200"));
    await s.http.get(server.url("/etag"), { conditional: true });
    await s.http.get(redirectTo(server.url("/status/200")));
    expect(server.requests.length).toBeGreaterThan(4);
    for (const r of server.requests) {
      expect(r.headers["user-agent"]).toBe(USER_AGENT);
      expect(r.headers["cookie"]).toBeUndefined();
      expect(r.headers["authorization"]).toBeUndefined();
    }
  });

  test("accept is passed through", async () => {
    const s = setup();
    await s.http.get(server.url("/status/200"), { accept: "application/rss+xml" });
    const sent = server.requests.find((r) => r.url === "/status/200");
    expect(sent?.headers["accept"]).toBe("application/rss+xml");
  });

  test("postJson sends the body as JSON", async () => {
    const calls: { url: string; init: Parameters<FetchLike>[1] }[] = [];
    const s = setup({
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return {
          status: url.endsWith("/robots.txt") ? 404 : 200,
          headers: { get: () => null },
          text: async () => '{"total":0}',
        };
      },
    });
    const out = await s.http.postJson("https://example.test/wday/cxs/a/b/jobs", { limit: 20, offset: 0 });
    expect(out.kind).toBe("ok");
    const post = calls.find((c) => c.init.method === "POST");
    expect(post?.url).toBe("https://example.test/wday/cxs/a/b/jobs");
    expect(post?.init.body).toBe('{"limit":20,"offset":0}');
    expect(post?.init.headers["Content-Type"]).toBe("application/json");
    expect(post?.init.headers["User-Agent"]).toBe(USER_AGENT);
    expect(post?.init.redirect).toBe("manual");
  });
});
