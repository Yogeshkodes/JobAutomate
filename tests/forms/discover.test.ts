import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import { launchTestBrowser } from "../../src/browser/browser.js";
import { findApplicationForm, isBlocker } from "../../src/forms/discover.js";
import type { Blocker, FormHandle } from "../../src/forms/types.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

const MOCK_ORIGIN = "https://careers.example.test";
const THREE_FIELD_FORM =
  '<form><input name="a" type="text"><input name="b" type="text"><input name="c" type="text"></form>';

/** Serves fixed HTML for a fake host, so nothing leaves the machine. */
async function mockSite(page: Page, pages: Record<string, string>): Promise<void> {
  await page.route(`${MOCK_ORIGIN}/**`, (route) => {
    const body = pages[new URL(route.request().url()).pathname];
    return body === undefined
      ? route.fulfill({ status: 404, contentType: "text/plain", body: "Not found" })
      : route.fulfill({ status: 200, contentType: "text/html", body });
  });
}

function expectForm(result: FormHandle | Blocker): FormHandle {
  if (isBlocker(result)) throw new Error(`expected a form, got blocker ${result.kind}: ${result.detail}`);
  return result;
}

function expectBlocker(result: FormHandle | Blocker): Blocker {
  if (!isBlocker(result)) throw new Error(`expected a blocker, got a form at ${result.url}`);
  return result;
}

describe("findApplicationForm", () => {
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

  it("returns the form when the start URL is the application form", async () => {
    const handle = expectForm(await findApplicationForm(page, server.url("/simple-form.html")));
    expect(handle.url).toBe(server.url("/simple-form.html"));
    expect(handle.frame).toBe(page.mainFrame());
    expect(await handle.form.locator("input[name=email]").count()).toBe(1);
    expect(await handle.form.locator("input[type=file]").count()).toBe(1);
  });

  it("follows an Apply now link from a job page to the form", async () => {
    const handle = expectForm(
      await findApplicationForm(page, server.url("/job-page-with-apply-link.html")),
    );
    expect(handle.url).toBe(server.url("/simple-form.html"));
    expect(await handle.form.locator("input[name=name]").count()).toBe(1);
  });

  it("finds a form inside an iframe", async () => {
    const handle = expectForm(await findApplicationForm(page, server.url("/iframe-embed.html")));
    expect(handle.frame).not.toBe(page.mainFrame());
    expect(handle.frame.url()).toBe(server.url("/simple-form.html"));
    expect(await handle.form.locator("input[name=email]").count()).toBe(1);
  });

  it("reports a captcha before returning an otherwise fillable form", async () => {
    const blocker = expectBlocker(await findApplicationForm(page, server.url("/captcha-form.html")));
    expect(blocker.kind).toBe("captcha");
    expect(blocker.url).toBe(server.url("/captcha-form.html"));
    expect(blocker.detail).toMatch(/reCAPTCHA/);
  });

  it("recognises a Turnstile iframe by its URL", async () => {
    await mockSite(page, {
      "/apply": `<title>Apply</title>${THREE_FIELD_FORM}<iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile"></iframe>`,
    });
    await page.route("https://challenges.cloudflare.com/**", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<p>challenge</p>" }),
    );
    const blocker = expectBlocker(await findApplicationForm(page, `${MOCK_ORIGIN}/apply`));
    expect(blocker.kind).toBe("captcha");
    expect(blocker.detail).toMatch(/Turnstile/);
  });

  it("reports a login wall as a login blocker", async () => {
    const blocker = expectBlocker(await findApplicationForm(page, server.url("/login-wall.html")));
    expect(blocker.kind).toBe("login");
    expect(blocker.url).toBe(server.url("/login-wall.html"));
  });

  it("reports a registration page as a register blocker", async () => {
    const blocker = expectBlocker(await findApplicationForm(page, server.url("/register.html")));
    expect(blocker.kind).toBe("register");
  });

  it("reports not_found when the page has no application form", async () => {
    const blocker = expectBlocker(await findApplicationForm(page, server.url("/no-form.html")));
    expect(blocker.kind).toBe("not_found");
  });

  it("reports not_found when the page does not exist", async () => {
    const blocker = expectBlocker(await findApplicationForm(page, server.url("/missing.html")));
    expect(blocker.kind).toBe("not_found");
    expect(blocker.detail).toMatch(/404/);
  });

  it("does not treat a form with a search box only as an application form", async () => {
    await mockSite(page, { "/": `<title>Home</title><form><input type="search" name="q"></form>` });
    const blocker = expectBlocker(await findApplicationForm(page, `${MOCK_ORIGIN}/`));
    expect(blocker.kind).toBe("not_found");
  });

  it("finds inputs that sit in a container without a form tag", async () => {
    await mockSite(page, {
      "/apply": `<title>Apply</title><div id="app"><input name="a" type="text"><input name="b" type="text"><textarea name="c"></textarea></div>`,
    });
    const handle = expectForm(await findApplicationForm(page, `${MOCK_ORIGIN}/apply`));
    expect(await handle.form.locator("input, textarea").count()).toBe(3);
  });

  it("follows at most two apply links", async () => {
    const link = (to: string, text: string) => `<title>Step</title><a href="${to}">${text}</a>`;
    await mockSite(page, {
      "/job": link("/step-1", "Apply now"),
      "/step-1": link("/step-2", "Start application"),
      "/step-2": link("/form", "Apply"),
      "/form": `<title>Form</title>${THREE_FIELD_FORM}`,
    });

    const tooFar = expectBlocker(await findApplicationForm(page, `${MOCK_ORIGIN}/job`));
    expect(tooFar.kind).toBe("not_found");

    const inReach = expectForm(await findApplicationForm(page, `${MOCK_ORIGIN}/step-1`));
    expect(inReach.url).toBe(`${MOCK_ORIGIN}/form`);
  });

  it("clicks an Apply button that reveals the form on the same page", async () => {
    await mockSite(page, {
      "/job": `<title>Job</title>
        <button id="apply" onclick="document.getElementById('slot').innerHTML = &quot;${THREE_FIELD_FORM.replaceAll('"', "'")}&quot;">Apply now</button>
        <div id="slot"></div>`,
    });
    const handle = expectForm(await findApplicationForm(page, `${MOCK_ORIGIN}/job`));
    expect(handle.url).toBe(`${MOCK_ORIGIN}/job`);
    expect(await handle.form.locator("input").count()).toBe(3);
  });

  it("clicks an Apply button that navigates to the form", async () => {
    await mockSite(page, {
      "/job": `<title>Job</title><button onclick="location.href='/form'">Start application</button>`,
      "/form": `<title>Form</title>${THREE_FIELD_FORM}`,
    });
    const handle = expectForm(await findApplicationForm(page, `${MOCK_ORIGIN}/job`));
    expect(handle.url).toBe(`${MOCK_ORIGIN}/form`);
  });

  it("does not follow an apply link that points at LinkedIn", async () => {
    await mockSite(page, {
      "/job": `<title>Job</title><a href="https://www.linkedin.com/jobs/view/1">Apply now</a>`,
    });
    const requested: string[] = [];
    await page.route(/linkedin\.com/, (route) => {
      requested.push(route.request().url());
      return route.abort();
    });
    const blocker = expectBlocker(await findApplicationForm(page, `${MOCK_ORIGIN}/job`));
    expect(blocker.kind).toBe("not_found");
    expect(requested).toEqual([]);
  });

  it("never clicks a submit button that sits inside a form", async () => {
    await mockSite(page, {
      "/job": `<title>Job</title><form method="post" action="/submitted"><input name="q"><button type="submit">Submit application</button></form>`,
    });
    const posts: string[] = [];
    page.on("request", (req) => {
      if (req.method() === "POST") posts.push(req.url());
    });
    const blocker = expectBlocker(await findApplicationForm(page, `${MOCK_ORIGIN}/job`));
    expect(blocker.kind).toBe("not_found");
    expect(page.url()).toBe(`${MOCK_ORIGIN}/job`);
    expect(posts).toEqual([]);
  });

  describe("LinkedIn", () => {
    it.each([
      "https://www.linkedin.com/jobs/view/123",
      "https://linkedin.com/posts/someone",
      "https://www.linkedin.com./jobs/view/123",
      "https://lnkd.in/abc123",
    ])("returns a linkedin blocker for %s without navigating", async (url) => {
      const goto = vi.spyOn(page, "goto");
      const blocker = expectBlocker(await findApplicationForm(page, url));
      expect(blocker.kind).toBe("linkedin");
      expect(blocker.url).toBe(url);
      expect(goto).not.toHaveBeenCalled();
      expect(page.url()).toBe("about:blank");
    });
  });
});
