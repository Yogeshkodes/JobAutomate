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
  over: {
    fetchImpl?: FetchLike;
    timeoutMs?: number;
    maxBytes?: number;
    hostGapMs?: Record<string, number>;
    /** The fixture server listens on 127.0.0.1, so most tests need the test-only escape hatch. */
    allowPrivate?: boolean;
  } = {},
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
    testOnlyAllowPrivateHosts: over.allowPrivate ?? true,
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

type StubResponse = Awaited<ReturnType<FetchLike>>;

/** A fetch stub: `/robots.txt` answers `robotsTxt` (404 when null), every other URL answers `page`. */
function stubFetch(robotsTxt: string | null, page: () => StubResponse): FetchLike {
  return async (url) => {
    if (url.endsWith("/robots.txt")) {
      return {
        status: robotsTxt === null ? 404 : 200,
        headers: { get: () => null },
        text: async () => robotsTxt ?? "",
      };
    }
    return page();
  };
}

const okPage = (text: string): StubResponse => ({ status: 200, headers: { get: () => null }, text: async () => text });

type StreamProbe = { pulled: number; cancelled: boolean };

/** A body stream of `count` chunks that records how many were pulled and whether it was cancelled. */
function chunkedBody(chunk: Uint8Array, count: number, probe: StreamProbe): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (probe.pulled >= count) {
        controller.close();
        return;
      }
      probe.pulled += 1;
      controller.enqueue(chunk);
    },
    cancel() {
      probe.cancelled = true;
    },
  });
}

/** A streamed 200 whose `text()` must never be called: the cap has to be enforced on the stream. */
function streamedPage(body: ReadableStream<Uint8Array>, contentLength: string | null): StubResponse {
  return {
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === "content-length" ? contentLength : null) },
    body,
    text: async () => {
      throw new Error("text() must not be used when a body stream is present");
    },
  };
}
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
      "HTTPS://WWW.LinkedIn.COM/jobs",
      "https://user@linkedin.com/jobs",
      "https://www.linkedin%2Ecom/jobs",
    ]) {
      expect(await s.http.get(url)).toEqual({ kind: "blocked", why: "linkedin" });
    }
    expect(await s.http.postJson("https://www.linkedin.com/api", {})).toEqual({ kind: "blocked", why: "linkedin" });
    expect(s.seenUrls).toEqual([]);
    expect(server.requests).toHaveLength(0);
  });

  test("a protocol-relative redirect to LinkedIn is not followed", async () => {
    const s = setup();
    expect(await s.http.get(redirectTo("//www.linkedin.com/x"))).toEqual({ kind: "blocked", why: "linkedin" });
    expect(s.seenUrls.some((u) => new URL(u).hostname.endsWith("linkedin.com"))).toBe(false);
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

describe("addresses on this machine or its network", () => {
  type Answer = { status: number; location?: string };
  /** A fetch stub that answers by URL; robots.txt is 404 everywhere unless listed. */
  function routes(answers: Record<string, Answer>): FetchLike {
    return async (url) => {
      const answer = answers[url] ?? (url.endsWith("/robots.txt") ? { status: 404 } : { status: 200 });
      return {
        status: answer.status,
        headers: { get: (name) => (name.toLowerCase() === "location" ? (answer.location ?? null) : null) },
        text: async () => "ok",
      };
    };
  }
  const isPrivateRequest = (url: string) => !new URL(url).hostname.endsWith("example.com");

  test("a loopback, private or link-local start URL is refused before any request, by default", async () => {
    const s = setup({ allowPrivate: false, fetchImpl: routes({}) });
    for (const url of [
      server.url("/status/200"),
      "http://localhost:4477/",
      "http://10.0.0.5/jobs",
      "http://192.168.1.20/jobs",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/",
      "http://2130706433/",
    ]) {
      expect(await s.http.get(url), url).toEqual({ kind: "blocked", why: "private_host" });
    }
    expect(await s.http.postJson("http://10.1.2.3/api", {})).toEqual({ kind: "blocked", why: "private_host" });
    expect(s.seenUrls).toEqual([]);
    expect(server.requests).toHaveLength(0);
  });

  test("a redirect from a public page to a private address is refused before that hop is sent", async () => {
    for (const target of [
      "http://127.0.0.1:4477/settings",
      "http://169.254.169.254/latest/meta-data/",
      "http://192.168.1.1/",
      "http://[::ffff:127.0.0.1]/",
      "//localhost/x",
      "http://intranet/",
    ]) {
      const s = setup({ allowPrivate: false, fetchImpl: routes({ "https://jobs.example.com/a": { status: 302, location: target } }) });
      expect(await s.http.get("https://jobs.example.com/a"), target).toEqual({ kind: "blocked", why: "private_host" });
      expect(s.seenUrls).toContain("https://jobs.example.com/a");
      expect(s.seenUrls.filter(isPrivateRequest), target).toEqual([]);
    }
  });

  test("a redirect deeper in the chain to a private address is refused too", async () => {
    const s = setup({
      allowPrivate: false,
      fetchImpl: routes({
        "https://jobs.example.com/a": { status: 301, location: "https://www.example.com/b" },
        "https://www.example.com/b": { status: 307, location: "http://10.0.0.1/c" },
      }),
    });
    expect(await s.http.postJson("https://jobs.example.com/a", { q: 1 })).toEqual({ kind: "blocked", why: "private_host" });
    expect(s.seenUrls.filter(isPrivateRequest)).toEqual([]);
  });

  test("a robots.txt that redirects to a private address is not followed", async () => {
    const s = setup({
      allowPrivate: false,
      fetchImpl: routes({ "https://jobs.example.com/robots.txt": { status: 302, location: "http://127.0.0.1/robots.txt" } }),
    });
    expect(await s.http.get("https://jobs.example.com/a")).toEqual({ kind: "blocked", why: "robots_unreadable" });
    expect(s.seenUrls.filter(isPrivateRequest)).toEqual([]);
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
    expect(await s.http.get(server.url("/status/200"))).toEqual({ kind: "blocked", why: "robots_unreadable" });
    expect(await s.http.get(server.url("/status/200"))).toEqual({ kind: "blocked", why: "robots_unreadable" });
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
    expect(await s.http.get(server.url("/status/200"))).toEqual({ kind: "blocked", why: "robots_unreadable" });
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
    expect(await s.http.get(server.url("/status/200"))).toEqual({ kind: "blocked", why: "robots_unreadable" });
  });

  test("a stored robots.txt answer of 3xx is unreadable on the cached path too (blocks, never fails open)", async () => {
    const s = setup();
    const origin = new URL(server.url("/")).origin;
    s.repo.saveRobots(origin, { status: 302, body: null, fetchedAt: new Date(s.clock()).toISOString() });
    expect(await s.http.get(server.url("/status/200"))).toEqual({ kind: "blocked", why: "robots_unreadable" });
    expect(server.requests).toHaveLength(0);
    // Unreadable answers are retried after an hour, like a 5xx.
    s.advance(61 * 60_000);
    expect((await s.http.get(server.url("/status/200"))).kind).toBe("ok");
  });

  test("the query string is part of the robots check through the client", async () => {
    const s = setup({
      fetchImpl: stubFetch("User-agent: *\nDisallow: /*?secret=", () => okPage("hi")),
    });
    expect(await s.http.get("https://example.test/jobs?secret=1")).toEqual({ kind: "blocked", why: "robots" });
    expect((await s.http.get("https://example.test/jobs?public=1")).kind).toBe("ok");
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
      testOnlyAllowPrivateHosts: true,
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

  test("a Crawl-delay of exactly 60 s is waited on", async () => {
    const s = setup({ fetchImpl: stubFetch("User-agent: *\nCrawl-delay: 60", () => okPage("hi")) });
    expect((await s.http.get("https://example.test/a")).kind).toBe("ok");
    expect(s.sleeps).toEqual([60_000]);
  });

  test("a Crawl-delay above 60 s blocks the host as robots instead of being waited on", async () => {
    for (const delay of ["61", "86400", "1e308"]) {
      const calls: string[] = [];
      const s = setup({
        fetchImpl: (url, init) => {
          calls.push(url);
          return stubFetch(`User-agent: *\nCrawl-delay: ${delay}`, () => okPage("hi"))(url, init);
        },
      });
      expect(await s.http.get("https://example.test/a")).toEqual({ kind: "blocked", why: "crawl_delay" });
      expect(calls).toEqual(["https://example.test/robots.txt"]);
      expect(s.sleeps.every((ms) => Number.isFinite(ms) && ms <= 60_000)).toBe(true);
    }
  });

  test("an old huge Crawl-delay never makes a later gap infinite", async () => {
    const s = setup({ fetchImpl: stubFetch("User-agent: *\nCrawl-delay: 1e308", () => okPage("hi")) });
    expect(await s.http.get("https://example.test/a")).toEqual({ kind: "blocked", why: "crawl_delay" });
    s.advance(25 * 3_600_000); // robots.txt expired: fetched again, still behind the remembered delay
    expect(await s.http.get("https://example.test/a")).toEqual({ kind: "blocked", why: "crawl_delay" });
    expect(s.sleeps.every((ms) => Number.isFinite(ms) && ms <= 60_000)).toBe(true);
  });

  test("a Crawl-delay that is not finite or is negative is ignored", async () => {
    for (const delay of ["Infinity", "1e999", "-5", "soon"]) {
      const s = setup({ fetchImpl: stubFetch(`User-agent: *\nCrawl-delay: ${delay}`, () => okPage("hi")) });
      expect((await s.http.get("https://example.test/a")).kind).toBe("ok");
      expect(s.sleeps).toEqual([2000]);
    }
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

  test("an absurd Retry-After is clamped to 7 days", async () => {
    const s = setup();
    const week = 7 * 24 * 3_600_000;
    expect(await s.http.get(server.url(`/status/429?retry-after=${"9".repeat(400)}`))).toEqual({
      kind: "rate_limited",
      retryAfterMs: week,
    });
    const far = new Date(START + 400 * 24 * 3_600_000).toUTCString();
    expect(await s.http.get(server.url(`/status/429?retry-after=${encodeURIComponent(far)}`))).toEqual({
      kind: "rate_limited",
      retryAfterMs: week,
    });
  });

  test("a 304 nobody asked for is an http_status error, not not_modified", async () => {
    const s = setup();
    expect(await s.http.get(server.url("/status/304"))).toEqual({ kind: "error", code: "http_status", status: 304 });
    // conditional: true but nothing stored yet means no validator was sent either.
    expect(await s.http.get(server.url("/status/304"), { conditional: true })).toEqual({
      kind: "error",
      code: "http_status",
      status: 304,
    });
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

  test("a streamed body over the cap with no Content-Length is cut off and cancelled early", async () => {
    const probe: StreamProbe = { pulled: 0, cancelled: false };
    const s = setup({
      maxBytes: 1000,
      fetchImpl: stubFetch(null, () =>
        streamedPage(chunkedBody(new Uint8Array(400).fill(97), 100_000, probe), null),
      ),
    });
    expect(await s.http.get("https://example.test/big")).toEqual({ kind: "error", code: "too_large" });
    expect(probe.cancelled).toBe(true);
    // Reads stop at the third chunk (1200 bytes); the stream is not drained.
    expect(probe.pulled).toBeLessThan(10);
  });

  test("a streamed body over the cap behind a small, lying Content-Length is cut off too", async () => {
    const probe: StreamProbe = { pulled: 0, cancelled: false };
    const s = setup({
      maxBytes: 1000,
      fetchImpl: stubFetch(null, () => streamedPage(chunkedBody(new Uint8Array(400).fill(97), 100_000, probe), "10")),
    });
    expect(await s.http.get("https://example.test/big")).toEqual({ kind: "error", code: "too_large" });
    expect(probe.cancelled).toBe(true);
    expect(probe.pulled).toBeLessThan(10);
  });

  test("a streamed body under the cap is decoded, including a character split across chunks", async () => {
    const bytes = new TextEncoder().encode("héllo wörld");
    const split = bytes.indexOf(0xc3) + 1; // between the two bytes of "é"
    const probe: StreamProbe = { pulled: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, split));
        controller.enqueue(bytes.slice(split));
        controller.close();
      },
      cancel() {
        probe.cancelled = true;
      },
    });
    const s = setup({ maxBytes: 1000, fetchImpl: stubFetch(null, () => streamedPage(body, null)) });
    const out = await s.http.get("https://example.test/page");
    expect(out.kind).toBe("ok");
    if (out.kind === "ok") expect(out.text).toBe("héllo wörld");
    expect(probe.cancelled).toBe(false);
  });

  test("a streamed body of exactly the cap is accepted", async () => {
    const probe: StreamProbe = { pulled: 0, cancelled: false };
    const s = setup({
      maxBytes: 1000,
      fetchImpl: stubFetch(null, () => streamedPage(chunkedBody(new Uint8Array(500).fill(97), 2, probe), null)),
    });
    const out = await s.http.get("https://example.test/page");
    expect(out.kind).toBe("ok");
    if (out.kind === "ok") expect(out.text).toHaveLength(1000);
  });

  test("a body stream that errors while being read gives error network", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError("terminated"));
      },
    });
    const s = setup({ fetchImpl: stubFetch(null, () => streamedPage(body, null)) });
    expect(await s.http.get("https://example.test/page")).toEqual({ kind: "error", code: "network" });
  });

  test("the body of a non-2xx answer is cancelled, not left open", async () => {
    const probe: StreamProbe = { pulled: 0, cancelled: false };
    const s = setup({
      fetchImpl: stubFetch(null, () => ({
        status: 500,
        headers: { get: () => null },
        body: chunkedBody(new Uint8Array(10), 100, probe),
        text: async () => "",
      })),
    });
    expect(await s.http.get("https://example.test/page")).toEqual({ kind: "error", code: "http_status", status: 500 });
    expect(probe.cancelled).toBe(true);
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
