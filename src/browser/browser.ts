import { chromium, type BrowserContext } from "playwright";
import type { Settings } from "../config/settings.js";
import type { Paths } from "../config/paths.js";

/** Persistent Chromium profile so site logins survive between runs. */
export async function launchAppBrowser(paths: Paths, settings: Settings): Promise<BrowserContext> {
  return chromium.launchPersistentContext(paths.browserProfileDir, {
    headless: settings.browserHeadless,
  });
}

/** Headless, throwaway browser for tests. */
export async function launchTestBrowser(): Promise<{
  context: BrowserContext;
  close(): Promise<void>;
}> {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  return {
    context,
    close: async () => {
      await context.close();
      await browser.close();
    },
  };
}
