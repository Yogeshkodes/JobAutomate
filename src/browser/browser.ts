import { chromium, type BrowserContext } from "playwright";
import type { Settings } from "../config/settings.js";
import type { Paths } from "../config/paths.js";

/** Persistent Chromium profile so site logins survive between runs. */
export async function launchAppBrowser(paths: Paths, settings: Settings): Promise<BrowserContext> {
  return chromium.launchPersistentContext(paths.browserProfileDir, {
    headless: settings.browserHeadless,
    // A site's service worker could keep running and answer requests after the page is closed.
    serviceWorkers: "block",
  });
}

/** Headless, throwaway browser for tests. */
export async function launchTestBrowser(): Promise<{
  context: BrowserContext;
  close(): Promise<void>;
}> {
  const browser = await chromium.launch({ headless: true });
  let context: BrowserContext;
  try {
    context = await browser.newContext();
  } catch (err) {
    await browser.close();
    throw err;
  }
  return {
    context,
    close: async () => {
      // Always close the browser process, even if closing the context fails.
      try {
        await context.close();
      } finally {
        await browser.close();
      }
    },
  };
}
