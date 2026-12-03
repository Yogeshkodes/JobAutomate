import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Page } from "playwright";
import { launchTestBrowser } from "../../src/browser/browser.js";
import { findApplicationForm, isBlocker } from "../../src/forms/discover.js";
import { extractFields, type FieldDescriptor } from "../../src/forms/fields.js";
import type { FormHandle } from "../../src/forms/types.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

const MOCK_ORIGIN = "https://careers.example.test";

async function openForm(page: Page, url: string): Promise<FormHandle> {
  const result = await findApplicationForm(page, url);
  if (isBlocker(result)) throw new Error(`expected a form, got ${result.kind}: ${result.detail}`);
  return result;
}

function field(
  id: string,
  label: string,
  kind: FieldDescriptor["kind"],
  rest: Partial<FieldDescriptor> = {},
): FieldDescriptor {
  return { id, label, kind, required: false, options: [], name: id, ...rest };
}

describe("extractFields", () => {
  let server: Awaited<ReturnType<typeof startFixtureServer>>;
  let browser: Awaited<ReturnType<typeof launchTestBrowser>>;
  let page: Page;

  beforeAll(async () => {
    server = await startFixtureServer();
    browser = await launchTestBrowser();
  });

  afterAll(async () => {
    await browser.close();
    await server.close();
  });

  beforeEach(async () => {
    page = await browser.context.newPage();
  });

  afterEach(async () => {
    await page.close();
  });

  it("returns the exact descriptors for the rich fixture form, in page order", async () => {
    const handle = await openForm(page, server.url("/rich-form.html"));
    const fields = await extractFields(handle);

    expect(fields).toEqual([
      field("full_name", "Full name", "text", { required: true }),
      field("email", "Email address", "email", { required: true }),
      field("phone", "Phone number", "tel"),
      field("linkedin", "LinkedIn profile", "url"),
      field("city", "Current city", "text"),
      field("nickname", "nickname", "text"),
      field("years", "Years of experience", "number", { required: true }),
      field("start_date", "Earliest start date", "date"),
      field("why", "Why do you want to join?", "textarea", { required: true }),
      field("work_mode", "Work mode", "select", { options: ["Remote", "Hybrid", "On site"] }),
      field("auth", "Work authorisation", "radio", { required: true, options: ["Yes", "No"] }),
      field("agree", "I agree to the privacy policy", "checkbox", { required: true }),
      field("resume", "Resume/CV", "file", { required: true }),
      field("cover_letter", "Cover letter", "file"),
    ]);
  });

  it("leaves out hidden, disabled and invisible controls", async () => {
    const handle = await openForm(page, server.url("/rich-form.html"));
    const names = (await extractFields(handle)).map((f) => f.name);
    for (const skipped of ["source", "internal_ref", "css_hidden", "invisible"]) {
      expect(names).not.toContain(skipped);
    }
  });

  it("gives ids that find the control again on the page", async () => {
    const handle = await openForm(page, server.url("/rich-form.html"));
    const fields = await extractFields(handle);
    for (const f of fields) {
      const expected = f.kind === "radio" ? f.options.length : 1;
      expect(await handle.form.locator(`[data-ja-id="${f.id}"]`).count(), f.id).toBe(expected);
    }
    // The id is on the control the filler needs, not on a wrapper.
    expect(await handle.form.locator('input[data-ja-id="email"]').getAttribute("type")).toBe("email");
    const radios = handle.form.locator('[data-ja-id="auth"]');
    expect(await radios.evaluateAll((els) => els.map((e) => e.getAttribute("data-ja-option")))).toEqual([
      "Yes",
      "No",
    ]);
  });

  it("gives the same ids when the form is read again, even after the marks are lost", async () => {
    const handle = await openForm(page, server.url("/rich-form.html"));
    const first = await extractFields(handle);
    expect(await extractFields(handle)).toEqual(first);

    // A multi-step form may redraw its controls; the ids must come back the same.
    await handle.frame.evaluate(
      `document.querySelectorAll("[data-ja-id]").forEach((el) => el.removeAttribute("data-ja-id"))`,
    );
    expect(await extractFields(handle)).toEqual(first);
  });

  it("does not leave marks from a field that is no longer shown", async () => {
    const handle = await openForm(page, server.url("/rich-form.html"));
    await extractFields(handle);
    await handle.frame.evaluate(`document.querySelector('[name="city"]').style.display = "none"`);
    const after = await extractFields(handle);
    expect(after.map((f) => f.id)).not.toContain("city");
    expect(await handle.form.locator('[data-ja-id="city"]').count()).toBe(0);
  });

  it("reads a form that lives in an iframe", async () => {
    const handle = await openForm(page, server.url("/iframe-embed.html"));
    expect(handle.frame).not.toBe(page.mainFrame());
    const fields = await extractFields(handle);
    expect(fields.map((f) => [f.id, f.label, f.kind, f.required])).toEqual([
      ["name", "Full name", "text", true],
      ["email", "Email", "email", true],
      ["phone", "Phone", "tel", false],
      ["resume", "Resume", "file", false],
    ]);
  });

  it("keeps ids unique when two controls share a name", async () => {
    await page.route(`${MOCK_ORIGIN}/**`, (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html",
        body: `<title>Apply</title><form>
          <label>Reference one <input type="text" name="ref"></label>
          <label>Reference two <input type="text" name="ref"></label>
          <input type="text" name="other">
        </form>`,
      }),
    );
    const handle = await openForm(page, `${MOCK_ORIGIN}/apply`);
    const fields = await extractFields(handle);
    expect(fields.map((f) => [f.id, f.label])).toEqual([
      ["ref", "Reference one"],
      ["ref-2", "Reference two"],
      ["other", "other"],
    ]);
  });
});
