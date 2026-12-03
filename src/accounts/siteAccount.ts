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
  registrableDomain,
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
 * `verification_timeout`, `verification_failed`, `cross_site_redirect`, `combined_application_form`.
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
// The verify step only ever clicks one of these.
const VERIFY_BUTTON = /verify|confirm|continue|submit code/i;
// No click in this module ever goes to a control that says it applies for the job: that is the
// form channel's job, with its records, dedup and daily cap (I2).
const APPLICATION_WORDS = /apply|application/i;
// A sign-in or sign-up form with more fillable fields than this, or any file input, is an
// application form that happens to ask for a password.
const MAX_AUTH_FIELDS = 8;
const IDENTITY_FIELD = /e-?mail|user\s*name|user\s*id|login/i;
// A field is a verification-code field only when its label, name or placeholder says so; a bare
// "code" also names postal, country, promo and referral fields on ordinary application forms.
const CODE_FIELD = /verification\s*code|security\s*code|one[ -]?time\s*(code|password)|\botp|passcode/i;
const NOT_CODE_FIELD = /postal|zip|pin\s*code|country|area|promo|referral/i;
// Only a page that says a mail has been sent. "You will get a confirmation email" is a promise
// about later, and "Confirm your email" is a label on a re-type-your-address field.
const CHECK_MAIL =
  /check your (e-?mail|inbox)|(verification|confirmation|activation) (e-?mail|link|code) (has been|was|is being) sent|\b(we|i)(?:'ve| have)? (?:just )?(?:sent|e-?mailed)\b[^.\n]{0,40}\b(verification|confirmation|activation|link|code)/i;
// Most a verification page holds besides its code box; more means an application form.
const MAX_VERIFICATION_FIELDS = 3;
const CONTEXT_DESTROYED = /execution context was destroyed|frame was detached/i;
const CAPTCHA_FRAME_URLS: ReadonlyArray<[name: string, pattern: RegExp]> = [
  ["reCAPTCHA", /recaptcha/i],
  ["hCaptcha", /hcaptcha/i],
  ["Turnstile", /challenges\.cloudflare\.com|turnstile/i],
];

const TEXT_SCRIPT = `(() => (document.body ? document.body.innerText.slice(0, 20000) : ""))()`;
// Everything a control says on it, so a match on any of them counts.
const LABEL_SCRIPT = new Function(
  "el",
  'return [el.getAttribute("aria-label"), el.value, el.textContent].filter(Boolean).join(" ");',
) as (el: unknown) => string;
// Fillable controls of a form as the user sees them; a radio group counts once.
const FILLABLE_COUNT_SCRIPT = new Function(
  "form",
  `
  const visible = (el) => (typeof el.checkVisibility === "function" ? el.checkVisibility({ visibilityProperty: true }) : true);
  const skip = new Set(["hidden", "submit", "button", "image", "reset"]);
  const radios = new Set();
  let count = 0;
  for (const el of form.querySelectorAll("input, select, textarea")) {
    const type = el.tagName === "INPUT" ? (el.getAttribute("type") || "text").toLowerCase() : "";
    if (skip.has(type) || !visible(el)) continue;
    if (type === "radio") {
      const name = el.getAttribute("name") || "";
      if (name !== "" && radios.has(name)) continue;
      radios.add(name);
    }
    count += 1;
  }
  return count;
`,
) as (form: unknown) => number;

/** The auth form is really an application form; the sign-in code never fills or sends it. */
class CombinedApplicationForm extends Error {
  constructor() {
    super("The sign-in form is an application form");
    this.name = "CombinedApplicationForm";
  }
}
// Every piece of text that names an input: aria-label, placeholder, name, id, autocomplete, labels.
const FIELD_TEXT_SCRIPT = new Function(
  "el",
  `
  const parts = [
    el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("name"),
    el.getAttribute("id"), el.getAttribute("autocomplete"),
  ];
  if (el.labels) for (const l of el.labels) parts.push(l.textContent);
  const by = el.getAttribute("aria-labelledby");
  if (by) for (const id of by.split(/\\s+/)) { const n = document.getElementById(id); if (n) parts.push(n.textContent); }
  return parts.filter(Boolean).join(" ");
`,
) as (el: unknown) => string;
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
  } catch (err) {
    if (err instanceof CombinedApplicationForm) return fail("combined_application_form");
    // Playwright's messages can include the text that was typed (the password among it), so only
    // the kind of error is logged, never its message.
    console.error(`Signing in stopped on an unexpected error (${err instanceof Error ? err.name : typeof err}).`);
    return fail(ctx.failure);
  } finally {
    await removeGuard();
  }
}

async function run(page: Page, blocker: Blocker, ctx: Ctx): Promise<SignInResult> {
  let scan = await scanAuthPage(page);
  if (scan.captcha) return fail("captcha");
  // Checked before following any link: such a page needs the form channel, not a sign-in.
  const first = await findAuthForm(page, ctx, blocker.kind === "register" ? "register" : "login");
  if (first) await assertAuthOnly(first);

  ctx.creds = ctx.deps.vault.get(ctx.host);
  if (ctx.creds) {
    ctx.failure = "login_failed";
    // A registration page, but this site already has an account: go to its sign-in page, unless
    // a sign-in form sits right next to the sign-up form.
    // Many sign-up forms have a single password box, so on a registration page a one-password form
    // only counts as a sign-in form when it is a second, separate form next to the sign-up form.
    const passwordForms = await page.mainFrame().locator("form").filter({ has: page.locator('input[type="password"]:visible') }).count();
    const loginHere =
      (blocker.kind !== "register" || passwordForms >= 2) &&
      (await findAuthForm(page, ctx, "login", { exact: true })) !== null;
    if ((scan.confirmPassword || blocker.kind === "register") && !loginHere) {
      if (!(await followLink(page, SIGN_IN_LINK, ctx))) return fail("login_failed");
      if (!onSite(page.url(), ctx)) return fail("cross_site_redirect");
      scan = await scanAuthPage(page);
      if (scan.captcha) return fail("captcha");
    }
    if (!(await attemptLogin(page, ctx))) return fail("login_failed");
    return finishSignIn(page, ctx);
  }

  if (!ctx.deps.settings.allowAccountCreation) return fail("account_creation_disabled");

  ctx.failure = "registration_failed";
  if (blocker.kind === "login") {
    if (!(await followLink(page, REGISTER_LINK, ctx))) return fail("login_failed");
    if (!onSite(page.url(), ctx)) return fail("cross_site_redirect");
    scan = await scanAuthPage(page);
    if (scan.captcha) return fail("captcha");
  }
  return register(page, ctx);
}

async function register(page: Page, ctx: Ctx): Promise<SignInResult> {
  const handle = await findAuthForm(page, ctx, "register");
  if (!handle) return fail("registration_failed");
  await assertAuthOnly(handle);

  const fields = await extractFields(handle);
  const identity = fields.filter(isIdentityField);
  // extractFields leaves out password inputs, so nothing the AI sees can be a password field.
  const others = fields.filter((f) => !isIdentityField(f));
  if (identity.length === 0) return fail("registration_failed");

  const plan = await planFields(others, ctx.deps.job, ctx.deps.profile, ctx.deps.ai);
  if (plan.question !== null) return fail("registration_incomplete");
  const submit = await findSubmit(handle, REGISTER_BUTTON, { exclude: APPLICATION_WORDS });
  if (!submit) return fail("registration_failed");

  const email = ctx.deps.secrets.gmailAddress;
  const password = generatePassword();
  for (const field of identity) await fillText(handle, field, email);
  await fillPasswords(handle, password, ctx);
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
  const handle = await findAuthForm(page, ctx, "login");
  if (!handle) return false;
  await assertAuthOnly(handle);

  const fields = await extractFields(handle);
  const identity = fields.find(isIdentityField) ?? onlyTextField(fields);
  if (!identity) return false;
  const submit = await findSubmit(handle, LOGIN_BUTTON, { exclude: APPLICATION_WORDS });
  if (!submit) return false;

  ctx.failure = "login_failed";
  ctx.loginsDone += 1;
  await fillText(handle, identity, creds.username);
  await fillPasswords(handle, creds.password, ctx);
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
    // A submit that sent the browser to another site ends the attempt: that site gets nothing.
    if (!onSite(page.url(), ctx)) return fail("cross_site_redirect");
    const scan = await scanAuthPage(page);
    if (scan.captcha) return fail("captcha");

    if (scan.passwordCount === 0) {
      if (!(await asksForVerification(page, scan))) return { ok: true };
      // A second request means the first code or link did not work.
      if (verified) return fail("verification_failed");
      verified = true;
      const done = await completeVerification(page, ctx);
      if (!done.ok) return done;
      // The mailed link may land on the site's ATS (a sender the mail check already vouched for).
      // Nothing is typed there; the caller looks for the application form on that page.
      if ("viaLink" in done && !onSite(page.url(), ctx)) return { ok: true };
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

async function completeVerification(
  page: Page,
  ctx: Ctx,
): Promise<SignInResult | { ok: true; viaLink: true }> {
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
    return { ok: true, viaLink: true };
  }

  const code = await findCodeInput(page);
  if (!code) return fail("verification_failed");
  // Decided before anything is typed: a page whose only button is "Submit application" is not
  // a verification page, and pressing Enter there would send the form with its default button.
  const submit = await findSubmit(code.scope, VERIFY_BUTTON, { exclude: APPLICATION_WORDS, formOnly: true });
  if (!submit && (await hasVisibleButton(code.scope))) return fail("verification_failed");
  await actAndWait(page, async () => {
    await code.input.fill(found.code, { timeout: ACTION_TIMEOUT_MS });
    if (submit) await submit.click({ timeout: ACTION_TIMEOUT_MS });
    else await code.input.press("Enter", { timeout: ACTION_TIMEOUT_MS });
  });
  return { ok: true };
}

async function asksForVerification(page: Page, scan: AuthScan): Promise<boolean> {
  if ((await findCodeInput(page)) !== null) return true;
  // An application form that mentions mail is not a verification page.
  return !scan.hasApplicationForm && CHECK_MAIL.test(scan.text);
}

type Scope = { frame: Frame; form: Locator };

/**
 * A visible text input that is labelled as a verification code (see CODE_FIELD) on a form with
 * only a few fields. Only the top-level page is searched.
 */
async function findCodeInput(page: Page): Promise<{ frame: Frame; input: Locator; scope: Scope } | null> {
  const frame = page.mainFrame();
  for (const input of await frame.locator("input").all()) {
    if (!(await input.isVisible()) || !(await input.isEnabled())) continue;
    const type = await input.evaluate(INPUT_TYPE_SCRIPT);
    if (type !== "text" && type !== "tel" && type !== "number") continue;
    const text = (await input.evaluate(FIELD_TEXT_SCRIPT)).replace(/[_.\-]+/g, " ");
    if (!CODE_FIELD.test(text) || NOT_CODE_FIELD.test(text)) continue;

    const form = input.locator("xpath=ancestor::form[1]");
    const scope: Scope = { frame, form: (await form.count()) > 0 ? form.first() : frame.locator("body") };
    if ((await countVisibleFields(scope)) > MAX_VERIFICATION_FIELDS) continue;
    return { frame, input, scope };
  }
  return null;
}

async function countVisibleFields(scope: Scope): Promise<number> {
  const fields = scope.form.locator(
    "input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=image]):not([type=reset]), select, textarea",
  );
  let count = 0;
  for (const field of await fields.all()) if (await field.isVisible()) count += 1;
  return count;
}

async function hasVisibleButton(scope: Scope): Promise<boolean> {
  const buttons = scope.form.locator('button, input[type=submit], input[type=button], [role="button"]');
  for (const button of await buttons.all()) if (await button.isVisible()) return true;
  return false;
}

// ---------------------------------------------------------------------------------------------
// The login or registration form

/**
 * The login or sign-up form of the top-level page, and only while that page is on the site the
 * login belongs to: for "login" the form with exactly one visible password input, for "register"
 * the one with a password and its confirmation (M3). Without such a form, the first form with a
 * visible password input (or the page itself) is used, unless `exact` is set. Frames are never
 * searched: a password input inside an iframe can belong to anyone, and a login is typed only
 * where the user can see whose page it is.
 */
async function findAuthForm(
  page: Page,
  ctx: Ctx,
  mode: "login" | "register",
  opts: { exact?: boolean } = {},
): Promise<FormHandle | null> {
  if (!onSite(page.url(), ctx)) return null;
  const frame = page.mainFrame();
  const visiblePasswords = 'input[type="password"]:visible';
  if ((await frame.locator(visiblePasswords).count()) === 0) return null;
  let fallback: Locator | null = null;
  for (const form of await frame.locator("form").all()) {
    const count = await form.locator(visiblePasswords).count();
    if (count === 0) continue;
    if (mode === "login" ? count === 1 : count >= 2) return { frame, form, url: page.url() };
    fallback ??= form;
  }
  if (opts.exact) return null;
  return { frame, form: fallback ?? frame.locator("body"), url: page.url() };
}

/** Throws CombinedApplicationForm when the form has a file input or too many fields for a sign-in. */
async function assertAuthOnly(handle: FormHandle): Promise<void> {
  if ((await handle.form.locator('input[type="file"]').count()) > 0) throw new CombinedApplicationForm();
  if ((await handle.form.evaluate(FILLABLE_COUNT_SCRIPT)) > MAX_AUTH_FIELDS) throw new CombinedApplicationForm();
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
async function fillPasswords(handle: FormHandle, password: string, ctx: Ctx): Promise<void> {
  // The page may have moved on since the form was found; check again right before typing.
  if (!onSite(handle.frame.url(), ctx)) throw new Error("The page left the site before the password was typed.");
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
  scope: Scope,
  name: RegExp,
  opts: {
    /** Buttons whose text matches are never returned. */
    exclude?: RegExp;
    /** Only buttons that match `name` inside the form; no "any submit button" fallback. */
    formOnly?: boolean;
  } = {},
): Promise<Locator | null> {
  const groups = opts.formOnly
    ? [scope.form.getByRole("button", { name })]
    : [
        scope.form.getByRole("button", { name }),
        scope.form.locator("button[type=submit], input[type=submit]"),
        scope.frame.getByRole("button", { name }),
      ];
  for (const group of groups) {
    for (const candidate of await group.all()) {
      if (!(await candidate.isVisible()) || !(await candidate.isEnabled())) continue;
      const label = await candidate.evaluate(LABEL_SCRIPT);
      if (SOCIAL_LOGIN.test(label) || opts.exclude?.test(label)) continue;
      return candidate;
    }
  }
  return null;
}

/**
 * Follows the first http(s) link or `<button type="button">` whose text matches; false when there
 * is none. Buttons without that type submit their form by default, so they are never used (M2). A
 * link to another site is never followed. A button can navigate anywhere, so the caller checks
 * where the page ended up.
 */
async function followLink(page: Page, pattern: RegExp, ctx: Ctx): Promise<boolean> {
  const candidates = page.locator('a[href], button[type="button"]').filter({ hasText: pattern });
  for (const candidate of await candidates.all()) {
    if (!(await candidate.isVisible())) continue;
    const text = (await candidate.innerText()).trim();
    if (text.length > MAX_LINK_TEXT_LENGTH || SOCIAL_LOGIN.test(text)) continue;
    if (APPLICATION_WORDS.test(await candidate.evaluate(LABEL_SCRIPT))) continue;
    const isLink = await candidate.evaluate(new Function("el", 'return el.tagName === "A";') as (el: unknown) => boolean);
    if (isLink) {
      const href = await candidate.getAttribute("href");
      const target = href ? resolveUrl(href, page.url()) : null;
      if (!target || (target.protocol !== "http:" && target.protocol !== "https:")) continue;
      if (isLinkedIn(target) || !sameSite(target.hostname, ctx.host)) continue;
    }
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
  /** Some frame holds an application-style form (several fields or a file upload). */
  hasApplicationForm: boolean;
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
  let hasApplicationForm = false;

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
    hasApplicationForm ||= scan.formRank !== null;
  }

  const text = (await page.mainFrame().evaluate(TEXT_SCRIPT)) as string;
  return {
    captcha: captchas.size > 0 ? [...captchas].join(" and ") : null,
    passwordCount,
    confirmPassword,
    hasApplicationForm,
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

const IP_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/;

// Hiring platforms that host many employers as subdomains of one registrable domain. Two
// employers' tenants must never count as the same site, so these need an exact host match.
const MULTI_TENANT_DOMAINS = new Set([
  "myworkdayjobs.com",
  "myworkday.com",
  "workday.com",
  "greenhouse.io",
  "lever.co",
  "ashbyhq.com",
  "smartrecruiters.com",
  "icims.com",
  "successfactors.com",
  "successfactors.eu",
  "taleo.net",
  "oraclecloud.com",
  "peoplestrong.com",
]);

/**
 * Whether two host names belong to the same site: equal, or the same registrable domain. IP
 * addresses have no registrable domain, so they only match themselves, and tenants of a shared
 * hiring platform only match their own exact host.
 */
export function sameSite(a: string, b: string): boolean {
  const x = a.toLowerCase().replace(/\.$/, "");
  const y = b.toLowerCase().replace(/\.$/, "");
  if (x === y) return true;
  const isIp = (h: string): boolean => IP_LITERAL.test(h) || h.includes(":") || h.startsWith("[");
  if (isIp(x) || isIp(y)) return false;
  const domain = registrableDomain(x);
  if (MULTI_TENANT_DOMAINS.has(domain)) return false;
  return domain === registrableDomain(y);
}

/** Whether the address is an http(s) page on the site this sign-in is for. */
function onSite(url: string, ctx: Ctx): boolean {
  const parsed = parseHttpUrl(url);
  return parsed !== null && sameSite(parsed.hostname, ctx.host);
}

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
