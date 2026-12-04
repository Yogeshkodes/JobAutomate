/// <reference lib="dom" />
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchTestBrowser } from "../../src/browser/browser.js";
import { extractFields, type FieldDescriptor } from "../../src/forms/fields.js";
import {
  DEFAULT_ALLOWLIST,
  PortalOriginError,
  isAllowedOrigin,
} from "../../extension/portals/origins.js";
import {
  SELECTORS,
  fieldId,
  optionTokens,
  parseLabel,
  pickDelayMs,
  toToken,
} from "../../extension/portals/naukri.js";
import { adapterFor, portalFor } from "../../extension/portals/index.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

const portalsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "extension", "portals");
const fixtureHtml = (name: string) =>
  fs.readFileSync(path.resolve(portalsDir, "..", "..", "tests", "fixtures", "sites", name), "utf8");

type Observation = {
  portal: string;
  url: string;
  page: string;
  applyButton: string;
  companySiteUrl: string | null;
  questions: FieldDescriptor[];
  confirmed: boolean;
};
type ActResult = { ok: boolean; performed: string; reason?: string; filled?: number };

// What the page script sees: the adapter module, loaded once per page.
declare global {
  interface Window {
    __portal: {
      observe(document: Document, options?: object): Observation;
      act(document: Document, action: unknown, options?: object): Promise<ActResult>;
    };
    __clicks: string[];
  }
}

let server: FixtureServer;
let context: BrowserContext;
let closeBrowser: () => Promise<void>;
let origin = "";

beforeAll(async () => {
  server = await startFixtureServer();
  origin = new URL(server.url("/")).origin;
  const launched = await launchTestBrowser();
  context = launched.context;
  closeBrowser = launched.close;
  // Serve the extension's portal files to the test pages, as a content script would carry them.
  await context.route(
    (url) => url.pathname.startsWith("/__ext/"),
    async (route) => {
      const file = path.resolve(portalsDir, new URL(route.request().url()).pathname.replace("/__ext/portals/", ""));
      if (!file.startsWith(portalsDir + path.sep) || !fs.existsSync(file)) return route.fulfill({ status: 404 });
      return route.fulfill({
        status: 200,
        contentType: "text/javascript",
        // The https://www.naukri.com test page loads these files across origins.
        headers: { "access-control-allow-origin": "*" },
        body: fs.readFileSync(file),
      });
    },
  );
}, 60_000);

afterAll(async () => {
  await closeBrowser();
  await server.close();
});

/** Opens a fixture, loads the adapter into it and records every click the page receives. */
async function open(fixture: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(server.url(`/${fixture}`));
  await loadAdapter(page);
  return page;
}

/** Loads a module from the extension folder into the page as window[name] (a string, because Vite rewrites import() in functions). */
async function loadModule(page: Page, file: string, name: string, base = origin): Promise<void> {
  await page.evaluate(
    `import(${JSON.stringify(`${base}/__ext/portals/${file}`)}).then((m) => { window[${JSON.stringify(name)}] = m; })`,
  );
}

async function loadAdapter(page: Page): Promise<void> {
  await loadModule(page, "naukri.js", "__portal");
  await page.evaluate(() => {
    window.__clicks = [];
    document.addEventListener(
      "click",
      (event) => {
        const target = event.target as HTMLElement;
        window.__clicks.push(target.id || target.className || target.tagName);
      },
      true,
    );
  });
}

const options = () => ({ allowlist: [origin] });

function observeIn(page: Page, extra: object = {}): Promise<Observation> {
  return page.evaluate(
    ([opts]) => window.__portal.observe(document, opts as object),
    [{ ...options(), ...extra }],
  );
}

/** Runs one action with a recording delay (so tests never wait 2-8 s). */
async function actIn(
  page: Page,
  action: unknown,
): Promise<{ result: ActResult; delays: [number, number][] }> {
  return page.evaluate(
    async ([act, opts]) => {
      const delays: [number, number][] = [];
      const delay = async (min: number, max: number) => {
        delays.push([min, max]);
      };
      const result = await window.__portal.act(document, act, { ...(opts as object), delay });
      return { result, delays };
    },
    [action, options()] as const,
  );
}

const clicks = (page: Page) => page.evaluate(() => window.__clicks);

describe("naukri adapter: observe", () => {
  it("sees the Naukri apply button on a job page and clicks nothing", async () => {
    const page = await open("naukri-apply.html");
    const obs = await observeIn(page);
    expect(obs).toEqual({
      portal: "naukri",
      url: server.url("/naukri-apply.html"),
      page: "job",
      applyButton: "apply",
      companySiteUrl: null,
      questions: [],
      confirmed: false,
    });
    expect(await clicks(page)).toEqual([]);
    await page.close();
  });

  it("sees an already-applied badge", async () => {
    const page = await open("naukri-applied.html");
    const obs = await observeIn(page);
    expect(obs.applyButton).toBe("applied");
    expect(obs.page).toBe("job");
    expect(obs.confirmed).toBe(false);
    await page.close();
  });

  it("sees 'Apply on company site' as a link and gives its address", async () => {
    const page = await open("naukri-company-site.html");
    const obs = await observeIn(page);
    expect(obs.applyButton).toBe("company_site");
    expect(obs.companySiteUrl).toBe("https://careers.example.com/jobs/123?src=naukri#apply");
    expect(await clicks(page)).toEqual([]);
    await page.close();
  });

  it("sees 'Apply on company site' as a button with no address", async () => {
    const page = await open("naukri-company-site-button.html");
    const obs = await observeIn(page);
    expect(obs.applyButton).toBe("company_site");
    expect(obs.companySiteUrl).toBeNull();
    await page.close();
  });

  it("sees a login prompt, and a visible login form", async () => {
    const page = await open("naukri-login.html");
    expect(await observeIn(page)).toMatchObject({ applyButton: "login", page: "login" });
    await page.close();

    const form = await open("naukri-unknown.html");
    await form.evaluate(() => {
      document.body.insertAdjacentHTML(
        "beforeend",
        '<input id="usernameField" type="text"><input id="passwordField" type="password">',
      );
    });
    expect(await observeIn(form)).toMatchObject({ applyButton: "login", page: "login" });
    await form.close();
  });

  it("reads the chat-style questionnaire into field descriptors", async () => {
    const page = await open("naukri-questionnaire.html");
    const obs = await observeIn(page);
    expect(obs.page).toBe("questionnaire");
    expect(obs.confirmed).toBe(false);
    expect(obs.questions).toEqual([
      {
        id: "what-is-your-notice-period",
        label: "What is your notice period?",
        kind: "radio",
        required: true,
        options: ["Immediate", "1 Month / 30 days", "3 Months"],
        optionTokens: ["immediate", "1-month-30-days", "3-months"],
        name: "noticePeriod",
      },
      {
        id: "which-of-these-tools-have-you-used-jira",
        label: "Which of these tools have you used? (Jira)",
        kind: "checkbox",
        required: false,
        options: [],
        optionTokens: [],
        name: "tools",
      },
      {
        id: "which-of-these-tools-have-you-used-git",
        label: "Which of these tools have you used? (Git)",
        kind: "checkbox",
        required: false,
        options: [],
        optionTokens: [],
        name: "tools",
      },
      {
        id: "preferred-work-location",
        label: "Preferred work location",
        kind: "select",
        required: true,
        options: ["Pune", "Mumbai"],
        optionTokens: [],
        name: "city",
      },
      {
        id: "what-is-your-expected-ctc-in-lpa",
        label: "What is your expected CTC (in LPA)?",
        kind: "text",
        required: true,
        options: [],
        optionTokens: [],
        name: null,
      },
    ]);
    // The ids are the same on a second read (they come from the labels, not a counter).
    expect((await observeIn(page)).questions.map((q) => q.id)).toEqual(obs.questions.map((q) => q.id));
    expect(await clicks(page)).toEqual([]);
    await page.close();
  });

  it("recognises the success confirmation", async () => {
    const page = await open("naukri-confirmation.html");
    const obs = await observeIn(page);
    expect(obs).toMatchObject({ page: "confirmation", confirmed: true, questions: [] });
    await page.close();
  });

  it("does not take a 'successfully applied' sentence in the job text for a confirmation", async () => {
    const page = await open("naukri-apply.html");
    expect((await observeIn(page)).confirmed).toBe(false);
    await page.close();
  });

  it("reports an unrecognised page as unknown", async () => {
    const page = await open("naukri-unknown.html");
    expect(await observeIn(page)).toEqual({
      portal: "naukri",
      url: server.url("/naukri-unknown.html"),
      page: "unknown",
      applyButton: "none",
      companySiteUrl: null,
      questions: [],
      confirmed: false,
    });
    expect(await clicks(page)).toEqual([]);
    await page.close();
  });
});

describe("naukri adapter: act", () => {
  it("click_apply clicks exactly the apply button, after one delay", async () => {
    const page = await open("naukri-apply.html");
    const { result, delays } = await actIn(page, { type: "click_apply" });
    expect(result).toMatchObject({ ok: true, performed: "click_apply" });
    expect(await clicks(page)).toEqual(["apply-button"]);
    expect(delays).toEqual([[2000, 8000]]);
    await page.close();
  });

  it.each([
    ["naukri-applied.html", "applied"],
    ["naukri-company-site.html", "company_site"],
    ["naukri-company-site-button.html", "company_site"],
    ["naukri-login.html", "login"],
    ["naukri-unknown.html", "none"],
    ["naukri-confirmation.html", "applied"],
  ])("click_apply on %s clicks nothing", async (fixture) => {
    const page = await open(fixture);
    const { result, delays } = await actIn(page, { type: "click_apply" });
    expect(result.ok).toBe(false);
    expect(result.performed).toBe("none");
    expect(result.reason).toBeTruthy();
    expect(await clicks(page)).toEqual([]);
    expect(delays).toEqual([]);
    await page.close();
  });

  it("click_apply while the questionnaire is open clicks nothing", async () => {
    const page = await open("naukri-questionnaire.html");
    const { result } = await actIn(page, { type: "click_apply" });
    expect(result.ok).toBe(false);
    expect(await clicks(page)).toEqual([]);
    await page.close();
  });

  it("answer fills every field by id, with a delay before each, and clicks nothing", async () => {
    const page = await open("naukri-questionnaire.html");
    const { result, delays } = await actIn(page, {
      type: "answer",
      fields: [
        { id: "what-is-your-notice-period", value: "1 month / 30 days" },
        { id: "which-of-these-tools-have-you-used-git", value: "true" },
        { id: "which-of-these-tools-have-you-used-jira", value: "" },
        { id: "preferred-work-location", value: "Pune" },
        { id: "what-is-your-expected-ctc-in-lpa", value: "24" },
      ],
    });
    expect(result).toMatchObject({ ok: true, performed: "answer", filled: 5 });
    expect(delays).toHaveLength(5);
    expect(delays.every(([min, max]) => min === 2000 && max === 8000)).toBe(true);
    const state = await page.evaluate(() => ({
      radio: (document.querySelector("input[name=noticePeriod]:checked") as HTMLInputElement | null)?.id ?? null,
      jira: (document.querySelector("input[value=jira]") as HTMLInputElement).checked,
      git: (document.querySelector("input[value=git]") as HTMLInputElement).checked,
      city: (document.querySelector("select[name=city]") as HTMLSelectElement).value,
      ctc: document.querySelector(".textArea")?.textContent,
    }));
    expect(state).toEqual({ radio: "np-30", jira: false, git: true, city: "pune", ctc: "24" });
    // Picking an answer is not sending it: the Save button was never clicked.
    expect((await clicks(page)).filter((c) => c.includes("sendMsg"))).toEqual([]);
    await page.close();
  });

  it("answer fires the input events a chat app listens for", async () => {
    const page = await open("naukri-questionnaire.html");
    await page.evaluate(() => {
      (window as unknown as { __events: string[] }).__events = [];
      for (const type of ["input", "change"]) {
        document.addEventListener(type, (e) => (window as unknown as { __events: string[] }).__events.push(`${type}:${(e.target as HTMLElement).className || (e.target as HTMLElement).tagName}`), true);
      }
    });
    await actIn(page, {
      type: "answer",
      fields: [
        { id: "what-is-your-expected-ctc-in-lpa", value: "30" },
        { id: "preferred-work-location", value: "Mumbai" },
      ],
    });
    const events = await page.evaluate(() => (window as unknown as { __events: string[] }).__events);
    expect(events).toContain("input:textArea");
    expect(events).toContain("change:SELECT");
    await page.close();
  });

  it("answer with an unknown id changes nothing", async () => {
    const page = await open("naukri-questionnaire.html");
    const { result, delays } = await actIn(page, {
      type: "answer",
      fields: [
        { id: "preferred-work-location", value: "Pune" },
        { id: "no-such-question", value: "x" },
      ],
    });
    expect(result).toMatchObject({ ok: false, performed: "none", reason: "unknown_field" });
    expect(delays).toEqual([]);
    expect(await page.evaluate(() => (document.querySelector("select[name=city]") as HTMLSelectElement).value)).toBe("");
    await page.close();
  });

  it("answer with a value that is not a listed option changes nothing", async () => {
    const page = await open("naukri-questionnaire.html");
    const { result } = await actIn(page, {
      type: "answer",
      fields: [
        { id: "what-is-your-notice-period", value: "2 weeks" },
        { id: "what-is-your-expected-ctc-in-lpa", value: "24" },
      ],
    });
    expect(result).toMatchObject({ ok: false, performed: "none", reason: "invalid_value" });
    expect(await page.evaluate(() => document.querySelector(".textArea")?.textContent)).toBe("");
    expect(await page.evaluate(() => document.querySelectorAll("input[name=noticePeriod]:checked").length)).toBe(0);
    await page.close();
  });

  it("answer with an unsafe id is refused without touching the page", async () => {
    const page = await open("naukri-questionnaire.html");
    const { result } = await actIn(page, { type: "answer", fields: [{ id: 'x"] , body', value: "y" }] });
    expect(result).toMatchObject({ ok: false, performed: "none" });
    await page.close();
  });

  it("answer on a page without questions fails", async () => {
    const page = await open("naukri-apply.html");
    const { result } = await actIn(page, { type: "answer", fields: [{ id: "a", value: "b" }] });
    expect(result).toMatchObject({ ok: false, performed: "none", reason: "no_questions" });
    expect(await clicks(page)).toEqual([]);
    await page.close();
  });

  it("submit clicks exactly the Save button of the questionnaire, after one delay", async () => {
    const page = await open("naukri-questionnaire.html");
    const { result, delays } = await actIn(page, { type: "submit" });
    expect(result).toMatchObject({ ok: true, performed: "submit" });
    expect(await clicks(page)).toEqual(["sendMsg"]);
    expect(delays).toEqual([[2000, 8000]]);
    await page.close();
  });

  it("submit does nothing when the Save button is disabled", async () => {
    const page = await open("naukri-questionnaire.html");
    await page.evaluate(() => document.querySelector(".sendMsg")?.setAttribute("aria-disabled", "true"));
    const { result } = await actIn(page, { type: "submit" });
    expect(result).toMatchObject({ ok: false, performed: "none", reason: "no_submit_button" });
    expect(await clicks(page)).toEqual([]);
    await page.close();
  });

  it.each(["naukri-apply.html", "naukri-confirmation.html", "naukri-unknown.html"])(
    "submit on %s clicks nothing",
    async (fixture) => {
      const page = await open(fixture);
      const { result } = await actIn(page, { type: "submit" });
      expect(result).toMatchObject({ ok: false, performed: "none" });
      expect(await clicks(page)).toEqual([]);
      await page.close();
    },
  );

  it("stop and done do nothing in the page", async () => {
    const page = await open("naukri-apply.html");
    for (const action of [{ type: "stop", reason: "x" }, { type: "done" }]) {
      const { result, delays } = await actIn(page, action);
      expect(result).toEqual({ ok: true, performed: "none" });
      expect(delays).toEqual([]);
    }
    expect(await clicks(page)).toEqual([]);
    await page.close();
  });

  it.each([null, "click_apply", { type: "open_company_site" }, { type: "answer" }, { type: "answer", fields: [{ id: 1, value: "x" }] }])(
    "refuses a malformed or unsupported action: %j",
    async (action) => {
      const page = await open("naukri-apply.html");
      const { result } = await actIn(page, action);
      expect(result).toMatchObject({ ok: false, performed: "none" });
      expect(await clicks(page)).toEqual([]);
      await page.close();
    },
  );
});

describe("naukri adapter: origin allowlist", () => {
  it("refuses to observe or act on an origin that is not allowlisted (default list)", async () => {
    const page = await open("naukri-apply.html");
    const outcome = await page.evaluate(async () => {
      const seen: Record<string, string> = {};
      try {
        window.__portal.observe(document);
      } catch (error) {
        seen["observe"] = (error as { code?: string }).code ?? String(error);
      }
      try {
        await window.__portal.act(document, { type: "click_apply" }, { delay: async () => {} });
      } catch (error) {
        seen["act"] = (error as { code?: string }).code ?? String(error);
      }
      return seen;
    });
    expect(outcome).toEqual({ observe: "origin_not_allowed", act: "origin_not_allowed" });
    expect(await clicks(page)).toEqual([]);
    await page.close();
  });

  it("refuses when the injected allowlist names a different origin", async () => {
    const page = await open("naukri-apply.html");
    const code = await page.evaluate(() => {
      try {
        window.__portal.observe(document, { allowlist: ["http://127.0.0.1:1"] });
        return "no error";
      } catch (error) {
        return (error as { code?: string }).code;
      }
    });
    expect(code).toBe("origin_not_allowed");
    await page.close();
  });

  it("works on https://www.naukri.com with the default list (page answered by the test, no network)", async () => {
    const requests: string[] = [];
    const naukriContext = context;
    await naukriContext.route("https://www.naukri.com/**", async (route) => {
      requests.push(route.request().url());
      await route.fulfill({ status: 200, contentType: "text/html", body: fixtureHtml("naukri-apply.html") });
    });
    const page = await naukriContext.newPage();
    // The adapter files come from the fixture origin; the page itself is intercepted.
    await page.goto("https://www.naukri.com/job-listings-senior-engineer-123");
    await loadModule(page, "index.js", "__index");
    const obs = await page.evaluate(() =>
      (window as unknown as { __index: { observePage(d: Document): unknown } }).__index.observePage(document),
    );
    expect(obs).toMatchObject({ portal: "naukri", page: "job", applyButton: "apply" });
    expect(requests).toEqual(["https://www.naukri.com/job-listings-senior-engineer-123"]);
    await page.close();
    await naukriContext.unroute("https://www.naukri.com/**");
  });

  it("isAllowedOrigin matches whole origins only and never LinkedIn", () => {
    expect(DEFAULT_ALLOWLIST).toEqual(["https://www.naukri.com"]);
    expect(isAllowedOrigin("https://www.naukri.com")).toBe(true);
    for (const bad of [
      "http://www.naukri.com",
      "https://naukri.com",
      "https://www.naukri.com.evil.example",
      "https://evil.example",
      "null",
      "",
      undefined,
      42,
    ]) {
      expect(isAllowedOrigin(bad as string)).toBe(false);
    }
    expect(isAllowedOrigin("http://127.0.0.1:5", ["http://127.0.0.1:5"])).toBe(true);
    expect(isAllowedOrigin("http://127.0.0.1:6", ["http://127.0.0.1:5"])).toBe(false);
    expect(isAllowedOrigin("https://www.linkedin.com", ["https://www.linkedin.com"])).toBe(false);
    expect(isAllowedOrigin("https://lnkd.in", ["https://lnkd.in"])).toBe(false);
    expect(isAllowedOrigin("https://evil.example", "https://evil.example" as unknown as string[])).toBe(false);
    expect(new PortalOriginError("https://x.example")).toMatchObject({ code: "origin_not_allowed" });
  });
});

describe("portal dispatch (index.js)", () => {
  it("picks the Naukri adapter for the Naukri origin only", () => {
    expect(portalFor("https://www.naukri.com")).toBe("naukri");
    expect(portalFor("https://www.linkedin.com")).toBeNull();
    expect(portalFor("https://evil.example")).toBeNull();
    expect(adapterFor("https://www.naukri.com")?.portal).toBe("naukri");
    expect(adapterFor("https://www.linkedin.com")).toBeNull();
  });

  it("observePage and actOnPage run the adapter and keep the origin check", async () => {
    const page = await open("naukri-apply.html");
    await loadModule(page, "index.js", "__index");
    const outcome = await page.evaluate(
      async () => {
        const index = (window as unknown as { __index: unknown }).__index as {
          observePage(document: Document, options?: object): Promise<{ applyButton: string }>;
          actOnPage(document: Document, action: unknown, options?: object): Promise<{ ok: boolean }>;
        };
        const allowed = { allowlist: [location.origin], delay: async () => {} };
        const observation = await index.observePage(document, allowed);
        const result = await index.actOnPage(document, { type: "click_apply" }, allowed);
        let refused = "";
        try {
          await index.observePage(document, { allowlist: [] });
        } catch (error) {
          refused = (error as { code?: string }).code ?? "";
        }
        return { apply: observation.applyButton, ok: result.ok, refused };
      },
    );
    expect(outcome).toEqual({ apply: "apply", ok: true, refused: "origin_not_allowed" });
    expect(await clicks(page)).toEqual(["apply-button"]);
    await page.close();
  });
});

describe("naukri adapter: pacing", () => {
  it("picks a delay between 2 and 8 seconds", () => {
    expect(pickDelayMs(2000, 8000, () => 0)).toBe(2000);
    expect(pickDelayMs(2000, 8000, () => 0.5)).toBe(5000);
    expect(pickDelayMs(2000, 8000, () => 0.999999)).toBeLessThanOrEqual(8000);
    for (let i = 0; i < 200; i++) {
      const ms = pickDelayMs(2000, 8000);
      expect(ms).toBeGreaterThanOrEqual(2000);
      expect(ms).toBeLessThanOrEqual(8000);
    }
  });
});

describe("naukri adapter: ids stay in sync with src/forms/fields.ts", () => {
  const labels = [
    "What is your expected CTC (in LPA)?",
    "Willing to relocate to Pune/Mumbai?",
    "Expected CTC (in LPA)?",
    "Expected CTC (in LPA)?",
    "Notice  period   – days ",
    "Résumé headline",
    "???",
    `A very long question that goes well past the sixty character limit for ids ${"x".repeat(20)}`,
    "UPPER Case_and-dashes",
  ];
  const optionTexts = ["1 Month / 30 days", "Immediate", "immediate", "???", "Más de 3 meses", "3 Months"];

  it("gives the same ids as the form field extractor for the same labels", async () => {
    const page = await context.newPage();
    // Controls with no name and no id, so the extractor builds the id from the label.
    const inputs = labels.map((l) => `<label>${l.replace(/&/g, "&amp;")} <input type="text"></label>`).join("\n");
    await page.setContent(`<form>${inputs}</form>`);
    const extracted = await extractFields({ frame: page.mainFrame(), form: page.locator("form"), url: page.url() });
    const taken = new Set<string>();
    const mine = labels.map((l) => fieldId(taken, parseLabel(l).text));
    expect(mine).toEqual(extracted.map((f) => f.id));
    expect(mine.every((id) => /^[a-z0-9_-]{1,60}$/.test(id))).toBe(true);
    expect(toToken("Willing to relocate to Pune/Mumbai?")).toBe("willing-to-relocate-to-pune-mumbai");
    await page.close();
  });

  it("gives the same option tokens as the extractor for the same option texts", async () => {
    const page = await context.newPage();
    const radios = optionTexts
      .map((t) => `<label><input type="radio" name="q" value="${t.length}"> ${t}</label>`)
      .join("\n");
    await page.setContent(`<form><fieldset><legend>Pick one</legend>${radios}</fieldset></form>`);
    const [field] = await extractFields({ frame: page.mainFrame(), form: page.locator("form"), url: page.url() });
    expect(field?.kind).toBe("radio");
    expect(optionTokens(optionTexts)).toEqual(field?.optionTokens);
    await page.close();
  });

  it("strips required markers and a trailing colon like the extractor", () => {
    expect(parseLabel("  Name *: ")).toEqual({ text: "Name", starred: true });
    expect(parseLabel("Phone (required)")).toEqual({ text: "Phone", starred: true });
    expect(parseLabel("Plain:")).toEqual({ text: "Plain", starred: false });
  });
});

describe("naukri adapter: selector table", () => {
  it("keeps every selector and text pattern in the one SELECTORS table", () => {
    expect(Object.isFrozen(SELECTORS)).toBe(true);
    expect(Object.keys(SELECTORS).length).toBeGreaterThan(10);
    const source = fs.readFileSync(path.join(portalsDir, "naukri.js"), "utf8");
    expect(source).toContain("github.com/lordzohar/Naukri-autoapply-bot");
    expect(source).toMatch(/bd07f7d895e8164ea05cb615b85918fb7c958c7b/);
  });

  it("holds no dynamic code, page observers or chrome.* calls", () => {
    for (const name of ["naukri.js", "index.js", "origins.js"]) {
      const source = fs.readFileSync(path.join(portalsDir, name), "utf8");
      expect(source, name).not.toMatch(/\beval\s*\(|new Function\s*\(|MutationObserver|\bchrome\./);
    }
  });
});
