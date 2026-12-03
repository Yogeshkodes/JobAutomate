import fs from "node:fs/promises";
import path from "node:path";
import type { Frame, Locator, Page } from "playwright";
import { extractFields, fieldSelector, type FieldDescriptor } from "./fields.js";
import type { FieldPlan } from "./mapFields.js";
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
const SAFE_FORM_ID = /^[A-Za-z][\w-]*$/;

export type FillOptions = {
  /** When true the form is filled and photographed but never submitted. */
  practiceMode: boolean;
  /** Where the full-page screenshot goes; the after-submit one gets "-after" before ".png". */
  screenshotPath: string;
  /** How long to wait for the site's answer after the click. Default 15 s (D4). */
  settleTimeoutMs?: number;
};

type Scope = Locator | Frame;

/**
 * Fills a form from a plan and, outside practice mode, submits it and works out what happened.
 *
 * This is the only place in the tool that clicks a submit control. The practice-mode return sits
 * before the only call that looks for one, so a practice run cannot reach it.
 *
 * Never throws for page problems: they come back as an `error` outcome.
 */
export async function fillAndSubmit(
  handle: FormHandle,
  plan: FieldPlan,
  resumeFile: { path: string; filename: string },
  opts: FillOptions,
): Promise<FormOutcome> {
  const page = handle.frame.page();
  try {
    if (plan.question !== null) {
      await takeScreenshot(page, opts.screenshotPath);
      return {
        kind: "error",
        screenshotPath: opts.screenshotPath,
        detail: "The answers are not complete yet (a question is still open), so nothing was filled.",
      };
    }

    const stopNote = await fillAllSteps(handle, plan, resumeFile, opts.practiceMode);
    await takeScreenshot(page, opts.screenshotPath);

    if (opts.practiceMode) {
      return {
        kind: "practiced",
        screenshotPath: opts.screenshotPath,
        detail: `Practice mode: the form was filled and not submitted.${stopNote ? ` ${stopNote}` : ""}`,
      };
    }
    return await submitAndClassify(handle, opts);
  } catch (err) {
    const shotNote = await bestEffortScreenshot(page, opts.screenshotPath);
    return {
      kind: "error",
      screenshotPath: opts.screenshotPath,
      detail: `The form could not be filled in or sent: ${describeError(err)}${shotNote}`,
    };
  }
}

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
  practiceMode: boolean,
): Promise<string | null> {
  const done = new Set<string>();

  for (let step = 1; step <= MAX_STEPS; step++) {
    for (let pass = 0; pass < MAX_FILL_PASSES; pass++) {
      const filled = await fillVisibleFields(handle, plan, resumeFile, done);
      // A fill can reveal more fields (a "yes" that opens a follow-up), so read again until quiet.
      if (filled === 0) break;
    }
    if (step === MAX_STEPS) break;

    const next = await findNextButton(handle);
    if (!next) return null;
    if (practiceMode && (await wouldSubmitForm(next))) {
      return "It stopped at a Next button that submits the page, so later steps were not filled.";
    }
    await next.click({ timeout: ACTION_TIMEOUT_MS });
    await handle.frame.waitForTimeout(NEXT_SETTLE_MS);
    if ((await handle.form.count()) === 0) {
      throw new Error("The page reloaded after Next, which this tool cannot follow yet.");
    }
  }
  return null;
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

async function findNextButton(handle: FormHandle): Promise<Locator | null> {
  return firstUsable(handle.form.getByRole("button", { name: NEXT_BUTTON }));
}

/** True for a button that would send the page's form to the server when clicked. */
async function wouldSubmitForm(button: Locator): Promise<boolean> {
  return button.evaluate(
    new Function("el", 'return el.type === "submit" && el.form !== null;') as (el: unknown) => boolean,
  );
}

/** The first visible, enabled match, or null. */
async function firstUsable(candidates: Locator): Promise<Locator | null> {
  for (const candidate of await candidates.all()) {
    if ((await candidate.isVisible()) && (await candidate.isEnabled())) return candidate;
  }
  return null;
}

/**
 * Submit control of the form: a submit button or input inside it, a button elsewhere that names
 * the form with `form="<id>"`, or a button whose text says submit/apply/send application.
 */
async function findSubmitControl(handle: FormHandle): Promise<Locator | null> {
  const formId = await handle.form.getAttribute("id", { timeout: ACTION_TIMEOUT_MS });
  const scopes: { scope: Scope; selectors: string[] }[] = [
    { scope: handle.form, selectors: ["button[type=submit]", "input[type=submit]"] },
  ];
  if (formId && SAFE_FORM_ID.test(formId)) {
    scopes.push({
      scope: handle.frame,
      selectors: [`button[form="${formId}"]`, `input[type=submit][form="${formId}"]`],
    });
  }

  for (const { scope, selectors } of scopes) {
    for (const selector of selectors) {
      const found = await firstSubmitLike(scope.locator(selector));
      if (found) return found;
    }
  }
  return firstSubmitLike(handle.form.getByRole("button", { name: SUBMIT_BUTTON }));
}

/** First usable control whose own label is not "Next"/"Continue". */
async function firstSubmitLike(candidates: Locator): Promise<Locator | null> {
  for (const candidate of await candidates.all()) {
    if (!(await candidate.isVisible()) || !(await candidate.isEnabled())) continue;
    const label = await candidate.evaluate(
      new Function("el", 'return el.value || el.textContent || "";') as (el: unknown) => string,
    );
    if (!NEXT_BUTTON.test(label)) return candidate;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Submitting

type PageSignals = {
  text: string;
  /** Visible error messages and aria-invalid controls. */
  errors: number;
  errorText: string;
  /** Visible controls the browser itself rejects (required but empty, wrong format). */
  invalid: number;
  noValidate: boolean;
};

const SIGNALS_SCRIPT = `() => {
  const visible = (el) => (typeof el.checkVisibility === "function" ? el.checkVisibility({ visibilityProperty: true }) : true);
  const messages = Array.from(document.querySelectorAll('[role="alert"], .error, .errors, .field-error, .validation-error, .invalid-feedback, [class*="error" i]'))
    .filter((el) => visible(el) && (el.textContent || "").trim() !== "");
  const flagged = Array.from(document.querySelectorAll('[aria-invalid="true"]')).filter(visible);
  const invalid = Array.from(document.querySelectorAll("input:invalid, select:invalid, textarea:invalid"))
    .filter((el) => visible(el) && !el.disabled && el.type !== "hidden");
  return {
    text: document.body ? document.body.innerText.slice(0, 20000) : "",
    errors: messages.length + flagged.length,
    errorText: messages[0] ? messages[0].textContent.replace(/\\s+/g, " ").trim().slice(0, 200) : "",
    invalid: invalid.length,
    noValidate: Array.from(document.forms).some((f) => f.noValidate),
  };
}`;

/** Reads the page the browser shows now; null while it is mid-navigation. */
async function readSignals(handle: FormHandle): Promise<PageSignals | null> {
  const run = new Function(`return (${SIGNALS_SCRIPT})();`) as () => PageSignals;
  const frames = [handle.frame, handle.frame.page().mainFrame()];
  const merged: PageSignals = { text: "", errors: 0, errorText: "", invalid: 0, noValidate: false };
  let read = false;
  for (const frame of new Set(frames)) {
    try {
      const signals = await frame.evaluate(run);
      read = true;
      merged.text += `\n${signals.text}`;
      merged.errors += signals.errors;
      merged.errorText ||= signals.errorText;
      merged.invalid += signals.invalid;
      merged.noValidate ||= signals.noValidate;
    } catch {
      // The frame is navigating or gone; the next poll reads the new page.
    }
  }
  return read ? merged : null;
}

function currentUrls(handle: FormHandle): string {
  return `${handle.frame.url()}|${handle.frame.page().url()}`;
}

async function submitAndClassify(handle: FormHandle, opts: FillOptions): Promise<FormOutcome> {
  const page = handle.frame.page();
  const submit = await findSubmitControl(handle);
  if (!submit) {
    return {
      kind: "error",
      screenshotPath: opts.screenshotPath,
      detail: "No submit button was found on the form, so nothing was sent.",
    };
  }

  const urlsBefore = currentUrls(handle);
  const before = await readSignals(handle);
  const successTextBefore = before !== null && SUCCESS_TEXT.test(before.text);
  const errorsBefore = before?.errors ?? 0;

  await submit.click({ timeout: ACTION_TIMEOUT_MS });

  const deadline = Date.now() + (opts.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS);
  let verdict: Pick<FormOutcome, "kind" | "detail"> | null = null;
  while (verdict === null) {
    verdict = await classify(handle, { urlsBefore, successTextBefore, errorsBefore });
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

/**
 * One look at the page after the click. Order matters: a success address is the strongest sign;
 * visible errors come before success words because "could not be submitted" also contains one.
 */
async function classify(
  handle: FormHandle,
  before: { urlsBefore: string; successTextBefore: boolean; errorsBefore: number },
): Promise<Pick<FormOutcome, "kind" | "detail"> | null> {
  const signals = await readSignals(handle);
  if (signals === null) return null;

  let urlChanged = currentUrls(handle) !== before.urlsBefore;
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
  urlChanged ||= replaced;

  if (!replaced && !signals.noValidate && signals.invalid > 0) {
    return {
      kind: "validation_error",
      detail: "The browser refused to send the form: a required field is empty or in the wrong format.",
    };
  }
  if (signals.errors > 0 && (replaced || before.errorsBefore === 0)) {
    const shown = signals.errorText ? ` It said: "${signals.errorText}"` : "";
    return { kind: "validation_error", detail: `The site showed errors after sending.${shown}` };
  }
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
