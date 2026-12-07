import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { launchTestBrowser } from "../../src/browser/browser.js";
import { findApplicationForm, isBlocker } from "../../src/forms/discover.js";
import { isLinkedIn } from "../../src/intake/intake.js";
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

  describe("controls that could submit something", () => {
    function watchPosts(): string[] {
      const posts: string[] = [];
      page.on("request", (req) => {
        if (req.method() === "POST") posts.push(req.url());
      });
      return posts;
    }

    it.each([
      ["a button outside the form that submits it through the form attribute", "/submit-outside-form.html"],
      ["buttons of a framework form that has no form tag", "/submit-div-form.html"],
      ["mailto:, tel: and javascript: apply links", "/non-http-apply-links.html"],
    ])("never clicks %s", async (_name, path) => {
      const posts = watchPosts();
      const blocker = expectBlocker(await findApplicationForm(page, server.url(path)));
      expect(blocker.kind).toBe("not_found");
      expect(page.url()).toBe(server.url(path));
      expect(posts).toEqual([]);
      expect(server.submissions).toEqual([]);
    });

    it("still follows a plain Apply button that sits next to a search box", async () => {
      await mockSite(page, {
        "/job": `<title>Job</title><header><input type="search" name="q"></header><main><button onclick="location.href='/form'">Apply now</button></main>`,
        "/form": `<title>Form</title>${THREE_FIELD_FORM}`,
      });
      const handle = expectForm(await findApplicationForm(page, `${MOCK_ORIGIN}/job`));
      expect(handle.url).toBe(`${MOCK_ORIGIN}/form`);
    });

    it("does not treat Submit application as an apply label", async () => {
      await mockSite(page, {
        "/job": `<title>Job</title><a href="/form">Submit application</a>`,
        "/form": `<title>Form</title>${THREE_FIELD_FORM}`,
      });
      const blocker = expectBlocker(await findApplicationForm(page, `${MOCK_ORIGIN}/job`));
      expect(blocker.kind).toBe("not_found");
    });
  });

  describe("browser errors", () => {
    it("returns not_found when a script evaluation fails", async () => {
      vi.spyOn(page.mainFrame(), "evaluate").mockRejectedValue(
        new Error("Execution context was destroyed, most likely because of a navigation"),
      );
      const blocker = expectBlocker(await findApplicationForm(page, server.url("/simple-form.html")));
      expect(blocker.kind).toBe("not_found");
      expect(blocker.url).toBe(server.url("/simple-form.html"));
      expect(blocker.detail).not.toBe("");
    });

    it("scans again once when the page navigates during the first scan", async () => {
      const evaluate = vi.spyOn(page.mainFrame(), "evaluate");
      evaluate.mockRejectedValueOnce(
        new Error("Execution context was destroyed, most likely because of a navigation"),
      );
      const handle = expectForm(await findApplicationForm(page, server.url("/simple-form.html")));
      expect(handle.url).toBe(server.url("/simple-form.html"));
    });

    it("returns not_found when an overlay covers the Apply button", { timeout: 20_000 }, async () => {
      await mockSite(page, {
        "/job": `<title>Job</title><button onclick="location.href='/form'">Apply now</button>
          <div style="position:fixed;inset:0;z-index:99;background:rgba(0,0,0,.4)"></div>`,
        "/form": `<title>Form</title>${THREE_FIELD_FORM}`,
      });
      const started = Date.now();
      const blocker = expectBlocker(await findApplicationForm(page, `${MOCK_ORIGIN}/job`));
      expect(blocker.kind).toBe("not_found");
      expect(blocker.url).toBe(`${MOCK_ORIGIN}/job`);
      expect(blocker.detail).not.toBe("");
      expect(Date.now() - started).toBeLessThan(15_000);
    });

    it("returns not_found when the page closes during discovery", async () => {
      await mockSite(page, { "/job": `<title>Job</title><a href="/step">Apply now</a>` });
      await page.route(`${MOCK_ORIGIN}/step`, async () => {
        await page.close();
      });
      const blocker = expectBlocker(await findApplicationForm(page, `${MOCK_ORIGIN}/job`));
      expect(blocker.kind).toBe("not_found");
    });
  });

  describe("LinkedIn guard", () => {
    const FORM_FOR_SINK =
      '<title>Sink</title><form><input type="file" name="cv"><input name="a"><input name="b"></form>';

    // Matches on the host only: a redirect address in a query string must not look like LinkedIn.
    const isLinkedInHost = (url: URL) => isLinkedIn(url);

    /** Stands in for the network behind the guard: records every request that gets through. */
    async function linkedinSink(): Promise<string[]> {
      const reached: string[] = [];
      await page.route(isLinkedInHost, (route) => {
        reached.push(route.request().url());
        return route.fulfill({ status: 200, contentType: "text/html", body: FORM_FOR_SINK });
      });
      return reached;
    }

    /** A real HTTP redirect from the fixture server (a mocked 302 is not routed again). */
    const redirectToLinkedIn = () =>
      server.url(`/redirect?to=${encodeURIComponent("https://www.linkedin.com/jobs/view/1")}`);

    it("skips an Apply with LinkedIn button and sends no request to LinkedIn", async () => {
      await mockSite(page, {
        "/job": `<title>Job</title><button onclick="location.href='https://www.linkedin.com/jobs/apply/1'">Apply with LinkedIn</button>`,
      });
      const reached = await linkedinSink();
      const blocker = expectBlocker(await findApplicationForm(page, `${MOCK_ORIGIN}/job`));
      expect(blocker.kind).toBe("not_found");
      expect(reached).toEqual([]);
    });

    it("returns a linkedin blocker when a button leads to LinkedIn", { timeout: 20_000 }, async () => {
      await mockSite(page, {
        "/job": `<title>Job</title><button onclick="location.href='https://www.linkedin.com/jobs/apply/1'">Apply now</button>`,
      });
      const reached = await linkedinSink();
      const blocker = expectBlocker(await findApplicationForm(page, `${MOCK_ORIGIN}/job`));
      expect(blocker.kind).toBe("linkedin");
      expect(reached).toEqual([]);
    });

    it("returns a linkedin blocker when the start URL redirects to LinkedIn", async () => {
      const reached = await linkedinSink();
      const blocker = expectBlocker(await findApplicationForm(page, redirectToLinkedIn()));
      expect(blocker.kind).toBe("linkedin");
      expect(reached).toEqual([]);
    });

    it("returns a linkedin blocker when an apply link redirects to LinkedIn", async () => {
      await mockSite(page, {
        "/job": `<title>Job</title><a href="${redirectToLinkedIn()}">Apply now</a>`,
      });
      const reached = await linkedinSink();
      const blocker = expectBlocker(await findApplicationForm(page, `${MOCK_ORIGIN}/job`));
      expect(blocker.kind).toBe("linkedin");
      expect(reached).toEqual([]);
    });

    it("never loads or uses a LinkedIn iframe", async () => {
      await mockSite(page, {
        "/job": `<title>Job</title>${THREE_FIELD_FORM}<iframe src="https://www.linkedin.com/embed/apply"></iframe>`,
      });
      const reached = await linkedinSink();
      const handle = expectForm(await findApplicationForm(page, `${MOCK_ORIGIN}/job`));
      expect(handle.frame).toBe(page.mainFrame());
      expect(reached).toEqual([]);
    });

    it("finds no form when the only form is in a LinkedIn iframe", async () => {
      await mockSite(page, {
        "/job": `<title>Job</title><iframe src="https://www.linkedin.com/embed/apply"></iframe>`,
      });
      const reached = await linkedinSink();
      const blocker = expectBlocker(await findApplicationForm(page, `${MOCK_ORIGIN}/job`));
      expect(blocker.kind).toBe("not_found");
      expect(reached).toEqual([]);
    });

    describe("every redirect hop", () => {
      // LinkedIn's names resolve to the local fixture server in this browser, so a hop the guard
      // failed to stop shows up in `server.requests` instead of leaving the machine.
      const SINK_HOSTS = ["www.linkedin.com", "linkedin.com", "lnkd.in"];
      let sinkBrowser: Browser;
      let sinkPage: Page;

      beforeAll(async () => {
        sinkBrowser = await chromium.launch({
          headless: true,
          args: [`--host-resolver-rules=${SINK_HOSTS.map((host) => `MAP ${host} 127.0.0.1`).join(", ")}`],
        });
      });
      afterAll(async () => {
        await sinkBrowser.close();
      });
      beforeEach(async () => {
        sinkPage = await (await sinkBrowser.newContext()).newPage();
        server.requests.length = 0;
      });
      afterEach(async () => {
        await sinkPage.context().close();
      });

      const sinkUrl = (host: string, path: string): string => {
        const url = new URL(server.url(path));
        url.hostname = host;
        return url.toString();
      };
      const via = (target: string) => server.url(`/redirect?to=${encodeURIComponent(target)}`);
      const linkedinRequests = () =>
        server.requests
          .filter((r) => SINK_HOSTS.some((host) => String(r.headers.host ?? "").startsWith(`${host}:`)))
          .map((r) => `${String(r.headers.host)} ${r.url}`);

      it("stops a start URL that redirects to LinkedIn before the hop is sent", async () => {
        const blocker = expectBlocker(await findApplicationForm(sinkPage, via(sinkUrl("www.linkedin.com", "/jobs/view/1"))));
        expect(blocker.kind).toBe("linkedin");
        expect(server.requests.some((r) => r.url.startsWith("/redirect?"))).toBe(true);
        expect(linkedinRequests()).toEqual([]);
      });

      it("stops a chain of redirects that ends on LinkedIn", async () => {
        const blocker = expectBlocker(await findApplicationForm(sinkPage, via(via(sinkUrl("lnkd.in", "/abc")))));
        expect(blocker.kind).toBe("linkedin");
        expect(server.requests.filter((r) => r.url.startsWith("/redirect?"))).toHaveLength(2);
        expect(linkedinRequests()).toEqual([]);
      });

      it("never sends the LinkedIn hop of a redirecting iframe or image, and still finds the form", async () => {
        const handle = expectForm(await findApplicationForm(sinkPage, server.url("/redirect-hops.html?mode=frames")));
        expect(handle.frame).toBe(sinkPage.mainFrame());
        expect(server.requests.filter((r) => r.url.startsWith("/redirect?")).length).toBeGreaterThanOrEqual(3);
        expect(linkedinRequests()).toEqual([]);
      });

      /** Gives a popup the page opened time to make whatever requests it can. */
      const popupTime = () => new Promise((resolve) => setTimeout(resolve, 500));

      it("sends no request to LinkedIn from a popup", { timeout: 20_000 }, async () => {
        await findApplicationForm(sinkPage, server.url("/popup-hops.html?mode=linkedin"));
        await popupTime();
        expect(server.requests.some((r) => r.url.startsWith("/popup-hops.html"))).toBe(true);
        expect(server.requests.filter((r) => r.url.startsWith("/jobs/"))).toEqual([]);
        expect(linkedinRequests()).toEqual([]);
        expect(sinkPage.context().pages()).toEqual([sinkPage]);
      });

      it("lets no popup onto the network, whatever its address", { timeout: 20_000 }, async () => {
        await findApplicationForm(sinkPage, server.url("/popup-hops.html?mode=allowed"));
        await popupTime();
        expect(server.requests.filter((r) => r.url.includes("from=popup"))).toEqual([]);
        expect(sinkPage.context().pages()).toEqual([sinkPage]);
      });

      it("never sends a popup's redirect, nor the LinkedIn hop behind it", { timeout: 20_000 }, async () => {
        await findApplicationForm(sinkPage, server.url("/redirect-hops.html?mode=popup"));
        await popupTime();
        expect(server.requests.filter((r) => r.url.startsWith("/redirect?"))).toEqual([]);
        expect(linkedinRequests()).toEqual([]);
      });
    });

    it("removes its route when discovery ends", async () => {
      await mockSite(page, { "/job": `<title>Job</title><p>Nothing here</p>` });
      await findApplicationForm(page, `${MOCK_ORIGIN}/job`);
      const reached = await linkedinSink();
      await page.goto("https://www.linkedin.com/jobs/view/1");
      expect(reached).toEqual(["https://www.linkedin.com/jobs/view/1"]);
    });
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
