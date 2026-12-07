import type { Page } from "playwright";
import { installHopGuard } from "../browser/hopGuard.js";
import { MAX_TEXT_CHARS, htmlToText } from "../intake/fetchPage.js";
import { isLinkedIn } from "../intake/intake.js";
import { PipelineClosedError, exclusive, type PipelineDeps } from "../pipeline/processJob.js";
import { isPrivateHost } from "./hostGuard.js";
import type { HttpOutcome, SearchHttp } from "./http.js";

/** D10: a description under this many characters is "thin" and the page behind it is read. */
export const MIN_DESCRIPTION_CHARS = 400;

const DEFAULT_RENDER_TIMEOUT_MS = 20_000;
/** After the page has loaded, scripts that draw the posting get this long to go quiet. */
const SETTLE_MS = 3_000;
/** Closing a page whose script never stops can itself hang; the queue is not held longer than this for it. */
const CLOSE_LIMIT_MS = 5_000;
const TEXT_SCRIPT = `(() => (document.body ? document.body.innerText : ""))()`;

export type ReadPageDeps = {
  http: SearchHttp;
  openPage: PipelineDeps["openPage"];
  renderTimeoutMs?: number;
  /**
   * Tests only: host names on this machine's network the browser may still reach (the fixture
   * server listens on 127.0.0.1). App code never sets this; every other private address is refused.
   */
  testOnlyAllowedPrivateHosts?: readonly string[];
};

/**
 * `transient`: the page could not be read this time (a timeout, a network error, a 5xx or a rate
 * limit, an unreadable robots.txt, a browser that would not start or a page that did not load), so
 * a later try may work. `error`: it will not work later either (a bad URL, a 4xx, a page too big).
 */
export type ReadPageResult =
  | { ok: true; text: string }
  | { ok: false; reason: "linkedin" | "blocked" | "unreadable" | "transient" | "error" };

function parseHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** `www.example.com` and `example.com` are one site for the purpose of "did the browser end up elsewhere". */
function siteOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
}

type Refusal = "linkedin" | "blocked";

function refusalFor(url: URL, allowedPrivate: ReadonlySet<string>): Refusal | null {
  if (isLinkedIn(url)) return "linkedin";
  if (isPrivateHost(url) && !allowedPrivate.has(url.hostname.toLowerCase())) return "blocked";
  return null;
}

/**
 * Renders the page once and reads its text. The page's top-level document may only be on the sites
 * robots.txt was checked for; nothing it loads (redirect hops of frames and subresources included)
 * may reach LinkedIn or this machine's own network. Popups are closed: the posting is on this page.
 */
async function render(
  page: Page,
  url: URL,
  allowedSites: Set<string>,
  allowedPrivate: ReadonlySet<string>,
  timeoutMs: number,
): Promise<ReadPageResult> {
  page.setDefaultTimeout(timeoutMs);
  // The guard also keeps every popup off the network and closes it.
  const guard = await installHopGuard<Refusal>(page, {
    decide: (target, kind) =>
      refusalFor(target, allowedPrivate) ?? (kind === "main" && !allowedSites.has(siteOf(target)) ? "blocked" : null),
  });
  try {
    try {
      await page.goto(url.toString(), { timeout: timeoutMs, waitUntil: "load" });
    } catch {
      const stopped = guard.refused();
      return { ok: false, reason: stopped ? stopped.reason : "transient" };
    }
    // Pages that draw the posting with scripts may still be fetching it; a page that never goes quiet is read as it is.
    await page.waitForLoadState("networkidle", { timeout: Math.min(SETTLE_MS, timeoutMs) }).catch(() => undefined);

    const current = parseHttpUrl(page.url());
    const stopped = guard.refused()?.reason ?? (current ? refusalFor(current, allowedPrivate) : "blocked");
    if (stopped) return { ok: false, reason: stopped };
    if (current && !allowedSites.has(siteOf(current))) return { ok: false, reason: "blocked" };

    const rendered = await page.evaluate<string>(TEXT_SCRIPT);
    const text = rendered.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_CHARS);
    return text.length >= MIN_DESCRIPTION_CHARS ? { ok: true, text } : { ok: false, reason: "unreadable" };
  } finally {
    await guard.remove();
  }
}

/** Waits for `work`, but never longer than `ms`; its outcome does not matter to the caller. */
async function settleWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    work.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * One render in the app browser, with an overall deadline. It runs inside the pipeline queue, and
 * neither a browser that never opens a page nor a page whose script never yields (`evaluate` has no
 * timeout of its own) may hold the queue: at the deadline the read is an error and the page is closed,
 * which also ends anything still waiting on it.
 */
async function renderWithDeadline(url: URL, allowedSites: Set<string>, deps: ReadPageDeps): Promise<ReadPageResult> {
  const timeoutMs = deps.renderTimeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS;
  const allowedPrivate = new Set((deps.testOnlyAllowedPrivateHosts ?? []).map((host) => host.toLowerCase()));
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<"expired">((resolve) => {
    timer = setTimeout(() => resolve("expired"), 2 * timeoutMs + SETTLE_MS);
  });
  const opening = deps.openPage();
  let opened: Awaited<typeof opening> | null = null;
  try {
    const first = await Promise.race([opening, expired]);
    if (first === "expired") {
      // Whatever the browser opens after the deadline is closed at once.
      opening.then((late) => late.close()).catch(() => undefined);
      return { ok: false, reason: "transient" };
    }
    opened = first;
    const reading = render(opened.page, url, allowedSites, allowedPrivate, timeoutMs);
    // After the deadline the read is abandoned; closing the page makes it fail, and that failure is not news.
    reading.catch(() => undefined);
    const outcome = await Promise.race([reading, expired]);
    return outcome === "expired" ? { ok: false, reason: "transient" } : outcome;
  } finally {
    clearTimeout(timer);
    if (opened) await settleWithin(opened.close(), CLOSE_LIMIT_MS);
  }
}

/**
 * D10: reads the text of a job page. The page is fetched first (robots.txt, politeness, the size cap
 * and the refusal of private addresses on every redirect hop come with `SearchHttp`); when that gives
 * under 400 characters (a JavaScript career site) the page is rendered once in the app browser, inside
 * the pipeline queue. LinkedIn and addresses on this machine's own network are refused before any
 * request. Call it outside `exclusive`: the render step enters the queue itself.
 */
export async function readJobPage(url: string, deps: ReadPageDeps): Promise<ReadPageResult> {
  const allowedPrivate = new Set((deps.testOnlyAllowedPrivateHosts ?? []).map((host) => host.toLowerCase()));
  const start = parseHttpUrl(url);
  if (!start) return { ok: false, reason: "error" };
  const refused = refusalFor(start, allowedPrivate);
  if (refused) return { ok: false, reason: refused };

  const outcome = await deps.http.get(start.toString(), { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" });
  if (outcome.kind !== "ok") return { ok: false, reason: failureOf(outcome) };

  // The client followed redirects itself (each hop checked); where it ended is what counts.
  const landed = parseHttpUrl(outcome.url) ?? start;
  const landedRefusal = refusalFor(landed, allowedPrivate);
  if (landedRefusal) return { ok: false, reason: landedRefusal };

  const fetched = htmlToText(outcome.text).slice(0, MAX_TEXT_CHARS);
  if (fetched.length >= MIN_DESCRIPTION_CHARS) return { ok: true, text: fetched };

  try {
    return await exclusive(() => renderWithDeadline(landed, new Set([siteOf(start), siteOf(landed)]), deps));
  } catch (err) {
    // The app is shutting down: the caller stops quietly and the listing is read on a later run.
    if (err instanceof PipelineClosedError) throw err;
    // The browser could not be opened or the page failed.
    return { ok: false, reason: "transient" };
  }
}

/** Why a fetch that gave no page failed, sorted by whether trying again later may help. */
function failureOf(outcome: Exclude<HttpOutcome, { kind: "ok" }>): Exclude<ReadPageResult, { ok: true }>["reason"] {
  switch (outcome.kind) {
    case "blocked":
      if (outcome.why === "linkedin") return "linkedin";
      // An unreadable robots.txt (5xx, network) keeps us out only until it can be read again.
      return outcome.why === "robots_unreadable" ? "transient" : "blocked";
    case "rate_limited":
      return "transient";
    case "error":
      if (outcome.code === "timeout" || outcome.code === "network") return "transient";
      return outcome.code === "http_status" && (outcome.status ?? 0) >= 500 ? "transient" : "error";
    case "not_modified":
      // Page reads never send validators; a 304 here is a server that does not make sense.
      return "error";
  }
}
