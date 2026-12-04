// Injected on demand by the portal task runner (chrome.scripting.executeScript with `files`), never
// declared in the manifest, so it never runs by itself.
//
// `files` are loaded as plain scripts, but the adapter is made of ES modules. This script loads them
// with a dynamic import() from the extension's own URL (those files are listed under
// web_accessible_resources, limited to https://www.naukri.com/*). The promise sits on the isolated
// world's global: the page's own scripts cannot see it. Injecting twice on the same page is harmless.

if (!globalThis.__jobAutomatePortal) {
  globalThis.__jobAutomatePortal = import(chrome.runtime.getURL("portals/bridge.js")).then(
    (bridge) => bridge.callAdapter,
    (err) => {
      // Let the next injection try again instead of keeping a rejected promise.
      delete globalThis.__jobAutomatePortal;
      throw err;
    },
  );
}
