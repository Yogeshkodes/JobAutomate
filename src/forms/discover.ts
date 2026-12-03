import { errors, type Frame, type Locator, type Page, type Request, type Route } from "playwright";
import { isLinkedIn } from "../intake/intake.js";
import {
  APPLY_CANDIDATES_SCRIPT,
  APPLY_CANDIDATE_SELECTOR,
  FORM_MARK_ATTRIBUTE,
  SCAN_SCRIPT,
  type ApplyCandidate,
  type FrameScan,
} from "./pageScripts.js";
import type { Blocker, FormHandle } from "./types.js";

const NAVIGATION_TIMEOUT_MS = 30_000;
const NETWORK_IDLE_TIMEOUT_MS = 3_000;
const CLICK_TIMEOUT_MS = 5_000;
const CLICK_NAVIGATION_TIMEOUT_MS = 5_000;
const MAX_APPLY_HOPS = 2;
const MAX_ERROR_DETAIL_LENGTH = 200;

// "Submit application" is a submit control label, not a way to reach a form, so it is not here.
const APPLY_TEXT = /apply( now| for this job)?|start application/i;
const REGISTER_TEXT = /sign\s*up|create\s+(an\s+)?account|register/i;
const CONTEXT_DESTROYED = /execution context was destroyed|frame was detached/i;
// Frames of the big CAPTCHA providers; the widget markup is checked inside the page as well.
const CAPTCHA_FRAME_URLS: ReadonlyArray<[name: string, pattern: RegExp]> = [
  ["reCAPTCHA", /recaptcha/i],
  ["hCaptcha", /hcaptcha/i],
  ["Turnstile", /challenges\.cloudflare\.com|turnstile/i],
];

export function isBlocker(result: FormHandle | Blocker): result is Blocker {
  return "kind" in result;
}

/**
 * Opens `startUrl` and looks for a form the tool can fill. Returns the form, or the reason
 * it cannot continue; page and browser errors become a `not_found` blocker, never an exception.
 * Never submits anything, and no request to a LinkedIn address leaves the browser.
 */
export async function findApplicationForm(
  page: Page,
  startUrl: string,
): Promise<FormHandle | Blocker> {
  const start = parseHttpUrl(startUrl);
  if (!start) return notFound(startUrl, "That is not a web address the tool can open.");
  if (isLinkedIn(start)) return linkedinBlocker(startUrl);

  let guard: LinkedInGuard;
  try {
    guard = await installLinkedInGuard(page);
  } catch (err) {
    return notFound(startUrl, `The page could not be prepared (${describeError(err)}).`);
  }
  try {
    return await discover(page, start, guard);
  } catch (err) {
    if (guard.blockedNavigation) return linkedinBlocker(guard.blockedNavigation);
    return notFound(
      currentUrl(page, startUrl),
      `The page could not be checked (${describeError(err)}).`,
    );
  } finally {
    await guard.remove();
  }
}

async function discover(
  page: Page,
  start: URL,
  guard: LinkedInGuard,
): Promise<FormHandle | Blocker> {
  const opened = await openPage(page, start.href, guard);
  if (opened) return opened;

  const followed = new Set<string>();
  let wall: Blocker | null = null;
  for (let hop = 0; ; hop++) {
    const scan = await scanPage(page);

    const captcha = scan.captchaNames[0] === undefined ? null : scan.captchaNames.join(" and ");
    if (captcha) {
      return {
        kind: "captcha",
        url: page.url(),
        detail: `A ${captcha} check is on this page. The tool never solves CAPTCHAs.`,
      };
    }

    if (scan.form) return { frame: scan.form.frame, form: scan.form.form, url: page.url() };

    wall = scan.wall ?? wall;
    if (hop >= MAX_APPLY_HOPS) break;

    const step = await followApplyLink(page, followed, guard);
    if (step === "none") break;
    if (step !== "followed") return step;
  }

  return wall ?? notFound(page.url(), "No application form was found on this page.");
}

type LinkedInGuard = {
  /** The LinkedIn address the page itself tried to open, once the guard has stopped it. */
  readonly blockedNavigation: string | null;
  remove(): Promise<void>;
};

/**
 * Aborts every request to a LinkedIn address (frames, redirects, popups and script-started loads
 * included) until `remove()` is called, so the persistent browser profile is never used there.
 * The page route runs ahead of any other route; the context route covers popups, which do not
 * inherit page routes.
 */
async function installLinkedInGuard(page: Page): Promise<LinkedInGuard> {
  let blockedNavigation: string | null = null;

  const handler = async (route: Route): Promise<void> => {
    const request = route.request();
    const target = parseHttpUrl(request.url());
    if (!target || !isLinkedIn(target)) {
      await route.fallback().catch(ignoreClosedPage);
      return;
    }
    if (request.isNavigationRequest() && isTopLevelRequest(request)) {
      blockedNavigation ??= request.url();
    }
    await route.abort("blockedbyclient").catch(ignoreClosedPage);
  };

  const context = page.context();
  await page.route("**/*", handler);
  try {
    await context.route("**/*", handler);
  } catch (err) {
    // Never leave the page route behind if the context route could not be installed.
    await page.unroute("**/*", handler).catch(ignoreClosedPage);
    throw err;
  }
  return {
    get blockedNavigation() {
      return blockedNavigation;
    },
    remove: async () => {
      await page.unroute("**/*", handler).catch(ignoreClosedPage);
      await context.unroute("**/*", handler).catch(ignoreClosedPage);
    },
  };
}

/** True for a navigation of a page itself (this page or a popup), not of an iframe inside it. */
function isTopLevelRequest(request: Request): boolean {
  try {
    return request.frame().parentFrame() === null;
  } catch {
    return false;
  }
}

/** Routing calls fail once the page or context is gone; there is nothing left to guard then. */
function ignoreClosedPage(): void {}

type PageScan = {
  captchaNames: string[];
  form: { frame: Frame; form: FormHandle["form"] } | null;
  /** A login or registration page, when the page has a password field. */
  wall: Blocker | null;
};

/** Scans the page, once more when it navigated underneath the scan. */
async function scanPage(page: Page): Promise<PageScan> {
  try {
    return await scanFrames(page);
  } catch (err) {
    if (!isContextDestroyed(err)) throw err;
    await settle(page);
    return await scanFrames(page);
  }
}

async function scanFrames(page: Page): Promise<PageScan> {
  const scans: Array<{ frame: Frame; scan: FrameScan }> = [];
  const captchaNames = new Set<string>();

  for (const frame of page.frames()) {
    if (isLinkedInFrame(frame)) continue;
    for (const [name, pattern] of CAPTCHA_FRAME_URLS) {
      if (pattern.test(frame.url())) captchaNames.add(name);
    }
    let scan: FrameScan;
    try {
      scan = (await frame.evaluate(SCAN_SCRIPT)) as FrameScan;
    } catch (err) {
      // A frame that was removed while we were looking has nothing left to scan.
      if (frame.isDetached()) continue;
      throw err;
    }
    scans.push({ frame, scan });
    for (const name of scan.captcha) captchaNames.add(name);
  }

  let best: { frame: Frame; rank: number } | null = null;
  for (const { frame, scan } of scans) {
    if (scan.formRank !== null && (!best || scan.formRank > best.rank)) {
      best = { frame, rank: scan.formRank };
    }
  }

  return {
    captchaNames: [...captchaNames],
    form: best
      ? { frame: best.frame, form: best.frame.locator(`[${FORM_MARK_ATTRIBUTE}="1"]`).first() }
      : null,
    wall: describeWall(page, scans),
  };
}

function isLinkedInFrame(frame: Frame): boolean {
  const url = parseHttpUrl(frame.url());
  return url !== null && isLinkedIn(url);
}

function describeWall(
  page: Page,
  scans: ReadonlyArray<{ frame: Frame; scan: FrameScan }>,
): Blocker | null {
  const holder = scans.find(({ scan }) => scan.passwordCount > 0);
  if (!holder) return null;

  const { scan } = holder;
  // Only the title and the buttons count: a sign-in page often has a "Create account" link.
  const heading = [scans[0]?.scan.title ?? "", scan.title, ...scan.buttons].join(" ");
  const isRegister = scan.confirmPassword || REGISTER_TEXT.test(heading);
  const host = hostOf(page.url());
  return isRegister
    ? {
        kind: "register",
        url: page.url(),
        detail: `${host} asks for a new account (sign-up page with a password field) before the form.`,
      }
    : {
        kind: "login",
        url: page.url(),
        detail: `${host} asks for a login (password field) before the form.`,
      };
}

/** Follows the first apply link or button not tried yet. */
async function followApplyLink(
  page: Page,
  followed: Set<string>,
  guard: LinkedInGuard,
): Promise<"followed" | "none" | Blocker> {
  const frame = page.mainFrame();
  const candidates = (await frame.evaluate(APPLY_CANDIDATES_SCRIPT)) as ApplyCandidate[];
  const here = withoutHash(page.url());

  for (const candidate of candidates) {
    if (!APPLY_TEXT.test(candidate.text)) continue;
    // "Apply with LinkedIn" leads to LinkedIn however it is wired up.
    if (/linkedin/i.test(candidate.text)) continue;

    const target = candidate.href ? parseHttpUrl(candidate.href) : null;
    if (target && isLinkedIn(target)) continue;
    const goesElsewhere = target !== null && withoutHash(target.href) !== here;

    const key = goesElsewhere ? withoutHash(target.href) : `${here} button ${candidate.text}`;
    if (followed.has(key)) continue;
    followed.add(key);

    if (goesElsewhere) {
      return (await openPage(page, target.href, guard)) ?? "followed";
    }
    const clickFailure = await clickAndSettle(
      page,
      frame.locator(APPLY_CANDIDATE_SELECTOR).nth(candidate.index),
    );
    if (guard.blockedNavigation) return linkedinBlocker(guard.blockedNavigation);
    return clickFailure ?? redirectedToLinkedIn(page) ?? "followed";
  }
  return "none";
}

/** Clicks a control and waits for the page to settle; a control that cannot be clicked is a blocker. */
async function clickAndSettle(page: Page, control: Locator): Promise<Blocker | null> {
  const before = page.url();
  try {
    await control.click({ timeout: CLICK_TIMEOUT_MS });
  } catch (err) {
    return notFound(before, `An apply button could not be clicked (${describeError(err)}).`);
  }
  try {
    await page.waitForURL((url) => url.href !== before, { timeout: CLICK_NAVIGATION_TIMEOUT_MS });
  } catch (err) {
    // Many apply buttons reveal the form on the same page, so "no navigation" is normal.
    if (!(err instanceof errors.TimeoutError)) throw err;
  }
  await settle(page);
  return null;
}

/** Navigates, waits for the page to settle, and returns a blocker if it cannot be used. */
async function openPage(page: Page, url: string, guard: LinkedInGuard): Promise<Blocker | null> {
  try {
    const response = await page.goto(url, { timeout: NAVIGATION_TIMEOUT_MS, waitUntil: "load" });
    await settle(page);
    if (guard.blockedNavigation) return linkedinBlocker(guard.blockedNavigation);
    const linkedin = redirectedToLinkedIn(page);
    if (linkedin) return linkedin;
    if (response && response.status() >= 400) {
      return notFound(url, `The site answered with HTTP ${response.status()}.`);
    }
    return null;
  } catch (err) {
    if (guard.blockedNavigation) return linkedinBlocker(guard.blockedNavigation);
    return notFound(url, `The page could not be opened (${describeError(err)}).`);
  }
}

/** Many career sites draw their form with scripts after "load"; give them a moment. */
async function settle(page: Page): Promise<void> {
  try {
    await page.waitForLoadState("networkidle", { timeout: NETWORK_IDLE_TIMEOUT_MS });
  } catch (err) {
    // Pages with live connections never go idle; whatever has rendered by now is what we scan.
    if (!(err instanceof errors.TimeoutError)) throw err;
  }
}

function redirectedToLinkedIn(page: Page): Blocker | null {
  const current = parseHttpUrl(page.url());
  return current && isLinkedIn(current) ? linkedinBlocker(page.url()) : null;
}

function linkedinBlocker(url: string): Blocker {
  return {
    kind: "linkedin",
    url,
    detail: "LinkedIn addresses are never opened by the tool. Use the employer's own apply page.",
  };
}

function notFound(url: string, detail: string): Blocker {
  return { kind: "not_found", url, detail };
}

function isContextDestroyed(err: unknown): boolean {
  return err instanceof Error && CONTEXT_DESTROYED.test(err.message);
}

/** First line of a browser error, shortened. Playwright errors carry no page content or secrets. */
function describeError(err: unknown): string {
  if (err instanceof errors.TimeoutError) return "it did not respond in time";
  const message = err instanceof Error ? err.message : String(err);
  const firstLine = message.split("\n")[0]?.trim() || "unknown error";
  return firstLine.length > MAX_ERROR_DETAIL_LENGTH
    ? `${firstLine.slice(0, MAX_ERROR_DETAIL_LENGTH)}...`
    : firstLine;
}

/** The page address for a blocker, or the start URL while the page is still blank or closed. */
function currentUrl(page: Page, fallback: string): string {
  const url = page.url();
  return parseHttpUrl(url) ? url : fallback;
}

function parseHttpUrl(text: string): URL | null {
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function withoutHash(url: string): string {
  const hash = url.indexOf("#");
  return hash === -1 ? url : url.slice(0, hash);
}

function hostOf(url: string): string {
  return parseHttpUrl(url)?.host ?? url;
}
