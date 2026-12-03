import fs from "node:fs/promises";
import path from "node:path";
import type { Frame, Locator, Page, Route } from "playwright";
import { extractFields, fieldSelector, type FieldDescriptor } from "./fields.js";
import type { FieldPlan } from "./mapFields.js";
import { FORM_MARK_ATTRIBUTE } from "./pageScripts.js";
import type { FormHandle, FormOutcome } from "./types.js";

const MAX_STEPS = 5;
const MAX_FILL_PASSES = 3;
const ACTION_TIMEOUT_MS = 10_000;
const NEXT_SETTLE_MS = 300;
const POLL_MS = 200;
const DEFAULT_SETTLE_TIMEOUT_MS = 15_000;
const MAX_DETAIL_LENGTH = 200;

// D4: what counts as "the site took it".
const SUCCESS_TEXT = /thank|received|submitted|success|application (has been )?sent/i;
const SUCCESS_URL = /thank|success|confirm/i;
// Exact wording on purpose: "Continue with Google" is not a next-step button.
const NEXT_BUTTON = /^\s*(next|continue)\s*(step)?\s*[>→»]*\s*$/i;
const SUBMIT_BUTTON = /submit|apply|send application/i;
// Third-party sign-in buttons that sit inside many application forms; never the way to send it.
const THIRD_PARTY_BUTTON = /apply\s+with|linkedin|indeed|google|facebook|glassdoor/i;
// Words that make a message about "submitted"/"received" a complaint, not a confirmation.
const ERROR_WORDS =
  /\b(?:errors?|invalid|fail(?:ed|ure|s)?|could\s?n[o']t|cannot|can't|unable|not\s+(?:be\s+)?(?:accepted|submitted|sent|received|valid|saved)|required|problem|wrong|try again|please\s+(?:enter|correct|fix|provide))\b/i;
const SAFE_FORM_ID = /^[A-Za-z][\w-]*$/;

export type FillOptions = {
  /** When true the form is filled and photographed but never submitted. */
  practiceMode: boolean;
  /** Where the full-page screenshot goes; the after-submit one gets "-after" before ".png". */
  screenshotPath: string;
  /** How long to wait for the site's answer after the click. Default 15 s (D4). */
  settleTimeoutMs?: number;
  /**
   * Runs once, right before the first click that may send data in real mode (the submit, or an
   * earlier Next). The caller writes its record there, so a crash after the click cannot lose it.
   * If it throws, nothing is clicked. Never runs in practice mode.
   */
  beforeRealClick?: () => void | Promise<void>;
};

type Scope = Locator | Frame;

/**
 * Fills a form from a plan and, outside practice mode, submits it and works out what happened.
 *
 * This is the only place in the tool that clicks a submit control. The practice-mode return sits
 * before the only call that looks for one, and a practice run also aborts every request that is
 * not a GET or HEAD (see `installWriteGuard`), so nothing the page does can send data.
 *
 * Never throws for page problems: they come back as an `error` outcome, or as `unconfirmed` once
 * the submit control, or in real mode a Next control, has been clicked (the application or its
 * first step may have gone through).
 */
export async function fillAndSubmit(
  handle: FormHandle,
  plan: FieldPlan,
  resumeFile: { path: string; filename: string },
  opts: FillOptions,
): Promise<FormOutcome> {
  const page = handle.frame.page();
  const state: RunState = { clicked: false, nextClicked: false, announced: false };
  let guard: WriteGuard | null = null;
  try {
    if (opts.practiceMode) guard = await installWriteGuard(page);

    if (plan.question !== null) {
      await takeScreenshot(page, opts.screenshotPath);
      return {
        kind: "error",
        screenshotPath: opts.screenshotPath,
        detail: "The answers are not complete yet (a question is still open), so nothing was filled.",
      };
    }

    const stopNote = await fillAllSteps(handle, plan, resumeFile, opts, state);
    await takeScreenshot(page, opts.screenshotPath);

    if (opts.practiceMode) {
      const blocked = guard?.blockedCount() ?? 0;
      const blockedNote =
        blocked > 0
          ? ` ${blocked} request${blocked === 1 ? "" : "s"} that would have sent data ${blocked === 1 ? "was" : "were"} blocked.`
          : "";
      return {
        kind: "practiced",
        screenshotPath: opts.screenshotPath,
        detail: `Practice mode: the form was filled and not submitted.${stopNote ? ` ${stopNote}` : ""}${blockedNote}`,
      };
    }
    const outcome = await submitAndClassify(handle, opts, state);
    // An earlier step may already be on the site, so "nothing was sent" would be a lie, and errors
    // on the last step do not mean the site has nothing from this run (Q1).
    if ((outcome.kind === "error" || outcome.kind === "validation_error") && state.nextClicked) {
      return { ...outcome, kind: "unconfirmed", detail: `${outcome.detail} ${AFTER_NEXT_NOTE}` };
    }
    return outcome;
  } catch (err) {
    if (state.clicked || state.nextClicked) return unconfirmedAfterClick(page, opts.screenshotPath, err, state);
    const shotNote = await bestEffortScreenshot(page, opts.screenshotPath);
    if (err instanceof ReloadedAfterNext) {
      return {
        kind: "error",
        screenshotPath: opts.screenshotPath,
        detail: `${err.practiceMessage}${shotNote}`,
      };
    }
    return {
      kind: "error",
      screenshotPath: opts.screenshotPath,
      detail: `The form could not be filled in or sent: ${describeError(err)}${shotNote}`,
    };
  } finally {
    await guard?.remove();
  }
}

type RunState = {
  /** True from the moment the real submit click may have gone out. */
  clicked: boolean;
  /**
   * True from the moment a real-mode Next click may have gone out. Many hiring sites store (or
   * create the application from) a step when Next is clicked, so a failure after it is never
   * "nothing was sent". Practice mode never sets it: its write guard blocks every step post.
   */
  nextClicked: boolean;
  /** True once `beforeRealClick` has run. */
  announced: boolean;
};

/** Runs the caller's write-ahead hook once, before the first real click. */
async function beforeFirstRealClick(opts: FillOptions, state: RunState): Promise<void> {
  if (opts.practiceMode || state.announced) return;
  await opts.beforeRealClick?.();
  state.announced = true;
}

const AFTER_NEXT_NOTE =
  "Next had already been clicked, so the first page may already have been sent. Check the site before trying again.";

class ReloadedAfterNext extends Error {
  readonly practiceMessage =
    "The page reloaded after Next, which this tool cannot follow yet. Nothing was sent.";
  constructor() {
    super("The page reloaded after Next, which this tool cannot follow yet");
  }
}

/** A submit or real Next click went out, so whatever fails now must not look like "nothing was sent". */
async function unconfirmedAfterClick(
  page: Page,
  screenshotPath: string,
  err: unknown,
  state: RunState,
): Promise<FormOutcome> {
  const afterPath = afterScreenshotPath(screenshotPath);
  const saved = await takeScreenshot(page, afterPath).then(
    () => true,
    () => false,
  );
  const detail = state.clicked
    ? `The submit button was clicked, but then something went wrong (${describeError(err)}). The application may have gone through; check the site before trying again.`
    : err instanceof ReloadedAfterNext
      ? `${err.message}. ${AFTER_NEXT_NOTE}`
      : `Something went wrong after Next (${describeError(err)}). ${AFTER_NEXT_NOTE}`;
  return { kind: "unconfirmed", screenshotPath: saved ? afterPath : screenshotPath, detail };
}

// ---------------------------------------------------------------------------------------------
// Practice-mode write guard

type WriteGuard = {
  blockedCount(): number;
  remove(): Promise<void>;
};

/**
 * Aborts every request that is not a GET or HEAD until `remove()` is called. That covers native
 * submits (even from an image input), posts made by scripts, and pages that upload the resume as
 * soon as it is attached. The page route runs ahead of any other route; the context route covers
 * popups, which do not inherit page routes.
 */
async function installWriteGuard(page: Page): Promise<WriteGuard> {
  let blocked = 0;
  const handler = async (route: Route): Promise<void> => {
    const method = route.request().method().toUpperCase();
    if (method === "GET" || method === "HEAD") {
      await route.fallback().catch(ignoreClosedPage);
      return;
    }
    blocked++;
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
    blockedCount: () => blocked,
    remove: async () => {
      await page.unroute("**/*", handler).catch(ignoreClosedPage);
      await context.unroute("**/*", handler).catch(ignoreClosedPage);
    },
  };
}

/** Routing calls fail once the page or context is gone; there is nothing left to guard then. */
function ignoreClosedPage(): void {}

// ---------------------------------------------------------------------------------------------
// Filling

/**
 * Fills the planned fields step by step. Returns a note when practice mode had to stop early.
 * Every pass re-reads the form, which re-marks the visible controls with the same stable ids.
 */
async function fillAllSteps(
  handle: FormHandle,
  plan: FieldPlan,
  resumeFile: { path: string; filename: string },
  opts: FillOptions,
  state: RunState,
): Promise<string | null> {
  const practiceMode = opts.practiceMode;
  const done = new Set<string>();

  for (let step = 1; step <= MAX_STEPS; step++) {
    for (let pass = 0; pass < MAX_FILL_PASSES; pass++) {
      const filled = await fillVisibleFields(handle, plan, resumeFile, done);
      // A fill can reveal more fields (a "yes" that opens a follow-up), so read again until quiet.
      if (filled === 0) break;
    }
    if (step === MAX_STEPS) break;

    const next = await findNextButton(handle);
    if (!next) {
      if (practiceMode && (await hasUnsafeNextControl(handle))) {
        return "It stopped at a Next control it cannot safely click, so later steps were not filled.";
      }
      return null;
    }
    await clickNext(handle, next, opts, state);
    await handle.frame.waitForTimeout(NEXT_SETTLE_MS);
    if ((await handle.form.count()) === 0) throw new ReloadedAfterNext();
  }
  return null;
}

/** Clicks Next. In real mode a click that may have gone out marks the run as past its first step. */
async function clickNext(handle: FormHandle, next: Locator, opts: FillOptions, state: RunState): Promise<void> {
  if (opts.practiceMode) {
    await next.click({ timeout: ACTION_TIMEOUT_MS });
    return;
  }
  const alreadyPast = state.nextClicked;
  const urlsBefore = currentUrls(handle);
  await beforeFirstRealClick(opts, state);
  state.nextClicked = true;
  try {
    await next.click({ timeout: ACTION_TIMEOUT_MS });
  } catch (err) {
    // A click that failed before it went out (hidden, covered, detached) sent nothing.
    if (!alreadyPast && !(await pageMoved(handle, urlsBefore))) state.nextClicked = false;
    throw err;
  }
}

async function fillVisibleFields(
  handle: FormHandle,
  plan: FieldPlan,
  resumeFile: { path: string; filename: string },
  done: Set<string>,
): Promise<number> {
  const descriptors = await extractFields(handle);
  const byId = new Map(descriptors.map((d) => [d.id, d]));
  const resumeIds = new Set(plan.resumeFieldIds);
  let count = 0;

  for (const id of resumeIds) {
    const field = byId.get(id);
    const key = `resume:${id}`;
    if (!field || field.kind !== "file" || done.has(key)) continue;
    await uploadResume(handle, field, resumeFile);
    done.add(key);
    count++;
  }

  for (const fill of plan.fills) {
    const field = byId.get(fill.id);
    if (!field || field.kind === "file" || done.has(fill.id)) continue;
    await fillField(handle, field, fill.value);
    done.add(fill.id);
    count++;
  }
  return count;
}

async function uploadResume(
  handle: FormHandle,
  field: FieldDescriptor,
  resumeFile: { path: string; filename: string },
): Promise<void> {
  const buffer = await fs.readFile(resumeFile.path);
  // The stored file may have an internal name; the site should see the real filename.
  await handle.form.locator(fieldSelector(field.id)).first().setInputFiles(
    { name: resumeFile.filename, mimeType: mimeTypeFor(resumeFile.filename), buffer },
    { timeout: ACTION_TIMEOUT_MS },
  );
}

async function fillField(handle: FormHandle, field: FieldDescriptor, value: string): Promise<void> {
  const control = handle.form.locator(fieldSelector(field.id)).first();
  // The site fills read-only fields itself (a job reference); typing there throws (M7).
  const readOnly = await control.evaluate(
    new Function("el", 'return el.readOnly === true || el.hasAttribute("readonly");') as (el: unknown) => boolean,
    undefined,
    { timeout: ACTION_TIMEOUT_MS },
  );
  if (readOnly) return;
  switch (field.kind) {
    case "select": {
      const option = matchOption(field, value);
      await control.selectOption({ label: option }, { timeout: ACTION_TIMEOUT_MS });
      return;
    }
    case "radio": {
      const option = matchOption(field, value);
      const token = field.optionTokens[field.options.indexOf(option)];
      if (token === undefined) throw new Error(`${quoteLabel(field)} has no matching option.`);
      await handle.form.locator(fieldSelector(field.id, token)).first().check({ timeout: ACTION_TIMEOUT_MS });
      return;
    }
    case "checkbox":
      // Unticked boxes are left out of the plan; anything but a yes is left alone.
      if (/^\s*(?:true|yes)\s*$/i.test(value)) await control.check({ timeout: ACTION_TIMEOUT_MS });
      return;
    case "file":
      return;
    default:
      await control.fill(value, { timeout: ACTION_TIMEOUT_MS });
  }
}

/** The exact option text for a planned value (compared ignoring case and spacing). */
function matchOption(field: FieldDescriptor, value: string): string {
  const wanted = normalise(value);
  const option = field.options.find((o) => normalise(o) === wanted);
  if (option === undefined) throw new Error(`${quoteLabel(field)} has no matching option.`);
  return option;
}

const normalise = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();
const quoteLabel = (field: FieldDescriptor): string => `The field "${truncate(field.label, 80)}"`;

function mimeTypeFor(filename: string): string {
  switch (path.extname(filename).toLowerCase()) {
    case ".pdf":
      return "application/pdf";
    case ".doc":
      return "application/msword";
    case ".docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case ".txt":
      return "text/plain";
    default:
      return "application/octet-stream";
  }
}

// ---------------------------------------------------------------------------------------------
// Buttons

/**
 * The only control that moves to the next step: a visible, enabled `<button type="button">` inside
 * the form whose label says Next or Continue. Other controls that look like Next can submit the
 * form or post a step (image inputs, `role=button` elements, links, buttons without a type), so
 * they are never clicked.
 */
async function findNextButton(handle: FormHandle): Promise<Locator | null> {
  for (const candidate of await handle.form.locator('button[type="button"]').all()) {
    if (!(await candidate.isVisible()) || !(await candidate.isEnabled())) continue;
    if (NEXT_BUTTON.test(await labelOf(candidate))) return candidate;
  }
  return null;
}

/** True when the form holds a Next/Continue-looking control that findNextButton refused. */
async function hasUnsafeNextControl(handle: FormHandle): Promise<boolean> {
  for (const candidate of await handle.form.getByRole("button", { name: NEXT_BUTTON }).all()) {
    if (await candidate.isVisible()) return true;
  }
  return false;
}

/** What a control says on it: its value (inputs), aria-label or text. */
async function labelOf(control: Locator): Promise<string> {
  return control.evaluate(
    new Function(
      "el",
      'return el.getAttribute("aria-label") || el.value || el.textContent || "";',
    ) as (el: unknown) => string,
  );
}

type SubmitCandidate = { control: Locator; label: string; href: string | null; foreign: boolean };

/**
 * Submit control of the form: a submit button or input inside it, a button elsewhere that names
 * the form with `form="<id>"`, or (when there is none of those) the last button whose text says
 * submit/apply/send application. Third-party buttons ("Apply with LinkedIn"), links to another
 * origin and Next/Continue controls are never chosen; null means nothing was safe to click.
 */
async function findSubmitControl(handle: FormHandle): Promise<Locator | null> {
  const formId = await handle.form.getAttribute("id", { timeout: ACTION_TIMEOUT_MS });
  const scopes: { scope: Scope; selectors: string[] }[] = [
    { scope: handle.form, selectors: ["button[type=submit]", "input[type=submit]"] },
  ];
  if (formId && SAFE_FORM_ID.test(formId)) {
    scopes.push({
      scope: handle.frame,
      selectors: [
        `button[form="${formId}"]:not([type]), button[form="${formId}"][type=submit]`,
        `input[type=submit][form="${formId}"]`,
      ],
    });
  }

  for (const { scope, selectors } of scopes) {
    for (const selector of selectors) {
      const found = (await usableCandidates(scope.locator(selector)))[0];
      if (found) return found.control;
    }
  }
  const named = await usableCandidates(handle.form.getByRole("button", { name: SUBMIT_BUTTON }));
  return named.at(-1)?.control ?? null;
}

/** Visible, enabled controls that are not third-party, foreign-origin or Next/Continue controls. */
async function usableCandidates(candidates: Locator): Promise<SubmitCandidate[]> {
  const usable: SubmitCandidate[] = [];
  for (const control of await candidates.all()) {
    if (!(await control.isVisible()) || !(await control.isEnabled())) continue;
    const info = await control.evaluate(
      new Function(
        "el",
        `
        const label = el.getAttribute("aria-label") || el.value || el.getAttribute("alt") || el.textContent || "";
        const target = el.getAttribute("href") || el.getAttribute("formaction");
        let foreign = false;
        if (target) {
          try { foreign = new URL(target, document.baseURI).origin !== location.origin; } catch { foreign = true; }
        }
        return { label: label.replace(/\\s+/g, " ").trim(), href: target, foreign };
        `,
      ) as (el: unknown) => { label: string; href: string | null; foreign: boolean },
    );
    if (NEXT_BUTTON.test(info.label)) continue;
    if (info.foreign || THIRD_PARTY_BUTTON.test(info.label) || THIRD_PARTY_BUTTON.test(info.href ?? "")) continue;
    usable.push({ control, ...info });
  }
  return usable;
}

// ---------------------------------------------------------------------------------------------
// Submitting

type PageSignals = {
  text: string;
  /** Visible error messages and aria-invalid controls that belong to the application form. */
  errors: number;
  errorText: string;
  /** Visible controls of the application form that the browser itself rejects. */
  invalid: number;
  /** The application form switches the browser's own checks off (novalidate). */
  noValidate: boolean;
};

// Runs inside the page. Errors and :invalid controls are read only from the marked application
// form (and, for messages, anything outside other forms), so a footer newsletter form with an
// empty required field is not mistaken for a problem with the application.
const SIGNALS_SCRIPT = `() => {
  const MARK = ${JSON.stringify(FORM_MARK_ATTRIBUTE)};
  const SUCCESS = new RegExp(${JSON.stringify(SUCCESS_TEXT.source)}, "i");
  const ERROR_WORD = new RegExp(${JSON.stringify(ERROR_WORDS.source)}, "i");
  const visible = (el) => (typeof el.checkVisibility === "function" ? el.checkVisibility({ visibilityProperty: true }) : true);
  const form = document.querySelector("[" + MARK + '="1"]');
  const inOtherForm = (el) => {
    const owner = el.closest("form");
    return form !== null && owner !== null && owner !== form && !owner.contains(form) && !form.contains(owner);
  };
  const isSuccessNote = (el) => {
    if (el.closest('[role="alert"], [aria-live]') === null) return false;
    const text = el.textContent || "";
    return SUCCESS.test(text) && !ERROR_WORD.test(text);
  };
  const messages = Array.from(document.querySelectorAll('[role="alert"], .error, .errors, .field-error, .validation-error, .invalid-feedback, [class*="error" i]'))
    .filter((el) => visible(el) && (el.textContent || "").trim() !== "" && !inOtherForm(el) && !isSuccessNote(el));
  const flagged = Array.from(document.querySelectorAll('[aria-invalid="true"]')).filter((el) => visible(el) && !inOtherForm(el));
  const invalid = form === null ? [] : Array.from(form.querySelectorAll("input:invalid, select:invalid, textarea:invalid"))
    .filter((el) => visible(el) && !el.disabled && el.type !== "hidden");
  const owner = form === null ? null : form.closest("form");
  return {
    text: document.body ? document.body.innerText.slice(0, 20000) : "",
    errors: messages.length + flagged.length,
    errorText: messages[0] ? messages[0].textContent.replace(/\\s+/g, " ").trim().slice(0, 200) : "",
    invalid: invalid.length,
    noValidate: owner !== null && owner.noValidate,
  };
}`;

/** Reads the page the browser shows now; null while it is mid-navigation. */
async function readSignals(handle: FormHandle): Promise<PageSignals | null> {
  const run = new Function(`return (${SIGNALS_SCRIPT})();`) as () => PageSignals;
  const merged: PageSignals = { text: "", errors: 0, errorText: "", invalid: 0, noValidate: false };
  let read = false;

  // The form's own frame decides about errors; the page text is also read from the top frame,
  // because an embedded form often leaves its frame for a confirmation page.
  const frames = new Set([handle.frame, handle.frame.page().mainFrame()]);
  for (const frame of frames) {
    try {
      const signals = await frame.evaluate(run);
      read = true;
      merged.text += `\n${signals.text}`;
      if (frame === handle.frame) {
        merged.errors = signals.errors;
        merged.errorText = signals.errorText;
        merged.invalid = signals.invalid;
        merged.noValidate = signals.noValidate;
      }
    } catch {
      // The frame is navigating or gone; the next poll reads the new page.
    }
  }
  return read ? merged : null;
}

function currentUrls(handle: FormHandle): string {
  return `${handle.frame.url()}|${handle.frame.page().url()}`;
}

async function submitAndClassify(
  handle: FormHandle,
  opts: FillOptions,
  state: RunState,
): Promise<FormOutcome> {
  const page = handle.frame.page();
  const submit = await findSubmitControl(handle);
  if (!submit) {
    return {
      kind: "error",
      screenshotPath: opts.screenshotPath,
      detail: "The form has no submit control the tool can safely click, so nothing was clicked or sent.",
    };
  }

  const urlsBefore = currentUrls(handle);
  const before = await readSignals(handle);
  const successTextBefore = before !== null && SUCCESS_TEXT.test(before.text);
  const errorsBefore = before?.errors ?? 0;
  // A submit control with formnovalidate skips the browser's checks, so :invalid means nothing.
  const skipsValidation = await submit.evaluate(
    new Function("el", 'return el.hasAttribute("formnovalidate");') as (el: unknown) => boolean,
  );

  await beforeFirstRealClick(opts, state);
  // From here on the application may be on its way: every failure is "unconfirmed", never "error".
  state.clicked = true;
  try {
    // noWaitAfter: the answer is read by the loop below, not by waiting inside the click.
    await submit.click({ timeout: ACTION_TIMEOUT_MS, noWaitAfter: true });
  } catch (err) {
    // A click that failed before it went out (hidden, covered, detached) sent nothing.
    if (!(await pageMoved(handle, urlsBefore))) {
      state.clicked = false;
      throw err;
    }
  }

  const deadline = Date.now() + (opts.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS);
  let verdict: Pick<FormOutcome, "kind" | "detail"> | null = null;
  while (verdict === null) {
    verdict = await classify(handle, { urlsBefore, successTextBefore, errorsBefore, skipsValidation });
    if (verdict !== null || Date.now() >= deadline) break;
    await page.waitForTimeout(POLL_MS);
  }
  verdict ??= {
    kind: "unconfirmed",
    detail: "The site gave no clear sign that the application went through. Check the screenshot.",
  };

  const afterPath = afterScreenshotPath(opts.screenshotPath);
  try {
    await takeScreenshot(page, afterPath);
    return { ...verdict, screenshotPath: afterPath };
  } catch (err) {
    return {
      ...verdict,
      screenshotPath: opts.screenshotPath,
      detail: `${verdict.detail} (The after-submit screenshot failed: ${describeError(err)})`,
    };
  }
}

/** True when the page or form changed, or cannot be read: then the click may have gone out. */
async function pageMoved(handle: FormHandle, urlsBefore: string): Promise<boolean> {
  try {
    return currentUrls(handle) !== urlsBefore || (await handle.form.count()) === 0;
  } catch {
    return true;
  }
}

/**
 * One look at the page after the click. Order matters: a success address is the strongest sign;
 * visible errors come before success words because "could not be submitted" also contains one.
 */
async function classify(
  handle: FormHandle,
  before: {
    urlsBefore: string;
    successTextBefore: boolean;
    errorsBefore: number;
    skipsValidation: boolean;
  },
): Promise<Pick<FormOutcome, "kind" | "detail"> | null> {
  const signals = await readSignals(handle);
  if (signals === null) return null;

  const urlChanged = currentUrls(handle) !== before.urlsBefore;
  const page = handle.frame.page();
  if (urlChanged && [page.url(), handle.frame.url()].some((u) => SUCCESS_URL.test(safePath(u)))) {
    return { kind: "submitted", detail: `The site moved to ${safePath(page.url())}, which looks like a confirmation.` };
  }

  // The marked form is gone when the site loaded a new page or redrew the form.
  let replaced: boolean;
  try {
    replaced = (await handle.form.count()) === 0;
  } catch {
    return null;
  }

  if (!replaced && !signals.noValidate && !before.skipsValidation && signals.invalid > 0) {
    return {
      kind: "validation_error",
      detail: "The browser refused to send the form: a required field is empty or in the wrong format.",
    };
  }
  if (signals.errors > 0 && (replaced || before.errorsBefore === 0)) {
    const shown = signals.errorText ? ` It said: "${signals.errorText}"` : "";
    return { kind: "validation_error", detail: `The site showed errors after sending.${shown}` };
  }
  // Boilerplate such as "Thank you for your interest" must not count when the form only reloaded:
  // without a new address the confirmation has to be text that was not there before.
  if (SUCCESS_TEXT.test(signals.text) && (urlChanged || !before.successTextBefore)) {
    return { kind: "submitted", detail: "The page now shows a confirmation message." };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Helpers

/** `job-1.png` -> `job-1-after.png`. */
function afterScreenshotPath(screenshotPath: string): string {
  const ext = path.extname(screenshotPath);
  if (ext.toLowerCase() === ".png") return `${screenshotPath.slice(0, -ext.length)}-after.png`;
  return `${screenshotPath}-after.png`;
}

async function takeScreenshot(page: Page, filePath: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await page.screenshot({ path: filePath, fullPage: true });
}

/** Used while reporting another failure: a screenshot problem is added to the note, not thrown. */
async function bestEffortScreenshot(page: Page, filePath: string): Promise<string> {
  try {
    await takeScreenshot(page, filePath);
    return "";
  } catch (err) {
    return ` (The screenshot failed too: ${describeError(err)})`;
  }
}

/** Address without query or fragment, so tokens in links never reach the job page. */
function safePath(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "";
  }
}

function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return truncate(message.split("\n")[0] ?? "", MAX_DETAIL_LENGTH);
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
