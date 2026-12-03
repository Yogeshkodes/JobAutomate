import { errors, type Frame, type Page } from "playwright";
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
const CLICK_NAVIGATION_TIMEOUT_MS = 5_000;
const MAX_APPLY_HOPS = 2;

const APPLY_TEXT = /apply( now)?|start application|submit application/i;
const REGISTER_TEXT = /sign\s*up|create\s+(an\s+)?account|register/i;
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
 * it cannot continue. Never submits anything and never opens a LinkedIn address.
 */
export async function findApplicationForm(
  page: Page,
  startUrl: string,
): Promise<FormHandle | Blocker> {
  const start = parseHttpUrl(startUrl);
  if (!start) return notFound(startUrl, "That is not a web address the tool can open.");
  if (isLinkedIn(start)) return linkedinBlocker(startUrl);

  const opened = await openPage(page, start.href);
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

    const step = await followApplyLink(page, followed);
    if (step === "none") break;
    if (step !== "followed") return step;
  }

  return wall ?? notFound(page.url(), "No application form was found on this page.");
}

type PageScan = {
  captchaNames: string[];
  form: { frame: Frame; form: FormHandle["form"] } | null;
  /** A login or registration page, when the page has a password field. */
  wall: Blocker | null;
};

async function scanPage(page: Page): Promise<PageScan> {
  const scans: Array<{ frame: Frame; scan: FrameScan }> = [];
  const captchaNames = new Set<string>();

  for (const frame of page.frames()) {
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
): Promise<"followed" | "none" | Blocker> {
  const frame = page.mainFrame();
  const candidates = (await frame.evaluate(APPLY_CANDIDATES_SCRIPT)) as ApplyCandidate[];
  const here = withoutHash(page.url());

  for (const candidate of candidates) {
    if (!APPLY_TEXT.test(candidate.text)) continue;

    const target = candidate.href ? parseHttpUrl(candidate.href) : null;
    if (target && isLinkedIn(target)) continue;
    const goesElsewhere = target !== null && withoutHash(target.href) !== here;

    const key = goesElsewhere ? withoutHash(target.href) : `${here} button ${candidate.text}`;
    if (followed.has(key)) continue;
    followed.add(key);

    if (goesElsewhere) {
      return (await openPage(page, target.href)) ?? "followed";
    }
    await clickAndSettle(page, frame.locator(APPLY_CANDIDATE_SELECTOR).nth(candidate.index));
    return redirectedToLinkedIn(page) ?? "followed";
  }
  return "none";
}

async function clickAndSettle(page: Page, control: ReturnType<Frame["locator"]>): Promise<void> {
  const before = page.url();
  await control.click({ timeout: NAVIGATION_TIMEOUT_MS });
  try {
    await page.waitForURL((url) => url.href !== before, { timeout: CLICK_NAVIGATION_TIMEOUT_MS });
  } catch (err) {
    // Many apply buttons reveal the form on the same page, so "no navigation" is normal.
    if (!(err instanceof errors.TimeoutError)) throw err;
  }
  await settle(page);
}

/** Navigates, waits for the page to settle, and returns a blocker if it cannot be used. */
async function openPage(page: Page, url: string): Promise<Blocker | null> {
  try {
    const response = await page.goto(url, { timeout: NAVIGATION_TIMEOUT_MS, waitUntil: "load" });
    await settle(page);
    const linkedin = redirectedToLinkedIn(page);
    if (linkedin) return linkedin;
    if (response && response.status() >= 400) {
      return notFound(url, `The site answered with HTTP ${response.status()}.`);
    }
    return null;
  } catch (err) {
    const reason = err instanceof Error ? (err.message.split("\n")[0] ?? "unknown error") : String(err);
    return notFound(url, `The page could not be opened (${reason}).`);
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
