import { chromium, type BrowserContext } from "playwright";
import type { Settings } from "../config/settings.js";
import type { Paths } from "../config/paths.js";

/**
 * LinkedIn's names fail in Chromium's own resolver, so no page, tab, worker or step of the app
 * that has no route guard can reach LinkedIn. This is a backstop for the URL checks, not a
 * replacement: it does not cover requests made from Node (such as `route.fetch`), and it does not
 * apply when Chromium sends requests through a proxy, which resolves names itself. Each name is
 * listed in its fully qualified form too (`www.linkedin.com.`), which Chromium matches separately.
 */
const LINKEDIN_RESOLVER_RULES = ["linkedin.com", "*.linkedin.com", "lnkd.in", "*.lnkd.in"]
  .flatMap((name) => [`MAP ${name} ~NOTFOUND`, `MAP ${name}. ~NOTFOUND`])
  .join(", ");

/** Launch options of the app browser. */
export function appBrowserOptions(settings: Settings) {
  return {
    headless: settings.browserHeadless,
    args: [`--host-resolver-rules=${LINKEDIN_RESOLVER_RULES}`] as string[],
    // A site's service worker could keep running and answer requests after the page is closed.
    serviceWorkers: "block",
    // Playwright would exit the process on these signals, mid-submit and before the app has
    // recorded anything. The app's own shutdown waits for the running job, then closes the browser.
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  } as const;
}

/** Persistent Chromium profile so site logins survive between runs. */
export async function launchAppBrowser(paths: Paths, settings: Settings): Promise<BrowserContext> {
  return chromium.launchPersistentContext(paths.browserProfileDir, appBrowserOptions(settings));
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
