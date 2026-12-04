import type { Page, Request, Route } from "playwright";
import { MAX_TEXT_CHARS, htmlToText } from "../intake/fetchPage.js";
import { isLinkedIn } from "../intake/intake.js";
import { exclusive, type PipelineDeps } from "../pipeline/processJob.js";
import type { SearchHttp } from "./http.js";

/** D10: a description under this many characters is "thin" and the page behind it is read. */
export const MIN_DESCRIPTION_CHARS = 400;

const DEFAULT_RENDER_TIMEOUT_MS = 20_000;
/** After the page has loaded, scripts that draw the posting get this long to go quiet. */
const SETTLE_MS = 3_000;
const TEXT_SCRIPT = `(() => (document.body ? document.body.innerText : ""))()`;

export type ReadPageDeps = {
  http: SearchHttp;
  openPage: PipelineDeps["openPage"];
  renderTimeoutMs?: number;
  /** Tests only: the fixture server listens on 127.0.0.1. The app never sets this. */
  allowPrivateHosts?: boolean;
};

export type ReadPageResult =
  | { ok: true; text: string }
  | { ok: false; reason: "linkedin" | "blocked" | "unreadable" | "error" };

const PRIVATE_NAME_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".intranet", ".private", ".home.arpa"];

function isPrivateIpv4(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** The eight 16-bit groups of an IPv6 address as `new URL` writes it (hex groups, one optional `::`). Null when unparsable. */
function ipv6Groups(address: string): number[] | null {
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === "") return [];
    const groups = part.split(":").map((group) => (/^[0-9a-f]{1,4}$/i.test(group) ? Number.parseInt(group, 16) : Number.NaN));
    return groups.some(Number.isNaN) ? null : groups;
  };
  const head = parse(halves[0] ?? "");
  const tail = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if (head === null || tail === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  return fill < 1 ? null : [...head, ...Array<number>(fill).fill(0), ...tail];
}

function isPrivateIpv6(address: string): boolean {
  const groups = ipv6Groups(address);
  // An address that cannot be read is not trusted.
  if (groups === null) return true;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  if (groups.every((group) => group === 0) || (groups.slice(0, 7).every((group) => group === 0) && g7 === 1)) return true;
  if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) return true;
  const embedded = (hi: number, lo: number): boolean => isPrivateIpv4(hi >> 8, hi & 0xff) || (hi === 0 && lo === 0);
  // ::ffff:a.b.c.d (mapped), ::a.b.c.d (compatible) and 64:ff9b::/96 (NAT64) carry an IPv4 address in the last 32 bits.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) return embedded(g6, g7);
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return embedded(g6, g7);
  // 6to4 (2002::/16) carries it right after the prefix.
  if (g0 === 0x2002) return embedded(g1, g2);
  return false;
}

/**
 * True for an address that only exists on this machine or its own network: loopback, private ranges,
 * link-local, an IPv6 equivalent, `localhost`, and names with no public suffix. A page found by web
 * search must never make the app talk to its own network. `new URL` has already turned decimal, hex
 * and octal IPv4 spellings into dotted form, so they are caught here too.
 */
export function isPrivateHost(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (host === "") return true;
  if (host.startsWith("[")) return isPrivateIpv6(host.slice(1, -1));
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) return isPrivateIpv4(Number(v4[1]), Number(v4[2]));
  if (!host.includes(".")) return true;
  return PRIVATE_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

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

function refusalFor(url: URL, allowPrivateHosts: boolean): Refusal | null {
  if (isLinkedIn(url)) return "linkedin";
  if (!allowPrivateHosts && isPrivateHost(url)) return "blocked";
  return null;
}

function isTopLevelNavigation(request: Request): boolean {
  try {
    return request.isNavigationRequest() && request.frame().parentFrame() === null;
  } catch {
    return false;
  }
}

/** A redirect target, resolved against the URL it came from; null when it is not http(s). */
function resolveHttpUrl(target: string, base: URL): URL | null {
  try {
    return parseHttpUrl(new URL(target, base).toString());
  } catch {
    return null;
  }
}

type BrowserGuard = { refused(): Refusal | null; remove(): Promise<void> };

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;
const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;

/**
 * Keeps the page on the sites robots.txt was checked for, away from LinkedIn and away from the
 * app's own network. Playwright routes only the first request of a navigation, never the redirect
 * hops behind it, so a top-level navigation is fetched here without following redirects and every
 * hop is checked before the next one is requested. Everything else the page loads is checked
 * against LinkedIn and the private network only. The context route covers popups, which do not
 * inherit page routes.
 */
async function installGuard(
  page: Page,
  allowedSites: Set<string>,
  allowPrivateHosts: boolean,
  timeoutMs: number,
): Promise<BrowserGuard> {
  let refused: Refusal | null = null;

  const verdictFor = (url: URL, topLevel: boolean): Refusal | null => {
    const verdict = refusalFor(url, allowPrivateHosts);
    if (verdict !== null) return verdict;
    return topLevel && !allowedSites.has(siteOf(url)) ? "blocked" : null;
  };

  /** Fetches a top-level navigation hop by hop; a hop that is refused aborts the whole navigation. */
  const navigate = async (route: Route, first: URL): Promise<void> => {
    let url = first;
    for (let hops = 0; ; hops += 1) {
      const response = await route.fetch({ url: url.toString(), maxRedirects: 0, timeout: timeoutMs }).catch(() => null);
      if (!response) return void (await route.abort("failed").catch(() => undefined));
      const location = REDIRECT_STATUSES.has(response.status()) ? response.headers()["location"] : undefined;
      if (location === undefined) {
        const declared = Number(response.headers()["content-length"]);
        if (Number.isFinite(declared) && declared > MAX_DOCUMENT_BYTES) {
          return void (await route.abort("failed").catch(() => undefined));
        }
        return void (await route.fulfill({ response }).catch(() => undefined));
      }
      const next = hops < MAX_REDIRECTS ? resolveHttpUrl(location, url) : null;
      const verdict = next === null ? null : verdictFor(next, true);
      if (next === null || verdict !== null) {
        if (verdict !== null) refused ??= verdict;
        return void (await route.abort("blockedbyclient").catch(() => undefined));
      }
      url = next;
    }
  };

  const handler = async (route: Route): Promise<void> => {
    const request = route.request();
    const target = parseHttpUrl(request.url());
    // data:, blob: and about: stay inside the page.
    if (!target) return route.fallback().catch(() => undefined);
    const topLevel = isTopLevelNavigation(request);
    const verdict = verdictFor(target, topLevel);
    if (verdict !== null) {
      if (topLevel) refused ??= verdict;
      return route.abort("blockedbyclient").catch(() => undefined);
    }
    if (topLevel && request.method() === "GET") return navigate(route, target);
    return route.fallback().catch(() => undefined);
  };

  const context = page.context();
  await page.route("**/*", handler);
  try {
    await context.route("**/*", handler);
  } catch (err) {
    await page.unroute("**/*", handler).catch(() => undefined);
    throw err;
  }
  return {
    refused: () => refused,
    remove: async () => {
      // Routing calls fail once the page or context is gone; there is nothing left to guard then.
      await page.unroute("**/*", handler).catch(() => undefined);
      await context.unroute("**/*", handler).catch(() => undefined);
    },
  };
}

/** Renders the page once in the app browser. Must run inside `exclusive`, because it uses the shared browser profile. */
async function render(url: URL, allowedSites: Set<string>, deps: ReadPageDeps): Promise<ReadPageResult> {
  const timeoutMs = deps.renderTimeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS;
  const allowPrivate = deps.allowPrivateHosts === true;
  const { page, close } = await deps.openPage();
  let guard: BrowserGuard | null = null;
  try {
    page.setDefaultTimeout(timeoutMs);
    guard = await installGuard(page, allowedSites, allowPrivate, timeoutMs);
    try {
      await page.goto(url.toString(), { timeout: timeoutMs, waitUntil: "load" });
    } catch {
      const stopped = guard.refused();
      return stopped ? { ok: false, reason: stopped } : { ok: false, reason: "error" };
    }
    // Pages that draw the posting with scripts may still be fetching it; a page that never goes quiet is read as it is.
    await page.waitForLoadState("networkidle", { timeout: Math.min(SETTLE_MS, timeoutMs) }).catch(() => undefined);

    const current = parseHttpUrl(page.url());
    const stopped = guard.refused() ?? (current ? refusalFor(current, allowPrivate) : "blocked");
    if (stopped) return { ok: false, reason: stopped };
    if (current && !allowedSites.has(siteOf(current))) return { ok: false, reason: "blocked" };

    const rendered = await page.evaluate<string>(TEXT_SCRIPT);
    const text = rendered.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_CHARS);
    return text.length >= MIN_DESCRIPTION_CHARS ? { ok: true, text } : { ok: false, reason: "unreadable" };
  } finally {
    await guard?.remove();
    // The page is gone either way; a failure to close it changes nothing for the caller.
    await close().catch(() => undefined);
  }
}

/**
 * D10: reads the text of a job page. The page is fetched first (robots.txt, politeness and the size
 * cap come with `SearchHttp`); when that gives under 400 characters (a JavaScript career site) the
 * page is rendered once in the app browser, inside the pipeline queue. LinkedIn and addresses on this
 * machine's own network are refused before any request. Call it outside `exclusive`: the render step
 * enters the queue itself.
 */
export async function readJobPage(url: string, deps: ReadPageDeps): Promise<ReadPageResult> {
  const allowPrivate = deps.allowPrivateHosts === true;
  const start = parseHttpUrl(url);
  if (!start) return { ok: false, reason: "error" };
  const refused = refusalFor(start, allowPrivate);
  if (refused) return { ok: false, reason: refused };

  const outcome = await deps.http.get(start.toString(), { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" });
  if (outcome.kind === "blocked") return { ok: false, reason: outcome.why === "linkedin" ? "linkedin" : "blocked" };
  if (outcome.kind !== "ok") return { ok: false, reason: "error" };

  // The client followed redirects itself (each hop robots-checked); where it ended is what counts.
  const landed = parseHttpUrl(outcome.url) ?? start;
  const landedRefusal = refusalFor(landed, allowPrivate);
  if (landedRefusal) return { ok: false, reason: landedRefusal };

  const fetched = htmlToText(outcome.text).slice(0, MAX_TEXT_CHARS);
  if (fetched.length >= MIN_DESCRIPTION_CHARS) return { ok: true, text: fetched };

  try {
    return await exclusive(() => render(landed, new Set([siteOf(start), siteOf(landed)]), deps));
  } catch {
    // The browser could not be opened, the page timed out, or the app is shutting down.
    return { ok: false, reason: "error" };
  }
}
