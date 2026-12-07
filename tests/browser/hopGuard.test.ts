import type { Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { launchTestBrowser } from "../../src/browser/browser.js";
import { installHopGuard, type HopGuard } from "../../src/browser/hopGuard.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixtureServer.js";

/**
 * Every request in these tests goes to the local fixture server, and `decide` refuses the path
 * prefix `/forbidden`. A request the guard let through therefore shows up in `server.requests`.
 */
describe("installHopGuard: popups", () => {
  let server: FixtureServer;
  let browser: Awaited<ReturnType<typeof launchTestBrowser>>;
  let page: Page;
  let guard: HopGuard<"forbidden">;
  let decided: string[];

  beforeAll(async () => {
    server = await startFixtureServer();
    browser = await launchTestBrowser();
  });
  afterAll(async () => {
    await browser.close();
    await server.close();
  });
  beforeEach(async () => {
    server.requests.length = 0;
    decided = [];
    page = await browser.context.newPage();
    guard = await installHopGuard<"forbidden">(page, {
      decide: (url) => {
        decided.push(url.pathname);
        return url.pathname.startsWith("/forbidden") ? "forbidden" : null;
      },
    });
  });
  afterEach(async () => {
    await guard.remove();
    for (const open of browser.context.pages()) await open.close();
  });

  /** Opens the fixture page in `mode` and gives its popup time to make whatever requests it can. */
  async function openWithPopup(mode: string): Promise<void> {
    await page.goto(server.url(`/popup-hops.html?mode=${mode}`), { waitUntil: "load" });
    await new Promise((resolve) => setTimeout(resolve, 750));
  }

  /** The fixture page itself makes no other request, so anything else came from the popup. */
  const popupRequests = (): string[] =>
    server.requests.map((r) => r.url).filter((url) => !url.startsWith("/popup-hops.html") && url !== "/favicon.ico");

  it("never sends a popup's first request to a refused address", async () => {
    await openWithPopup("open");
    expect(server.requests.some((r) => r.url.startsWith("/popup-hops.html"))).toBe(true);
    expect(popupRequests()).toEqual([]);
  });

  it("never sends a popup's first request, even to an address the page itself could use", async () => {
    await openWithPopup("allowed");
    expect(popupRequests()).toEqual([]);
  });

  it("never sends the images a popup loads", async () => {
    await openWithPopup("write");
    expect(popupRequests()).toEqual([]);
  });

  it("never sends a popup's redirect, nor the refused hop behind it", async () => {
    await openWithPopup("redirect");
    expect(server.requests.filter((r) => r.url.startsWith("/redirect?"))).toEqual([]);
    expect(popupRequests()).toEqual([]);
  });

  it("never sends anything from a popup's own popup, even after the first popup closed", async () => {
    await openWithPopup("nested");
    expect(server.requests.filter((r) => r.url.startsWith("/redirect?"))).toEqual([]);
    expect(popupRequests()).toEqual([]);
    expect(browser.context.pages()).toEqual([page]);
  });

  it("still checks and sends the guarded page's own requests", async () => {
    await openWithPopup("allowed");
    expect(decided).toContain("/popup-hops.html");
    expect(guard.refused()).toBeNull();
  });
});
