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

  describe("practice mode never sends anything", () => {
    const threeFields = () => plan({ full_name: "Jane Doe", email: "jane@example.test", phone: "123" }, []);

    it("does not click an image input named Next, because it would submit the form", async () => {
      const handle = await open("/image-next.html");

      const outcome = await fillAndSubmit(handle, threeFields(), resumeFile(), {
        practiceMode: true,
        screenshotPath: shotPath(),
      });

      expect(outcome.kind).toBe("practiced");
      expect(outcome.detail).toMatch(/next/i);
      expect(server.submissions).toEqual([]);
      expect(page.url()).toBe(server.url("/image-next.html"));
      expect(await page.locator("input[name=full_name]").inputValue()).toBe("Jane Doe");
    });

    it("does not click a role=button Next whose handler posts with fetch", async () => {
      const handle = await open("/role-next.html");

      const outcome = await fillAndSubmit(handle, threeFields(), resumeFile(), {
        practiceMode: true,
        screenshotPath: shotPath(),
      });

      expect(outcome.kind).toBe("practiced");
      expect(server.submissions).toEqual([]);
    });

    it("aborts a fetch POST sent by a type=button Next and still stops with practiced", async () => {
      const handle = await open("/fetch-next.html");

      const outcome = await fillAndSubmit(
        handle,
        plan({ full_name: "Jane Doe", email: "jane@example.test", why: "Reliability matters." }),
        resumeFile(),
        { practiceMode: true, screenshotPath: shotPath() },
      );

      expect(outcome.kind).toBe("practiced");
      expect(outcome.detail).toMatch(/1 request.*blocked/i);
      expect(server.submissions).toEqual([]);
      expect(await page.locator("textarea[name=why]").inputValue()).toBe("Reliability matters.");
    });

    it("aborts the resume upload a page starts as soon as the file is attached", async () => {
      const handle = await open("/eager-upload.html");

      const outcome = await fillAndSubmit(
        handle,
        plan({ full_name: "Jane Doe", email: "jane@example.test" }),
        resumeFile(),
        { practiceMode: true, screenshotPath: shotPath() },
      );

      expect(outcome.kind).toBe("practiced");
      expect(outcome.detail).toMatch(/blocked/i);
      expect(server.submissions).toEqual([]);
      expect(await page.evaluate("document.querySelector('input[type=file]').files.length")).toBe(1);

      // The guard is gone afterwards: a later write from the same page goes through.
      await page.evaluate(() =>
        fetch("/eager-upload.html", { method: "POST", body: new URLSearchParams({ later: "1" }) }),
      );
      expect(server.submissions).toHaveLength(1);
    });
  });

  it("reports unconfirmed, not error, when something fails after the submit click", async () => {
    const handle = await open("/rich-form.html");
    // The page goes away as soon as the application is posted, so reading the answer fails.
    page.on("request", (request) => {
      if (request.method() === "POST") void page.close();
    });

    const outcome = await fillAndSubmit(handle, richPlan(), resumeFile(), {
      practiceMode: false,
      screenshotPath: shotPath(),
      settleTimeoutMs: 1_500,
    });

    expect(outcome.kind).toBe("unconfirmed");
    expect(outcome.detail).toMatch(/may have gone through/i);
  });

  it("says the first page may have been sent when a real-mode Next reloads the page", async () => {
    const handle = await open("/next-reloads.html");

    const outcome = await fillAndSubmit(handle, plan({ full_name: "Jane Doe" }, []), resumeFile(), {
      practiceMode: false,
      screenshotPath: shotPath(),
    });

    // Step one may be on the site now, so this must never look like "nothing was sent".
    expect(outcome.kind).toBe("unconfirmed");
    expect(outcome.detail).toMatch(/may already have been sent/i);
  });

  it("is unconfirmed when a real-mode Next saved step one and the run then breaks", async () => {
    const handle = await open("/next-posts-then-breaks.html");

    const outcome = await fillAndSubmit(handle, plan({ full_name: "Jane Doe", email: "jane@example.test" }, []), resumeFile(), {
      practiceMode: false,
      screenshotPath: shotPath(),
    });

    expect(server.submissions.map((s) => s.path)).toEqual(["/next-posts-then-breaks.html"]);
    expect(outcome.kind).toBe("unconfirmed");
    expect(outcome.detail).toMatch(/Next/);
    expect(outcome.detail).toMatch(/check the site/i);
  });

  it("is unconfirmed when a fill fails on a later step after a real-mode Next", async () => {
    const handle = await open("/fetch-next.html");

    // The resume input sits on step two; its file cannot be read, so the upload throws after Next.
    const missingResume = { path: path.join(workDir, "missing-resume.pdf"), filename: RESUME_NAME };

    const outcome = await fillAndSubmit(handle, plan({ full_name: "Jane Doe", email: "jane@example.test" }), missingResume, {
      practiceMode: false,
      screenshotPath: shotPath(),
    });

    expect(server.submissions.map((s) => s.path)).toEqual(["/fetch-next.html"]);
    expect(outcome.kind).toBe("unconfirmed");
  });

  it("practice mode still just practises a page that breaks after Next (nothing could be sent)", async () => {
    const handle = await open("/next-posts-then-breaks.html");

    const outcome = await fillAndSubmit(handle, plan({ full_name: "Jane Doe", email: "jane@example.test" }, []), resumeFile(), {
      practiceMode: true,
      screenshotPath: shotPath(),
    });

    expect(server.submissions).toEqual([]);
    expect(outcome.kind).toBe("practiced");
  });

  it("practice mode keeps a fill failure after Next an error: the guard blocked every write", async () => {
    const handle = await open("/fetch-next.html");
    const missingResume = { path: path.join(workDir, "missing-resume.pdf"), filename: RESUME_NAME };

    const outcome = await fillAndSubmit(handle, plan({ full_name: "Jane Doe", email: "jane@example.test" }), missingResume, {
      practiceMode: true,
      screenshotPath: shotPath(),
    });

    expect(server.submissions).toEqual([]);
    expect(outcome.kind).toBe("error");
  });

  describe("outcome signals", () => {
    const threeFields = () => plan({ full_name: "Jane Doe", email: "jane@example.test", phone: "123" }, []);

    it("ignores an empty required field in a footer newsletter form", async () => {
      const handle = await open("/newsletter-footer.html");

      const outcome = await fillAndSubmit(handle, threeFields(), resumeFile(), {
        practiceMode: false,
        screenshotPath: shotPath(),
        settleTimeoutMs: 5_000,
      });

      expect(outcome.kind).toBe("submitted");
      expect(server.submissions.map((s) => s.path)).toEqual(["/newsletter-footer.html"]);
    });

    it("does not treat a role=alert success message as an error", async () => {
      const handle = await open("/alert-success.html");

      const outcome = await fillAndSubmit(handle, threeFields(), resumeFile(), {
        practiceMode: false,
        screenshotPath: shotPath(),
        settleTimeoutMs: 5_000,
      });

      expect(outcome.kind).toBe("submitted");
      expect(server.submissions.map((s) => s.path)).toEqual(["/alert-success.html"]);
    });
  });

  describe("submit control fallback", () => {
    const threeFields = () => plan({ full_name: "Jane Doe", email: "jane@example.test", phone: "123" }, []);

    it("skips Apply with LinkedIn and clicks the plain Submit button", async () => {
      const handle = await open("/apply-with-linkedin.html");

      const outcome = await fillAndSubmit(handle, threeFields(), resumeFile(), {
        practiceMode: false,
        screenshotPath: shotPath(),
        settleTimeoutMs: 5_000,
      });

      expect(outcome.kind).toBe("submitted");
      expect(server.submissions.map((s) => s.path)).toEqual(["/apply-with-linkedin.html"]);
    });

    it("clicks nothing when the only candidate is Apply with LinkedIn", async () => {
      const handle = await open("/only-linkedin.html");

      const outcome = await fillAndSubmit(handle, threeFields(), resumeFile(), {
        practiceMode: false,
        screenshotPath: shotPath(),
        settleTimeoutMs: 1_000,
      });

      expect(outcome.kind).toBe("error");
      expect(outcome.detail).toMatch(/no submit control/i);
      expect(server.submissions).toEqual([]);
    });
  });

  describe("read-only fields (M7)", () => {
    it("are skipped: nothing is typed and nothing throws", async () => {
      const handle = await open("/readonly-form.html");
      const outcome = await fillAndSubmit(
        handle,
        plan({ full_name: "Jane Doe", email: "jane@example.test", job_ref: "SOMETHING-ELSE" }),
        resumeFile(),
        { practiceMode: false, screenshotPath: shotPath(), settleTimeoutMs: 5_000 },
      );

      expect(outcome.kind).toBe("submitted");
      expect(server.submissions).toHaveLength(1);
      expect(server.submissions[0]?.fields).toMatchObject({ full_name: "Jane Doe", job_ref: "REF-42" });
    });
  });

  describe("validation errors after a real Next (Q1)", () => {
    it("are unconfirmed, because the first step may already be on the site", async () => {
      const handle = await open("/multi-step-invalid.html");
      const outcome = await fillAndSubmit(handle, plan({ full_name: "Jane Doe", email: "jane@example.test" }, []), resumeFile(), {
        practiceMode: false,
        screenshotPath: shotPath(),
        settleTimeoutMs: 1_000,
      });

      expect(outcome.kind).toBe("unconfirmed");
      expect(outcome.detail).toMatch(/Next had already been clicked/);
      expect(server.submissions).toEqual([]);
    });
  });

  describe("write-ahead hook (beforeRealClick)", () => {
    it("runs once, before the real submit click reaches the site", async () => {
      const handle = await open("/rich-form.html");
      const calls: number[] = [];
      const outcome = await fillAndSubmit(handle, richPlan(), resumeFile(), {
        practiceMode: false,
        screenshotPath: shotPath(),
        beforeRealClick: () => {
          calls.push(server.submissions.length);
        },
      });

      expect(outcome.kind).toBe("submitted");
      expect(calls).toEqual([0]);
      expect(server.submissions).toHaveLength(1);
    });

    it("runs once, before the first real Next click of a multi-step form", async () => {
      const handle = await open("/next-posts-then-breaks.html");
      const calls: number[] = [];
      await fillAndSubmit(handle, plan({ full_name: "Jane Doe", email: "jane@example.test", phone: "123" }, []), resumeFile(), {
        practiceMode: false,
        screenshotPath: shotPath(),
        settleTimeoutMs: 1_000,
        beforeRealClick: () => {
          calls.push(server.submissions.length);
        },
      });

      expect(calls).toEqual([0]);
      expect(server.submissions).toHaveLength(1);
    });

    it("never runs in practice mode", async () => {
      const handle = await open("/multi-step.html");
      let calls = 0;
      const outcome = await fillAndSubmit(handle, plan({ full_name: "Jane Doe", email: "jane@example.test", why: "x" }), resumeFile(), {
        practiceMode: true,
        screenshotPath: shotPath(),
        beforeRealClick: () => {
          calls += 1;
        },
      });

      expect(outcome.kind).toBe("practiced");
      expect(calls).toBe(0);
      expect(server.submissions).toEqual([]);
    });

    it("clicks nothing when the hook fails", async () => {
      const handle = await open("/rich-form.html");
      const outcome = await fillAndSubmit(handle, richPlan(), resumeFile(), {
        practiceMode: false,
        screenshotPath: shotPath(),
        beforeRealClick: () => {
          throw new Error("disk full");
        },
      });

      expect(outcome.kind).toBe("error");
      expect(server.submissions).toEqual([]);
    });
  });
});
