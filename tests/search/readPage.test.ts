import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { openDb } from "../../src/db/db.js";
import { PipelineClosedError, exclusive, type PipelineDeps } from "../../src/pipeline/processJob.js";
import { isPrivateHost } from "../../src/search/hostGuard.js";
import { createSearchHttp, type FetchLike, type HttpOutcome, type SearchHttp } from "../../src/search/http.js";
import { MIN_DESCRIPTION_CHARS, readJobPage } from "../../src/search/readPage.js";
import { SearchRepo } from "../../src/search/repo.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

// `exclusive` passes through to the real queue; one test makes it refuse as a shut-down app does.
vi.mock("../../src/pipeline/processJob.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/pipeline/processJob.js")>();
  return { ...actual, exclusive: vi.fn(actual.exclusive) };
});

/** The fixture server's host: the only private address these tests let through. */
const FIXTURE_HOSTS = ["127.0.0.1"];
/**
 * LinkedIn's names and a private-looking name resolve to the local fixture server in this browser,
 * so a request the guard failed to stop shows up in `server.requests` instead of leaving the machine.
 */
const SINK_HOSTS = ["www.linkedin.com", "linkedin.com", "lnkd.in", "wiki.internal"];

let server: FixtureServer;
let browser: { context: BrowserContext; close(): Promise<void> };

beforeAll(async () => {
  const launched: Browser = await chromium.launch({
    headless: true,
    args: [`--host-resolver-rules=${SINK_HOSTS.map((host) => `MAP ${host} 127.0.0.1`).join(", ")}`],
  });
  browser = { context: await launched.newContext(), close: () => launched.close() };
});
afterAll(async () => {
  await browser.close();
});

/** The fixture server's URL for `path` under another host name (one of `SINK_HOSTS`). */
function sinkUrl(host: string, path: string): string {
  const url = new URL(server.url(path));
  url.hostname = host;
  return url.toString();
}

/** Requests that reached the fixture server under one of the sink names. */
function sinkRequests(): string[] {
  return server.requests
    .filter((r) => SINK_HOSTS.some((host) => String(r.headers.host ?? "").startsWith(`${host}:`)))
    .map((r) => `${String(r.headers.host)} ${r.url}`);
}
beforeEach(async () => {
  server = await startFixtureServer();
});
afterEach(async () => {
  await server.close();
});

type Opened = { opened: number; closed: number };

/** A fake job site the browser can open; pages are served by a route, so nothing leaves the machine. */
const MOCK_ORIGIN = "http://jobs.example.test";

function makeOpenPage(counts: Opened, site: Record<string, string> = {}) {
  return vi.fn<PipelineDeps["openPage"]>(async () => {
    const page: Page = await browser.context.newPage();
    await page.route(`${MOCK_ORIGIN}/**`, (route) => {
      const body = site[new URL(route.request().url()).pathname];
      return body === undefined
        ? route.fulfill({ status: 404, contentType: "text/plain", body: "Not found" })
        : route.fulfill({ status: 200, contentType: "text/html", body });
    });
    counts.opened += 1;
    return {
      page,
      close: async () => {
        await page.close();
        counts.closed += 1;
      },
    };
  });
}

function realHttp(fetchImpl: FetchLike = (url, init) => fetch(url, init), allowFixture = true): SearchHttp {
  return createSearchHttp({
    fetchImpl,
    repo: new SearchRepo(openDb(":memory:")),
    now: () => new Date(),
    sleep: async () => undefined,
    hostGapMs: { "127.0.0.1": 0, localhost: 0 },
    ...(allowFixture ? { testOnlyAllowPrivateHosts: true } : {}),
  });
}

/** A client that answers every GET with `outcome` and records the URLs it was asked for. */
function stubHttp(outcome: HttpOutcome): { http: SearchHttp; get: ReturnType<typeof vi.fn> } {
  const get = vi.fn(async () => outcome);
  return { http: { get, postJson: vi.fn() } as unknown as SearchHttp, get };
}

const okText = (text: string, url = "https://jobs.example.com/a"): HttpOutcome => ({
  kind: "ok",
  status: 200,
  url,
  text: `<html><body><p>${text}</p></body></html>`,
  headers: { get: () => null },
});

const LONG = "A role description with enough words to be a real posting. ".repeat(12);

describe("readJobPage: fetch first", () => {
  test("a server page is read with fetch and the browser is not opened", async () => {
    const counts = { opened: 0, closed: 0 };
    const openPage = makeOpenPage(counts);
    const result = await readJobPage(server.url("/search-job.html"), { http: realHttp(), openPage, testOnlyAllowedPrivateHosts: FIXTURE_HOSTS });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toContain("Senior React Developer");
      expect(result.text).toContain("Five or more years of experience");
      expect(result.text).not.toContain("<h1>");
      expect(result.text.length).toBeGreaterThanOrEqual(MIN_DESCRIPTION_CHARS);
    }
    expect(openPage).not.toHaveBeenCalled();
    expect(server.requests.filter((r) => r.url === "/search-job.html")).toHaveLength(1);
  });

  test("the fetched text is capped", async () => {
    const stub = stubHttp(okText("word ".repeat(40_000)));
    const result = await readJobPage("https://jobs.example.com/a", { http: stub.http, openPage: makeOpenPage({ opened: 0, closed: 0 }) });
    expect(result.ok && result.text.length).toBeLessThanOrEqual(50_000);
  });

  test("passing trouble is transient, lasting errors are error, a 403 is blocked, and the browser stays closed", async () => {
    const cases: [HttpOutcome, string][] = [
      [{ kind: "rate_limited", retryAfterMs: 1000 }, "transient"],
      [{ kind: "error", code: "timeout" }, "transient"],
      [{ kind: "error", code: "network" }, "transient"],
      [{ kind: "error", code: "http_status", status: 503 }, "transient"],
      [{ kind: "error", code: "http_status", status: 500 }, "transient"],
      [{ kind: "blocked", why: "robots_unreadable" }, "transient"],
      [{ kind: "error", code: "http_status", status: 404 }, "error"],
      [{ kind: "error", code: "http_status", status: 410 }, "error"],
      [{ kind: "error", code: "too_large" }, "error"],
      [{ kind: "error", code: "too_many_redirects" }, "error"],
      [{ kind: "blocked", why: "robots" }, "blocked"],
      [{ kind: "blocked", why: "forbidden" }, "blocked"],
      [{ kind: "blocked", why: "content_signal" }, "blocked"],
      [{ kind: "not_modified" }, "error"],
    ];
    for (const [outcome, reason] of cases) {
      const counts = { opened: 0, closed: 0 };
      const openPage = makeOpenPage(counts);
      const stub = stubHttp(outcome);
      expect(await readJobPage("https://jobs.example.com/a", { http: stub.http, openPage }), JSON.stringify(outcome)).toEqual({ ok: false, reason });
      expect(openPage).not.toHaveBeenCalled();
    }
  });

  test("a bad or non-http URL is an error without a request", async () => {
    const stub = stubHttp(okText(LONG));
    for (const url of ["not a url", "ftp://jobs.example.com/a", "javascript:alert(1)", ""]) {
      expect(await readJobPage(url, { http: stub.http, openPage: makeOpenPage({ opened: 0, closed: 0 }) })).toEqual({ ok: false, reason: "error" });
    }
    expect(stub.get).not.toHaveBeenCalled();
  });
});

describe("readJobPage: render when the text is thin", () => {
  test("a JS page is rendered with openPage after fetch gave thin text", async () => {
    const counts = { opened: 0, closed: 0 };
    const openPage = makeOpenPage(counts);
    const result = await readJobPage(server.url("/search-js-job.html"), {
      http: realHttp(),
      openPage,
      testOnlyAllowedPrivateHosts: FIXTURE_HOSTS,
      renderTimeoutMs: 10_000,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toContain("Platform Engineer");
      expect(result.text).toContain("Kubernetes");
      expect(result.text.length).toBeGreaterThanOrEqual(MIN_DESCRIPTION_CHARS);
    }
    expect(openPage).toHaveBeenCalledTimes(1);
    // Fetch first (one request), then the browser's own request.
    expect(server.requests.filter((r) => r.url === "/search-js-job.html").length).toBeGreaterThanOrEqual(2);
    expect(counts).toEqual({ opened: 1, closed: 1 });
  });

  test("still thin after the render is unreadable, and the page is closed", async () => {
    const counts = { opened: 0, closed: 0 };
    const openPage = makeOpenPage(counts);
    const result = await readJobPage(server.url("/neutral.html"), { http: realHttp(), openPage, testOnlyAllowedPrivateHosts: FIXTURE_HOSTS });
    expect(result).toEqual({ ok: false, reason: "unreadable" });
    expect(counts).toEqual({ opened: 1, closed: 1 });
  });

  test("the render waits for the pipeline queue (exclusive)", async () => {
    const counts = { opened: 0, closed: 0 };
    const openPage = makeOpenPage(counts);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const busy = exclusive(() => gate);
    const reading = readJobPage(server.url("/search-js-job.html"), { http: realHttp(), openPage, testOnlyAllowedPrivateHosts: FIXTURE_HOSTS });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(openPage).not.toHaveBeenCalled();
    release();
    await busy;
    const result = await reading;
    expect(result.ok).toBe(true);
    expect(openPage).toHaveBeenCalledTimes(1);
  });

  test("a render that cannot open the browser is transient", async () => {
    const openPage = vi.fn<PipelineDeps["openPage"]>(async () => {
      throw new Error("browser crashed with secret detail");
    });
    const stub = stubHttp(okText("thin"));
    expect(await readJobPage("https://jobs.example.com/a", { http: stub.http, openPage })).toEqual({ ok: false, reason: "transient" });
  });

  test("a shut-down pipeline is passed on to the caller, not turned into a page error", async () => {
    vi.mocked(exclusive).mockImplementationOnce(() => Promise.reject(new PipelineClosedError()));
    const openPage = makeOpenPage({ opened: 0, closed: 0 });
    const stub = stubHttp(okText("thin"));
    await expect(readJobPage("https://jobs.example.com/a", { http: stub.http, openPage })).rejects.toBeInstanceOf(PipelineClosedError);
    expect(openPage).not.toHaveBeenCalled();
  });

  test("a page that fails to load is transient and is still closed", async () => {
    const counts = { opened: 0, closed: 0 };
    const openPage = makeOpenPage(counts);
    // Nothing listens on port 9 of this machine: the browser's request fails with a network error.
    const url = "http://127.0.0.1:9/job";
    const stub = stubHttp(okText("thin", url));
    const result = await readJobPage(url, { http: stub.http, openPage, testOnlyAllowedPrivateHosts: FIXTURE_HOSTS, renderTimeoutMs: 2_000 });
    expect(result).toEqual({ ok: false, reason: "transient" });
    expect(counts).toEqual({ opened: 1, closed: 1 });
  });

  test("a page that is too slow is transient and is still closed", async () => {
    const counts = { opened: 0, closed: 0 };
    const openPage = makeOpenPage(counts);
    const url = server.url("/slow?ms=4000");
    const stub = stubHttp(okText("thin", url));
    const result = await readJobPage(url, { http: stub.http, openPage, testOnlyAllowedPrivateHosts: FIXTURE_HOSTS, renderTimeoutMs: 400 });
    expect(result).toEqual({ ok: false, reason: "transient" });
    expect(counts).toEqual({ opened: 1, closed: 1 });
  });
});

describe("readJobPage: refusals", () => {
  test("LinkedIn is refused without a request", async () => {
    const stub = stubHttp(okText(LONG));
    const openPage = makeOpenPage({ opened: 0, closed: 0 });
    for (const url of [
      "https://www.linkedin.com/jobs/view/123",
      "https://LinkedIn.com/jobs",
      "https://lnkd.in/abc",
      "https://foo.lnkd.in/abc",
      "https://www.linkedin.com./jobs/1",
    ]) {
      expect(await readJobPage(url, { http: stub.http, openPage })).toEqual({ ok: false, reason: "linkedin" });
    }
    expect(stub.get).not.toHaveBeenCalled();
    expect(openPage).not.toHaveBeenCalled();
  });

  test("a robots-blocked page is not rendered", async () => {
    server.robots = "disallow-js-job";
    const openPage = makeOpenPage({ opened: 0, closed: 0 });
    const result = await readJobPage(server.url("/search-js-job.html"), { http: realHttp(), openPage, testOnlyAllowedPrivateHosts: FIXTURE_HOSTS });
    expect(result).toEqual({ ok: false, reason: "blocked" });
    expect(openPage).not.toHaveBeenCalled();
    expect(server.requests.some((r) => r.url === "/search-js-job.html")).toBe(false);
  });

  test("loopback and private hosts are refused without a request, by default", async () => {
    const stub = stubHttp(okText(LONG));
    const openPage = makeOpenPage({ opened: 0, closed: 0 });
    for (const url of [
      server.url("/search-job.html"),
      "http://localhost:4477/",
      "http://app.localhost/",
      "http://10.0.0.5/jobs",
      "http://192.168.1.20/jobs",
      "http://172.16.4.1/jobs",
      "http://169.254.169.254/latest/meta-data/",
      "http://0.0.0.0/",
      "http://2130706433/",
      "http://0x7f.1/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[fd00::1]/",
      "http://[fe80::1]/",
      "http://intranet/jobs",
      "http://printer.local/",
      "http://wiki.internal/",
    ]) {
      expect(await readJobPage(url, { http: stub.http, openPage }), url).toEqual({ ok: false, reason: "blocked" });
    }
    expect(stub.get).not.toHaveBeenCalled();
    expect(openPage).not.toHaveBeenCalled();
  });

  test("a fetch that ended on a private address is discarded", async () => {
    const stub = stubHttp(okText(LONG, "http://192.168.0.7/secret"));
    const openPage = makeOpenPage({ opened: 0, closed: 0 });
    expect(await readJobPage("https://jobs.example.com/a", { http: stub.http, openPage })).toEqual({ ok: false, reason: "blocked" });
  });

  test("a fetch that ended on LinkedIn is discarded", async () => {
    const stub = stubHttp(okText(LONG, "https://www.linkedin.com/jobs/view/1"));
    expect(await readJobPage("https://jobs.example.com/a", { http: stub.http, openPage: makeOpenPage({ opened: 0, closed: 0 }) })).toEqual({ ok: false, reason: "linkedin" });
  });

  test("the browser is not allowed to follow a redirect to another host", async () => {
    const counts = { opened: 0, closed: 0 };
    const openPage = makeOpenPage(counts);
    const elsewhere = `http://localhost:${new URL(server.url("/")).port}/search-js-job.html`;
    const start = server.url(`/redirect?to=${encodeURIComponent(elsewhere)}`);
    const stub = stubHttp(okText("thin", start));
    const result = await readJobPage(start, { http: stub.http, openPage, testOnlyAllowedPrivateHosts: FIXTURE_HOSTS, renderTimeoutMs: 5_000 });
    expect(result).toEqual({ ok: false, reason: "blocked" });
    expect(server.requests.some((r) => r.url === "/search-js-job.html")).toBe(false);
    expect(counts).toEqual({ opened: 1, closed: 1 });
  });

  test("the browser never reaches LinkedIn through a redirect", async () => {
    const counts = { opened: 0, closed: 0 };
    const openPage = makeOpenPage(counts);
    const start = server.url(`/redirect?to=${encodeURIComponent("https://www.linkedin.com/jobs/view/1")}`);
    const stub = stubHttp(okText("thin", start));
    const result = await readJobPage(start, { http: stub.http, openPage, testOnlyAllowedPrivateHosts: FIXTURE_HOSTS, renderTimeoutMs: 5_000 });
    expect(result).toEqual({ ok: false, reason: "linkedin" });
    expect(counts).toEqual({ opened: 1, closed: 1 });
  });

  test("the fetch step never requests a private address a public page redirects to", async () => {
    const privateTarget = server.url("/search-job.html");
    // The public page is answered here; anything else goes to the real network stack, which only reaches the fixture server.
    const fetchImpl: FetchLike = async (url, init) =>
      url.startsWith("https://jobs.example.com/")
        ? { status: url.endsWith("/robots.txt") ? 404 : 302, headers: { get: (name) => (name === "location" ? privateTarget : null) }, text: async () => "" }
        : fetch(url, init);
    const openPage = makeOpenPage({ opened: 0, closed: 0 });
    const result = await readJobPage("https://jobs.example.com/a", { http: realHttp(fetchImpl, false), openPage });
    expect(result).toEqual({ ok: false, reason: "blocked" });
    expect(server.requests).toEqual([]);
    expect(openPage).not.toHaveBeenCalled();
  });
});

describe("readJobPage: the browser guard holds for every redirect hop", () => {
  const read = (start: string, openPage: PipelineDeps["openPage"]) =>
    readJobPage(start, {
      http: stubHttp(okText("thin", start)).http,
      openPage,
      testOnlyAllowedPrivateHosts: FIXTURE_HOSTS,
      renderTimeoutMs: 5_000,
    });

  test("a top-level chain of redirects that ends on LinkedIn is stopped before the last hop is sent", async () => {
    const counts = { opened: 0, closed: 0 };
    const linkedin = sinkUrl("www.linkedin.com", "/jobs/view/1");
    const start = server.url(`/redirect?to=${encodeURIComponent(server.url(`/redirect?to=${encodeURIComponent(linkedin)}`))}`);
    expect(await read(start, makeOpenPage(counts))).toEqual({ ok: false, reason: "linkedin" });
    expect(sinkRequests()).toEqual([]);
    expect(counts).toEqual({ opened: 1, closed: 1 });
  });

  test("iframes and images that redirect to LinkedIn or a private address are never requested there", async () => {
    const counts = { opened: 0, closed: 0 };
    const result = await read(server.url("/redirect-hops.html?mode=frames"), makeOpenPage(counts));
        expect(result.ok).toBe(true);
    // Each redirect itself was answered by the fixture server; the hop behind it never left the browser.
    expect(server.requests.filter((r) => r.url.startsWith("/redirect?")).length).toBe(3);
    expect(sinkRequests()).toEqual([]);
    expect(counts).toEqual({ opened: 1, closed: 1 });
  });

  test("a popup is kept off the network, closed, and does not spoil the read", async () => {
    const counts = { opened: 0, closed: 0 };
    const popups: Page[] = [];
    const onPage = (page: Page) => popups.push(page);
    browser.context.on("page", onPage);
    try {
      const result = await read(server.url("/redirect-hops.html?mode=popup"), makeOpenPage(counts));
      expect(result.ok).toBe(true);
    } finally {
      browser.context.off("page", onPage);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Neither the popup's own request (a redirect on the fixture server) nor the hop behind it was sent.
    expect(server.requests.filter((r) => r.url.startsWith("/redirect?"))).toEqual([]);
    expect(sinkRequests()).toEqual([]);
    expect(popups.length).toBeGreaterThanOrEqual(2);
    expect(popups.every((page) => page.isClosed())).toBe(true);
  });
});

describe("readJobPage: popups", () => {
  test("a popup to an address the page itself could use is still never sent", async () => {
    const counts = { opened: 0, closed: 0 };
    const start = server.url("/popup-hops.html?mode=allowed");
    await readJobPage(start, {
      http: stubHttp(okText("thin", start)).http,
      openPage: makeOpenPage(counts),
      testOnlyAllowedPrivateHosts: FIXTURE_HOSTS,
      renderTimeoutMs: 5_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.requests.some((r) => r.url.startsWith("/popup-hops.html"))).toBe(true);
    expect(server.requests.filter((r) => r.url.includes("from=popup"))).toEqual([]);
    expect(counts).toEqual({ opened: 1, closed: 1 });
  });
});

describe("readJobPage: a page that never finishes", () => {
  test("is given up at the deadline, closed, and the pipeline queue is free again", { timeout: 30_000 }, async () => {
    const counts = { opened: 0, closed: 0 };
    const openPage = makeOpenPage(counts);
    const started = Date.now();
    const result = await readJobPage(server.url("/search-spin-job.html"), {
      http: realHttp(),
      openPage,
      testOnlyAllowedPrivateHosts: FIXTURE_HOSTS,
      renderTimeoutMs: 1_000,
    });
    expect(result).toEqual({ ok: false, reason: "transient" });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(counts).toEqual({ opened: 1, closed: 1 });
    const queued = await Promise.race([
      exclusive(async () => "ran"),
      new Promise((resolve) => setTimeout(() => resolve("still blocked"), 2_000)),
    ]);
    expect(queued).toBe("ran");
  });

  test("an openPage that never answers does not hold the queue either", { timeout: 30_000 }, async () => {
    const openPage = vi.fn<PipelineDeps["openPage"]>(() => new Promise(() => undefined));
    const stub = stubHttp(okText("thin"));
    const result = await readJobPage("https://jobs.example.com/a", { http: stub.http, openPage, renderTimeoutMs: 500 });
    expect(result).toEqual({ ok: false, reason: "transient" });
    const queued = await Promise.race([
      exclusive(async () => "ran"),
      new Promise((resolve) => setTimeout(() => resolve("still blocked"), 2_000)),
    ]);
    expect(queued).toBe("ran");
  });
});

describe("isPrivateHost", () => {
  test("public hosts pass", () => {
    for (const host of ["jobs.example.com", "careers.capgemini.com", "8.8.8.8", "1.1.1.1", "172.32.0.1", "11.0.0.1", "100.63.0.1", "[2606:4700::1111]"]) {
      expect(isPrivateHost(new URL(`https://${host}/`)), host).toBe(false);
    }
  });
});
