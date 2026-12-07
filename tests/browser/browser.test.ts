import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appBrowserOptions, launchTestBrowser } from "../../src/browser/browser.js";
import { DEFAULT_SETTINGS } from "../../src/config/settings.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

describe("browser launcher and fixture server", () => {
  let server: Awaited<ReturnType<typeof startFixtureServer>>;
  let browser: Awaited<ReturnType<typeof launchTestBrowser>>;
  let tmpDir: string;

  beforeAll(async () => {
    server = await startFixtureServer();
    browser = await launchTestBrowser();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-fixture-"));
  });

  afterAll(async () => {
    await browser?.close();
    await server?.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("serves the fixture form and reads its title", async () => {
    const page = await browser.context.newPage();
    await page.goto(server.url("/simple-form.html"));
    expect(await page.title()).toBe("Simple application form");
    await page.close();
  });

  it("records a multipart submission and answers with the success page", async () => {
    const resumePath = path.join(tmpDir, "resume.pdf");
    fs.writeFileSync(resumePath, "%PDF-1.4 fake resume");
    server.submissions.length = 0;

    const page = await browser.context.newPage();
    await page.goto(server.url("/simple-form.html"));
    await page.fill("input[name=name]", "Asha Rao");
    await page.fill("input[name=email]", "asha@example.com");
    await page.fill("input[name=phone]", "+91 98765 43210");
    await page.setInputFiles("input[name=resume]", resumePath);
    await page.click("button[type=submit]");
    await page.waitForLoadState("load");

    expect(await page.textContent("body")).toContain("Thank you, your application has been received");
    expect(server.submissions).toEqual([
      {
        path: "/simple-form.html",
        fields: { name: "Asha Rao", email: "asha@example.com", phone: "+91 98765 43210" },
        files: ["resume.pdf"],
      },
    ]);
    await page.close();
  });

  it("records urlencoded posts and repeated fields as arrays", async () => {
    server.submissions.length = 0;
    const res = await fetch(server.url("/simple-form.html"), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "name=Bo&skill=ts&skill=sql",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Thank you");
    expect(server.submissions).toEqual([
      { path: "/simple-form.html", fields: { name: "Bo", skill: ["ts", "sql"] }, files: [] },
    ]);
  });

  it("rejects paths outside the fixture folder", async () => {
    // tests/fixtures/sites -> three levels up is the repo root, where package.json really exists.
    expect(fs.existsSync(path.resolve("tests/fixtures/sites", "../../../package.json"))).toBe(true);
    expect((await fetch(server.url("/simple-form.html"))).status).toBe(200);
    for (const vector of ["/..%2f..%2f..%2fpackage.json", "/..%5c..%5c..%5cpackage.json", "/%2e%2e/%2e%2e/%2e%2e/package.json"]) {
      const res = await fetch(server.url(vector));
      expect(res.status, vector).toBe(404);
      expect(await res.text(), vector).not.toContain('"name": "jobautomate"');
    }
  });
});

describe("app browser options", () => {
  it("leaves Ctrl+C, SIGTERM and SIGHUP to the app's own shutdown", async () => {
    const { appBrowserOptions } = await import("../../src/browser/browser.js");
    const { DEFAULT_SETTINGS } = await import("../../src/config/settings.js");
    expect(appBrowserOptions(DEFAULT_SETTINGS)).toMatchObject({
      headless: DEFAULT_SETTINGS.browserHeadless,
      serviceWorkers: "block",
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
  });
});

describe("app browser: LinkedIn names never resolve", () => {
  const LINKEDIN_NAMES = ["linkedin.com", "*.linkedin.com", "lnkd.in", "*.lnkd.in"];

  it("blocks LinkedIn's names in Chromium's own resolver", () => {
    const rules = appBrowserOptions(DEFAULT_SETTINGS).args.find((arg) => arg.startsWith("--host-resolver-rules="));
    expect(rules).toBeDefined();
    for (const name of LINKEDIN_NAMES) {
      expect(rules).toContain(`MAP ${name} ~NOTFOUND`);
      expect(rules).toContain(`MAP ${name}. ~NOTFOUND`);
    }
  });

  it("fails every LinkedIn address in the browser, and the fixture server still loads", { timeout: 30_000 }, async () => {
    const server = await startFixtureServer();
    const rules = appBrowserOptions(DEFAULT_SETTINGS).args.find((arg) => arg.startsWith("--host-resolver-rules="));
    // Rules after the app's own are a local stand-in: were the app's rules missing or not matching,
    // these names would land on the fixture server instead of the internet, and show up there.
    const fallback = LINKEDIN_NAMES.flatMap((name) => [`MAP ${name} 127.0.0.1`, `MAP ${name}. 127.0.0.1`]).join(", ");
    const browser = await chromium.launch({ headless: true, args: [`${rules}, ${fallback}`] });
    try {
      const page = await browser.newPage();
      const port = new URL(server.url("/")).port;
      for (const host of ["www.linkedin.com", "linkedin.com", "www.linkedin.com.", "linkedin.com.", "in.linkedin.com", "lnkd.in", "lnkd.in.", "x.lnkd.in"]) {
        const error = await page.goto(`http://${host}:${port}/simple-form.html`).then(() => null, (err: unknown) => err);
        expect(String(error), host).toContain("ERR_NAME_NOT_RESOLVED");
      }
      expect(server.requests).toEqual([]);
      // A fresh page: the last one may still be settling on its error page.
      const fixture = await browser.newPage();
      await fixture.goto(server.url("/simple-form.html"));
      expect(await fixture.title()).toBe("Simple application form");
    } finally {
      await browser.close();
      await server.close();
    }
  });
});
