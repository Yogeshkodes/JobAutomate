import type { Frame, Locator, Page, Route } from "playwright";
import type { Ai, Triage } from "../ai/types.js";
import type { Secrets } from "../config/secrets.js";
import type { Settings } from "../config/settings.js";
import { extractFields, fieldSelector, type FieldDescriptor } from "../forms/fields.js";
import { planFields, type FieldPlan } from "../forms/mapFields.js";
import { SCAN_SCRIPT, type FrameScan } from "../forms/pageScripts.js";
import type { Blocker, FormHandle } from "../forms/types.js";
import { isLinkedIn } from "../intake/intake.js";
import type { Profile } from "../profile/schema.js";
import { generatePassword, type Login, type Vault } from "./vault.js";
import {
  MailReadError,
  waitForVerification,
  type MailSource,
  type WaitOptions,
} from "./verification.js";

export type SignInDeps = {
  vault: Vault;
  mail: MailSource;
  profile: Profile;
  secrets: Secrets;
  settings: Settings;
  ai: Ai;
  job: Triage;
  /** Timing of the wait for the verification mail; tests shorten it. */
  verification?: WaitOptions;
};

/**
 * `reason` is always one of a fixed set of codes: `practice_mode`, `account_creation_disabled`,
 * `captcha`, `login_failed`, `registration_failed`, `registration_incomplete`,
 * `verification_timeout`, `verification_failed`.
 */
export type SignInResult = { ok: true } | { ok: false; reason: string };

type FailureReason = "login_failed" | "registration_failed";

const ACTION_TIMEOUT_MS = 10_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const NAVIGATION_WAIT_MS = 4_000;
const NETWORK_IDLE_TIMEOUT_MS = 3_000;
// Gmail and this machine may disagree on the time; a mail a minute older than the click still counts.
const SINCE_SLACK_MS = 60_000;
// Register, verify, sign in, and a spare step for sites that insert one more page.
const MAX_STEPS = 4;
const MAX_LINK_TEXT_LENGTH = 60;

const REGISTER_LINK = /sign\s*up|create\s+(an\s+)?account|register|join now/i;
const SIGN_IN_LINK = /sign\s*in|log\s*in/i;
// "Sign in with Google" and friends lead away from the site, never to its own form.
const SOCIAL_LOGIN = /google|linkedin|apple|facebook|microsoft|github|twitter|\bsso\b|single sign/i;
const LOGIN_BUTTON = /sign\s*in|log\s*in|continue|submit|next/i;
const REGISTER_BUTTON = /create|sign\s*up|register|join|continue|submit|next/i;
const VERIFY_BUTTON = /verify|confirm|activate|continue|submit|next/i;
const IDENTITY_FIELD = /e-?mail|user\s*name|user\s*id|login/i;
const CODE_FIELD = /code|otp|verification/i;
const CHECK_MAIL =
  /check your (e-?mail|inbox)|(verification|confirmation) (e-?mail|link|code)|verify your (e-?mail|account)|confirm your e-?mail|(sent|e-?mailed) (you |us |a |an )?(verification|confirmation|link|code)/i;
const CONTEXT_DESTROYED = /execution context was destroyed|frame was detached/i;
const CAPTCHA_FRAME_URLS: ReadonlyArray<[name: string, pattern: RegExp]> = [
  ["reCAPTCHA", /recaptcha/i],
  ["hCaptcha", /hcaptcha/i],
  ["Turnstile", /challenges\.cloudflare\.com|turnstile/i],
];

const TEXT_SCRIPT = `(() => (document.body ? document.body.innerText.slice(0, 20000) : ""))()`;
const LABEL_SCRIPT = new Function("el", 'return el.value || el.textContent || "";') as (el: unknown) => string;
const INPUT_TYPE_SCRIPT = new Function(
  "el",
  'return el.tagName === "INPUT" ? (el.getAttribute("type") || "text").toLowerCase() : "";',
) as (el: unknown) => string;

type Ctx = {
  deps: SignInDeps;
  host: string;
  creds: Login | null;
  /** Only mail received after this moment can verify the account. */
  since: Date;
  loginsDone: number;
  /** What to report when the page still wants a password at the end. */
  failure: FailureReason;
};

const fail = (reason: string): SignInResult => ({ ok: false, reason });

/**
 * Gets past a login or registration page: signs in with the saved login, or (only when account
 * creation is allowed) registers with a generated password, confirms the email with the mailed
 * code or link, and signs in. Returns `ok` when the page in front of the browser has no password
 * field and no CAPTCHA, so the caller must look for the application form again.
 *
 * A login and a registration are both writes on someone else's site, so nothing here runs in
 * practice mode. The generated password is stored in the vault before the registration is sent.
 * Failures come back as fixed reason codes only: browser error text can quote what was typed, so
 * it never leaves this module. Never solves CAPTCHAs, never opens a LinkedIn address.
 */
export async function ensureSignedIn(
  page: Page,
  blocker: Blocker,
  deps: SignInDeps,
): Promise<SignInResult> {
  if (deps.settings.practiceMode) return fail("practice_mode");
  if (blocker.kind === "captcha") return fail("captcha");
  if (blocker.kind !== "login" && blocker.kind !== "register") return fail("login_failed");

  const start = parseHttpUrl(page.url());
  if (!start || isLinkedIn(start)) return fail("login_failed");

  const ctx: Ctx = {
    deps,
    host: start.hostname,
    creds: null,
    since: new Date(),
    loginsDone: 0,
    failure: blocker.kind === "register" ? "registration_failed" : "login_failed",
  };
  const removeGuard = await installLinkedInGuard(page);
  try {
    return await run(page, blocker, ctx);
  } catch {
    // Playwright's messages can include the text that was typed (the password among it).
    return fail(ctx.failure);
  } finally {
    await removeGuard();
  }
}

async function run(page: Page, blocker: Blocker, ctx: Ctx): Promise<SignInResult> {
  let scan = await scanAuthPage(page);
  if (scan.captcha) return fail("captcha");

  ctx.creds = ctx.deps.vault.get(ctx.host);
  if (ctx.creds) {
    ctx.failure = "login_failed";
    // A registration page, but this site already has an account: go to its sign-in page.
    if (scan.confirmPassword || blocker.kind === "register") {
      if (!(await followLink(page, SIGN_IN_LINK))) return fail("login_failed");
      scan = await scanAuthPage(page);
      if (scan.captcha) return fail("captcha");
    }
    if (!(await attemptLogin(page, ctx))) return fail("login_failed");
    return finishSignIn(page, ctx);
  }

  if (!ctx.deps.settings.allowAccountCreation) return fail("account_creation_disabled");

  ctx.failure = "registration_failed";
  if (blocker.kind === "login") {
    if (!(await followLink(page, REGISTER_LINK))) return fail("login_failed");
    scan = await scanAuthPage(page);
    if (scan.captcha) return fail("captcha");
  }
  return register(page, ctx);
}

async function register(page: Page, ctx: Ctx): Promise<SignInResult> {
  const handle = await findAuthForm(page);
  if (!handle) return fail("registration_failed");

  const fields = await extractFields(handle);
  const identity = fields.filter(isIdentityField);
  // extractFields leaves out password inputs, so nothing the AI sees can be a password field.
  const others = fields.filter((f) => !isIdentityField(f));
  if (identity.length === 0) return fail("registration_failed");

  const plan = await planFields(others, ctx.deps.job, ctx.deps.profile, ctx.deps.ai);
  if (plan.question !== null) return fail("registration_incomplete");
  const submit = await findSubmit(handle, REGISTER_BUTTON);
  if (!submit) return fail("registration_failed");

  const email = ctx.deps.secrets.gmailAddress;
  const password = generatePassword();
  for (const field of identity) await fillText(handle, field, email);
  await fillPasswords(handle, password);
  await fillPlanned(handle, others, plan);

  // After the fill so a failed fill leaves no entry behind, and before the click so a crash
  // between the click and the next line can never lose the password of a created account.
  ctx.deps.vault.set(ctx.host, email, password);
  ctx.creds = { username: email, password };
  await actAndWait(page, async () => {
    ctx.since = sinceNow();
    await submit.click({ timeout: ACTION_TIMEOUT_MS });
  });
  return finishSignIn(page, ctx);
}

/** Fills the login form with the saved login and submits it. False when there is nothing to fill. */
async function attemptLogin(page: Page, ctx: Ctx): Promise<boolean> {
  const creds = ctx.creds;
  if (!creds) return false;
  const handle = await findAuthForm(page);
  if (!handle) return false;

  const fields = await extractFields(handle);
  const identity = fields.find(isIdentityField) ?? onlyTextField(fields);
  if (!identity) return false;
  const submit = await findSubmit(handle, LOGIN_BUTTON);
  if (!submit) return false;

  ctx.failure = "login_failed";
  ctx.loginsDone += 1;
  await fillText(handle, identity, creds.username);
  await fillPasswords(handle, creds.password);
  await actAndWait(page, async () => {
    ctx.since = sinceNow();
    await submit.click({ timeout: ACTION_TIMEOUT_MS });
  });
  return true;
}

/**
 * Looks at the page after a submit and does the next thing it asks for: a verification code or
 * link, or a sign-in. Ends with `ok` once no password field is left.
 */
async function finishSignIn(page: Page, ctx: Ctx): Promise<SignInResult> {
  let verified = false;
  for (let step = 0; step < MAX_STEPS; step++) {
    const scan = await scanAuthPage(page);
    if (scan.captcha) return fail("captcha");

    if (scan.passwordCount === 0) {
      if (!(await asksForVerification(page, scan.text))) return { ok: true };
      // A second request means the first code or link did not work.
      if (verified) return fail("verification_failed");
      verified = true;
      const done = await completeVerification(page, ctx);
      if (!done.ok) return done;
      continue;
    }

    // A password page again: the registration or login was refused, or the site wants a sign-in now.
    if (scan.confirmPassword || ctx.loginsDone > 0) return fail(ctx.failure);
    if (!(await attemptLogin(page, ctx))) return fail(ctx.failure);
  }
  return fail(ctx.failure);
}

// ---------------------------------------------------------------------------------------------
// Verification

async function completeVerification(page: Page, ctx: Ctx): Promise<SignInResult> {
  let found;
  try {
    found = await waitForVerification(ctx.deps.mail, ctx.host, ctx.since, ctx.deps.verification);
  } catch (err) {
    // MailReadError text is written by the mail module and holds no mail content.
    if (err instanceof MailReadError) return fail("verification_failed");
    throw err;
  }
  if (!found) return fail("verification_timeout");

  if ("link" in found) {
    const target = parseHttpUrl(found.link);
    if (!target || isLinkedIn(target)) return fail("verification_failed");
    await page.goto(target.href, { timeout: NAVIGATION_TIMEOUT_MS, waitUntil: "load" });
    await settle(page);
    return { ok: true };
  }

  const code = await findCodeInput(page);
  if (!code) return fail("verification_failed");
  const form = code.input.locator("xpath=ancestor::form[1]");
  const scope = { frame: code.frame, form: (await form.count()) > 0 ? form.first() : code.frame.locator("body") };
  await actAndWait(page, async () => {
    await code.input.fill(found.code, { timeout: ACTION_TIMEOUT_MS });
    const submit = await findSubmit(scope, VERIFY_BUTTON);
    if (submit) await submit.click({ timeout: ACTION_TIMEOUT_MS });
    else await code.input.press("Enter", { timeout: ACTION_TIMEOUT_MS });
  });
  return { ok: true };
}

async function asksForVerification(page: Page, text: string): Promise<boolean> {
  return CHECK_MAIL.test(text) || (await findCodeInput(page)) !== null;
}

/** A visible text input whose label, placeholder or name says code, OTP or verification. */
async function findCodeInput(page: Page): Promise<{ frame: Frame; input: Locator } | null> {
  for (const frame of usableFrames(page)) {
    const candidates = [
      frame.getByLabel(CODE_FIELD),
      frame.getByPlaceholder(CODE_FIELD),
      frame.locator(
        'input[name*="code" i], input[name*="otp" i], input[name*="verif" i], input[autocomplete="one-time-code"]',
      ),
    ];
    for (const candidate of candidates) {
      for (const input of await candidate.all()) {
        if (!(await input.isVisible()) || !(await input.isEnabled())) continue;
        const type = await input.evaluate(INPUT_TYPE_SCRIPT);
        if (type === "text" || type === "tel" || type === "number") return { frame, input };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// The login or registration form

/** The form around the first visible password input, in the page or one of its frames. */
async function findAuthForm(page: Page): Promise<FormHandle | null> {
  for (const frame of usableFrames(page)) {
    const passwords = frame.locator('input[type="password"]:visible');
    if ((await passwords.count()) === 0) continue;
    const forms = frame.locator("form").filter({ has: frame.locator('input[type="password"]') });
    const form = (await forms.count()) > 0 ? forms.first() : frame.locator("body");
    return { frame, form, url: page.url() };
  }
  return null;
}

function isIdentityField(field: FieldDescriptor): boolean {
  if (field.kind === "email") return true;
  return field.kind === "text" && IDENTITY_FIELD.test(`${field.label} ${field.name ?? ""}`);
}

/** A login form with a single text box, whatever it is called, wants the username there. */
function onlyTextField(fields: FieldDescriptor[]): FieldDescriptor | null {
  const boxes = fields.filter((f) => f.kind === "text" || f.kind === "email" || f.kind === "tel");
  return boxes.length === 1 ? (boxes[0] ?? null) : null;
}

async function fillText(handle: FormHandle, field: FieldDescriptor, value: string): Promise<void> {
  await handle.form.locator(fieldSelector(field.id)).first().fill(value, { timeout: ACTION_TIMEOUT_MS });
}

/** Password inputs carry no field id (they are not extracted), so they are found by type. */
async function fillPasswords(handle: FormHandle, password: string): Promise<void> {
  for (const input of await handle.form.locator('input[type="password"]').all()) {
    if (await input.isVisible()) await input.fill(password, { timeout: ACTION_TIMEOUT_MS });
  }
}

/** A small filler for the extra fields of a registration form; it never submits anything. */
async function fillPlanned(handle: FormHandle, fields: FieldDescriptor[], plan: FieldPlan): Promise<void> {
  const byId = new Map(fields.map((f) => [f.id, f]));
  for (const fill of plan.fills) {
    const field = byId.get(fill.id);
    if (!field) continue;
    const control = handle.form.locator(fieldSelector(field.id)).first();
    switch (field.kind) {
      case "select":
        await control.selectOption({ label: fill.value }, { timeout: ACTION_TIMEOUT_MS });
        break;
      case "radio": {
        const token = field.optionTokens[field.options.indexOf(fill.value)];
        if (token === undefined) throw new Error("A radio field has no matching option.");
        await handle.form.locator(fieldSelector(field.id, token)).first().check({ timeout: ACTION_TIMEOUT_MS });
        break;
      }
      case "checkbox":
        if (fill.value === "true") await control.check({ timeout: ACTION_TIMEOUT_MS });
        break;
      case "file":
        break;
      default:
        await control.fill(fill.value, { timeout: ACTION_TIMEOUT_MS });
    }
  }
}

/** A visible, enabled button that is not a "continue with Google" style button. */
async function findSubmit(
  scope: { frame: Frame; form: Locator },
  name: RegExp,
): Promise<Locator | null> {
  const groups = [
    scope.form.getByRole("button", { name }),
    scope.form.locator("button[type=submit], input[type=submit]"),
    scope.frame.getByRole("button", { name }),
  ];
  for (const group of groups) {
    for (const candidate of await group.all()) {
      if (!(await candidate.isVisible()) || !(await candidate.isEnabled())) continue;
      if (SOCIAL_LOGIN.test(await candidate.evaluate(LABEL_SCRIPT))) continue;
      return candidate;
    }
  }
  return null;
}

/** Follows the first link or non-submit button whose text matches; false when there is none. */
async function followLink(page: Page, pattern: RegExp): Promise<boolean> {
  const candidates = page
    .locator('a[href], button:not([type=submit]), [role="button"]')
    .filter({ hasText: pattern });
  for (const candidate of await candidates.all()) {
    if (!(await candidate.isVisible())) continue;
    const text = (await candidate.innerText()).trim();
    if (text.length > MAX_LINK_TEXT_LENGTH || SOCIAL_LOGIN.test(text)) continue;
    const href = await candidate.getAttribute("href");
    const target = href ? resolveUrl(href, page.url()) : null;
    if (target && isLinkedIn(target)) continue;
    await actAndWait(page, () => candidate.click({ timeout: ACTION_TIMEOUT_MS }));
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Looking at the page

type AuthScan = {
  captcha: string | null;
  passwordCount: number;
  confirmPassword: boolean;
  text: string;
};

/** Scans the page, once more when it navigated underneath the scan. */
async function scanAuthPage(page: Page): Promise<AuthScan> {
  try {
    return await scanOnce(page);
  } catch (err) {
    if (!(err instanceof Error) || !CONTEXT_DESTROYED.test(err.message)) throw err;
    await settle(page);
    return await scanOnce(page);
  }
}

async function scanOnce(page: Page): Promise<AuthScan> {
  const captchas = new Set<string>();
  let passwordCount = 0;
  let confirmPassword = false;

  for (const frame of usableFrames(page)) {
    for (const [name, pattern] of CAPTCHA_FRAME_URLS) {
      if (pattern.test(frame.url())) captchas.add(name);
    }
    let scan: FrameScan;
    try {
      scan = (await frame.evaluate(SCAN_SCRIPT)) as FrameScan;
    } catch (err) {
      // A frame removed while we were looking has nothing left to scan.
      if (frame.isDetached()) continue;
      throw err;
    }
    for (const name of scan.captcha) captchas.add(name);
    passwordCount += scan.passwordCount;
    confirmPassword ||= scan.confirmPassword;
  }

  const text = (await page.mainFrame().evaluate(TEXT_SCRIPT)) as string;
  return {
    captcha: captchas.size > 0 ? [...captchas].join(" and ") : null,
    passwordCount,
    confirmPassword,
    text,
  };
}

function usableFrames(page: Page): Frame[] {
  return page.frames().filter((frame) => {
    const url = parseHttpUrl(frame.url());
    return !(url && isLinkedIn(url));
  });
}

// ---------------------------------------------------------------------------------------------
// Waiting and guarding

/** Runs an action that may navigate (a click) and waits until the page has settled after it. */
async function actAndWait(page: Page, action: () => Promise<void>): Promise<void> {
  const navigated = page
    .waitForEvent("framenavigated", {
      predicate: (frame) => frame === page.mainFrame(),
      timeout: NAVIGATION_WAIT_MS,
    })
    .then(
      () => true,
      // No navigation is normal: many sites swap the page content with scripts.
      () => false,
    );
  await action();
  await navigated;
  await settle(page);
}

/** Many sites draw their forms with scripts after "load"; give them a moment. */
async function settle(page: Page): Promise<void> {
  try {
    await page.waitForLoadState("networkidle", { timeout: NETWORK_IDLE_TIMEOUT_MS });
  } catch (err) {
    // Pages with live connections never go idle; whatever has rendered by now is what we read.
    if (!(err instanceof Error) || err.name !== "TimeoutError") throw err;
  }
}

/**
 * Aborts every request to a LinkedIn address until the returned function is called, so a link or
 * redirect on a sign-in page cannot take the persistent browser profile there. Other requests pass
 * on to the routes that were registered before this one.
 */
async function installLinkedInGuard(page: Page): Promise<() => Promise<void>> {
  const handler = async (route: Route): Promise<void> => {
    const target = parseHttpUrl(route.request().url());
    if (target && isLinkedIn(target)) {
      await route.abort("blockedbyclient").catch(ignoreClosedPage);
      return;
    }
    await route.fallback().catch(ignoreClosedPage);
  };
  await page.route("**/*", handler);
  return async () => {
    await page.unroute("**/*", handler).catch(ignoreClosedPage);
  };
}

/** Routing calls fail once the page is gone; there is nothing left to guard then. */
function ignoreClosedPage(): void {}

function sinceNow(): Date {
  return new Date(Date.now() - SINCE_SLACK_MS);
}

function parseHttpUrl(text: string): URL | null {
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function resolveUrl(href: string, base: string): URL | null {
  try {
    return new URL(href, base);
  } catch {
    return null;
  }
}
