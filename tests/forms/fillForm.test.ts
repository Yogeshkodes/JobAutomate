import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Page } from "playwright";
import { launchTestBrowser } from "../../src/browser/browser.js";
import { findApplicationForm, isBlocker } from "../../src/forms/discover.js";
import { fillAndSubmit } from "../../src/forms/fillForm.js";
import type { FieldPlan } from "../../src/forms/mapFields.js";
import type { FormHandle } from "../../src/forms/types.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

const RESUME_NAME = "Jane-Doe-Resume.pdf";

function plan(fills: Record<string, string>, resumeFieldIds: string[] = ["resume"]): FieldPlan {
  return {
    fills: Object.entries(fills).map(([id, value]) => ({ id, value })),
    resumeFieldIds,
    question: null,
    unsupported: [],
  };
}

describe("fillAndSubmit", () => {
  let server: Awaited<ReturnType<typeof startFixtureServer>>;
  let browser: Awaited<ReturnType<typeof launchTestBrowser>>;
  let page: Page;
  let workDir: string;
  let resumePath: string;

  beforeAll(async () => {
    server = await startFixtureServer();
    browser = await launchTestBrowser();
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-fill-"));
    resumePath = path.join(workDir, "stored-resume-3f9a.pdf");
    fs.writeFileSync(resumePath, "%PDF-1.4 test resume");
  });

  afterAll(async () => {
    await browser.close();
    await server.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    server.submissions.length = 0;
    page = await browser.context.newPage();
  });

  afterEach(async () => {
    await page.close();
  });

  async function open(sitePath: string): Promise<FormHandle> {
    const result = await findApplicationForm(page, server.url(sitePath));
    if (isBlocker(result)) throw new Error(`expected a form, got ${result.kind}`);
    return result;
  }

  let shotCounter = 0;
  function shotPath(): string {
    // A folder that does not exist yet: fillAndSubmit must create it.
    shotCounter += 1;
    return path.join(workDir, `shots-${shotCounter}`, "job-1.png");
  }

  const resumeFile = () => ({ path: resumePath, filename: RESUME_NAME });

  const richPlan = () =>
    plan({
      full_name: "Jane Doe",
      email: "jane@example.test",
      phone: "+49 170 0000000",
      years: "7",
      start_date: "2026-02-01",
      why: "I like platform work.",
      work_mode: "Hybrid",
      auth: "No",
      agree: "true",
    });

  it("practice mode fills the form, saves a screenshot and never posts", async () => {
    const handle = await open("/rich-form.html");
    const screenshotPath = shotPath();

    const outcome = await fillAndSubmit(handle, richPlan(), resumeFile(), {
      practiceMode: true,
      screenshotPath,
    });

    expect(outcome.kind).toBe("practiced");
    expect(outcome.screenshotPath).toBe(screenshotPath);
    expect(fs.statSync(screenshotPath).size).toBeGreaterThan(0);
    expect(fs.existsSync(screenshotPath.replace(/\.png$/, "-after.png"))).toBe(false);
    expect(server.submissions).toEqual([]);
    expect(page.url()).toBe(server.url("/rich-form.html"));

    // The form really was filled.
    expect(await page.locator("input[name=full_name]").inputValue()).toBe("Jane Doe");
    expect(await page.locator("select[name=work_mode]").inputValue()).toBe("hybrid");
    expect(await page.locator("input#auth-no").isChecked()).toBe(true);
    expect(await page.locator("input[name=agree]").isChecked()).toBe(true);
  });

  it("real mode posts the planned fields and the resume under its filename", async () => {
    const handle = await open("/rich-form.html");
    const screenshotPath = shotPath();

    const outcome = await fillAndSubmit(handle, richPlan(), resumeFile(), {
      practiceMode: false,
      screenshotPath,
    });

    expect(outcome.kind).toBe("submitted");
    expect(outcome.screenshotPath).toBe(screenshotPath.replace(/\.png$/, "-after.png"));
    expect(fs.statSync(screenshotPath).size).toBeGreaterThan(0);
    expect(fs.statSync(outcome.screenshotPath).size).toBeGreaterThan(0);

    expect(server.submissions).toHaveLength(1);
    const posted = server.submissions[0];
    expect(posted?.path).toBe("/rich-form.html");
    expect(posted?.fields).toMatchObject({
      full_name: "Jane Doe",
      email: "jane@example.test",
      phone: "+49 170 0000000",
      years: "7",
      start_date: "2026-02-01",
      why: "I like platform work.",
      work_mode: "hybrid",
      auth: "no",
      agree: "yes",
    });
    expect(posted?.files).toEqual([RESUME_NAME]);
  });

  it("returns validation_error when the site answers with the form and an error", async () => {
    const handle = await open("/validation-error.html");

    const outcome = await fillAndSubmit(
      handle,
      plan({ full_name: "Jane Doe", email: "jane@example.test" }),
      resumeFile(),
      { practiceMode: false, screenshotPath: shotPath(), settleTimeoutMs: 5_000 },
    );

    expect(outcome.kind).toBe("validation_error");
    expect(outcome.detail).toMatch(/email address is not accepted/i);
    expect(server.submissions).toHaveLength(1);
  });

  it("returns validation_error when the browser blocks the submit (required field empty)", async () => {
    const handle = await open("/rich-form.html");

    // full_name, email, years, why, auth, agree and resume are required; only one is filled.
    const outcome = await fillAndSubmit(handle, plan({ phone: "123" }, []), resumeFile(), {
      practiceMode: false,
      screenshotPath: shotPath(),
      settleTimeoutMs: 5_000,
    });

    expect(outcome.kind).toBe("validation_error");
    expect(server.submissions).toEqual([]);
  });

  it("returns unconfirmed when the answer page gives no clear signal", async () => {
    const handle = await open("/no-confirmation.html");

    const outcome = await fillAndSubmit(
      handle,
      plan({ full_name: "Jane Doe", email: "jane@example.test" }, []),
      resumeFile(),
      { practiceMode: false, screenshotPath: shotPath(), settleTimeoutMs: 1_200 },
    );

    expect(outcome.kind).toBe("unconfirmed");
    expect(server.submissions).toHaveLength(1);
    expect(fs.existsSync(outcome.screenshotPath)).toBe(true);
  });

  it("walks a multi-step form through Next and submits on the last step", async () => {
    const handle = await open("/multi-step.html");

    const outcome = await fillAndSubmit(
      handle,
      plan({ full_name: "Jane Doe", email: "jane@example.test", why: "Reliability matters." }),
      resumeFile(),
      { practiceMode: false, screenshotPath: shotPath() },
    );

    expect(outcome.kind).toBe("submitted");
    expect(server.submissions).toHaveLength(1);
    expect(server.submissions[0]?.fields).toMatchObject({
      full_name: "Jane Doe",
      email: "jane@example.test",
      why: "Reliability matters.",
    });
    expect(server.submissions[0]?.files).toEqual([RESUME_NAME]);
  });

  it("practice mode on a multi-step form fills the later step and still never posts", async () => {
    const handle = await open("/multi-step.html");

    const outcome = await fillAndSubmit(
      handle,
      plan({ full_name: "Jane Doe", email: "jane@example.test", why: "Reliability matters." }),
      resumeFile(),
      { practiceMode: true, screenshotPath: shotPath() },
    );

    expect(outcome.kind).toBe("practiced");
    expect(server.submissions).toEqual([]);
    expect(await page.locator("textarea[name=why]").inputValue()).toBe("Reliability matters.");
  });

  it("does nothing but take a screenshot while the plan still has a question", async () => {
    const handle = await open("/rich-form.html");
    const screenshotPath = shotPath();

    const outcome = await fillAndSubmit(
      handle,
      { ...richPlan(), question: "Do you agree to: the privacy policy?" },
      resumeFile(),
      { practiceMode: false, screenshotPath },
    );

    expect(outcome.kind).toBe("error");
    expect(server.submissions).toEqual([]);
    expect(await page.locator("input[name=full_name]").inputValue()).toBe("");
    expect(fs.existsSync(screenshotPath)).toBe(true);
  });

  it("reports an error and posts nothing when a planned option does not exist", async () => {
    const handle = await open("/rich-form.html");

    const outcome = await fillAndSubmit(
      handle,
      plan({ full_name: "Jane Doe", work_mode: "Underwater" }),
      resumeFile(),
      { practiceMode: false, screenshotPath: shotPath() },
    );

    expect(outcome.kind).toBe("error");
    expect(outcome.detail).toMatch(/work mode/i);
    expect(server.submissions).toEqual([]);
  });
});
