import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Page } from "playwright";
import { launchTestBrowser } from "../../src/browser/browser.js";
import { findApplicationForm, isBlocker } from "../../src/forms/discover.js";
import { extractFields, fieldSelector, type FieldDescriptor } from "../../src/forms/fields.js";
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
  return { id, label, kind, required: false, options: [], optionTokens: [], name: id, ...rest };
}

/** A handle for markup set directly on the page, bypassing form discovery. */
async function handleFor(page: Page, body: string): Promise<FormHandle> {
  await page.setContent(`<!doctype html><title>Apply</title><form id="app">${body}</form>`);
  return { frame: page.mainFrame(), form: page.locator("form#app"), url: page.url() };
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
      field("auth", "Work authorisation", "radio", {
        required: true,
        options: ["Yes", "No"],
        optionTokens: ["yes", "no"],
      }),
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
      expect(await handle.form.locator(fieldSelector(f.id)).count(), f.id).toBe(expected);
    }
    // The id is on the control the filler needs, not on a wrapper.
    expect(await handle.form.locator(fieldSelector("email")).getAttribute("type")).toBe("email");
    const radios = handle.form.locator(fieldSelector("auth"));
    expect(await radios.evaluateAll((els) => els.map((e) => e.getAttribute("data-ja-option")))).toEqual([
      "yes",
      "no",
    ]);
    // Option text maps to a token, and the token finds exactly that radio.
    const auth = fields.find((f) => f.id === "auth");
    const noToken = auth?.optionTokens[auth.options.indexOf("No")] ?? "";
    const no = handle.form.locator(fieldSelector("auth", noToken));
    expect(await no.count()).toBe(1);
    expect(await no.getAttribute("value")).toBe("no");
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
    expect(await handle.form.locator(fieldSelector("city")).count()).toBe(0);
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

  describe("safe ids and selectors", () => {
    const TOKEN = /^[a-z0-9_-]+$/;

    it("never puts page text into a selector: hostile names and options resolve only to their own control", async () => {
      const hostileName = 'x"], input[type=password], [data-ja-id="x';
      const handle = await handleFor(
        page,
        `
        <label>Hostile text <input type="text" name="${hostileName.replace(/"/g, "&quot;")}"></label>
        <input type="text" name="secret_decoy" aria-label="Decoy">
        <input type="password" name="pw" style="display: none">
        <fieldset>
          <legend>Pick one</legend>
          <label><input type="radio" name="a\\b&quot;c]" value="1"> I identify as &quot;other&quot;</label>
          <label><input type="radio" name="a\\b&quot;c]" value="2"> Back\\slash ]</label>
          <label><input type="radio" name="a\\b&quot;c]" value="3"> x&quot;], input[type=password], [data-ja-option=&quot;x</label>
        </fieldset>`,
      );
      const fields = await extractFields(handle);
      expect(fields.map((f) => f.name)).toEqual([hostileName, "secret_decoy", 'a\\b"c]']);

      const hostile = fields[0]!;
      expect(hostile.id).toBe("x-input-type-password-data-ja-id-x");
      expect(await handle.form.locator(fieldSelector(hostile.id)).getAttribute("name")).toBe(hostileName);

      for (const f of fields) {
        expect(f.id, f.id).toMatch(TOKEN);
        for (const token of f.optionTokens) expect(token).toMatch(TOKEN);
        expect(f.optionTokens).toHaveLength(f.options.length);
        expect(new Set(f.optionTokens).size).toBe(f.optionTokens.length);
        const expected = f.kind === "radio" ? f.options.length : 1;
        expect(await handle.form.locator(fieldSelector(f.id)).count(), f.id).toBe(expected);
      }

      const group = fields[2]!;
      expect(group.options).toEqual([
        'I identify as "other"',
        "Back\\slash ]",
        'x"], input[type=password], [data-ja-option="x',
      ]);
      expect(group.optionTokens).toEqual([
        "i-identify-as-other",
        "back-slash",
        "x-input-type-password-data-ja-option-x",
      ]);
      for (const [index, token] of group.optionTokens.entries()) {
        const radio = handle.form.locator(fieldSelector(group.id, token));
        expect(await radio.count(), token).toBe(1);
        expect(await radio.getAttribute("value")).toBe(String(index + 1));
      }

      // Nothing marked the password field.
      expect(await page.locator("input[type=password][data-ja-id], input[type=password][data-ja-option]").count()).toBe(0);
    });

    it("builds ids from name, id or label: lowercase, safe characters, at most 60, unique, never empty", async () => {
      const handle = await handleFor(
        page,
        `
        <input type="text" name="First Name!">
        <input type="text" name="${"A".repeat(100)}">
        <input type="text" name="***">
        <input type="text" name="!!!">
        <input type="text" id="Card-Number.1">
        <label>Where do you live? <input type="text"></label>`,
      );
      const ids = (await extractFields(handle)).map((f) => f.id);
      expect(ids).toEqual(["first-name", "a".repeat(60), "field", "field-2", "card-number-1", "where-do-you-live"]);
    });

    it("fieldSelector only accepts safe tokens", () => {
      expect(fieldSelector("full_name")).toBe('[data-ja-id="full_name"]');
      expect(fieldSelector("auth", "yes-2")).toBe('[data-ja-id="auth"][data-ja-option="yes-2"]');
      for (const bad of ['x"]', "a b", "Upper", "", "a\\b", "a]b"]) {
        expect(() => fieldSelector(bad), bad).toThrow();
        expect(() => fieldSelector("ok", bad), bad).toThrow();
      }
    });
  });

  describe("required markers", () => {
    it("reads * and (required) from every label source, strips them, and sets required", async () => {
      const handle = await openForm(page, server.url("/markers-form.html"));
      expect(await extractFields(handle)).toEqual([
        field("phone", "Phone number", "tel", { required: true }), // aria-label
        field("fullname", "Full name", "text", { required: true }), // aria-labelledby
        field("nickname", "Nickname", "text"), // aria-labelledby, no marker
        field("city", "Current city", "text", { required: true }), // placeholder
        field("email", "Email address", "email", { required: true }), // wrapping label
        field("notice", "Notice period", "text", { required: true }), // label[for] with colon
        field("relocate", "Relocation", "radio", {
          required: true,
          options: ["Yes", "No"],
          optionTokens: ["yes", "no"],
        }), // radiogroup aria-label
      ]);
    });

    it("reads a marker from an aria-labelledby group label and a fieldset legend", async () => {
      const handle = await handleFor(
        page,
        `
        <span id="g">Shift preference *</span>
        <div role="radiogroup" aria-labelledby="g">
          <label><input type="radio" name="shift" value="d"> Day</label>
          <label><input type="radio" name="shift" value="n"> Night</label>
        </div>
        <fieldset><legend>Visa (required)</legend>
          <label><input type="radio" name="visa" value="y"> Yes</label>
          <label><input type="radio" name="visa" value="n"> No</label>
        </fieldset>`,
      );
      const fields = await extractFields(handle);
      expect(fields.map((f) => [f.label, f.required])).toEqual([
        ["Shift preference", true],
        ["Visa", true],
      ]);
    });
  });

  describe("file inputs", () => {
    it("lists a hidden file input behind a visible upload button, and skips ones nothing visible points at", async () => {
      const handle = await openForm(page, server.url("/upload-form.html"));
      const fields = await extractFields(handle);
      // resume: label[for]; portfolio: wrapping label; transcript: button with aria-controls.
      // orphan: nothing visible points at it. step 2 and the visibility:hidden section are not shown.
      expect(fields.map((f) => [f.id, f.kind, f.label, f.required])).toEqual([
        ["full_name", "text", "Full name", false],
        ["resume", "file", "Upload resume", true],
        ["portfolio", "file", "Upload portfolio", false],
        ["transcript", "file", "transcript", false],
      ]);
    });

    it("leaves out a resume input in a later step until that step is shown", async () => {
      const handle = await openForm(page, server.url("/upload-form.html"));
      const before = (await extractFields(handle)).map((f) => f.name);
      expect(before).not.toContain("final_cv");
      expect(before).not.toContain("late_note");
      expect(await handle.form.locator('[data-ja-id="final_cv"]').count()).toBe(0);

      await handle.frame.evaluate(`document.getElementById("step-2").style.display = "block"`);
      const after = await extractFields(handle);
      expect(after.map((f) => f.name)).toEqual(["full_name", "resume", "portfolio", "transcript", "final_cv"]);
      expect(after.find((f) => f.name === "final_cv")).toMatchObject({ kind: "file", required: true });
      expect(await handle.form.locator(fieldSelector("final_cv")).count()).toBe(1);
    });

    it("skips a file input when its container or its trigger is hidden", async () => {
      const handle = await handleFor(
        page,
        `
        <div style="display: none">
          <label for="a">Upload A</label><input id="a" name="a" type="file" hidden>
        </div>
        <div style="visibility: hidden">
          <label for="b">Upload B</label><input id="b" name="b" type="file" hidden>
        </div>
        <label for="c" style="display: none">Upload C</label><input id="c" name="c" type="file" hidden>
        <input name="d" type="file" aria-label="Plain upload">`,
      );
      expect((await extractFields(handle)).map((f) => f.name)).toEqual(["d"]);
    });
  });
});
