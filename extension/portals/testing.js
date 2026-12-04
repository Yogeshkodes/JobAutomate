// TEST-ONLY. Builds a Naukri adapter that accepts origins other than https://www.naukri.com, so
// the test suite can run it against fixture pages on a local server.
//
// This file must never be imported by the extension's runtime code (the content script, index.js,
// naukri.js, background.js) and is not listed in the manifest. The shipping entry points
// (`observePage`, `actOnPage`, `observe`, `act`) take no allowlist, so this is the only place an
// allowlist can be chosen. tests/extension/naukri.test.ts checks that nothing else mentions it.

import { createNaukriAdapter } from "./naukri.js";
import { assertAllowedOrigin } from "./origins.js";

/**
 * @param {{ allowlist: readonly string[], delay?: (minMs: number, maxMs: number) => Promise<void> }} settings
 *   `allowlist`: the origins the adapter may run on (LinkedIn addresses are still refused).
 *   `delay`: default pause for every `act` call; a call's own `options.delay` wins.
 */
export function createAdapterForTests({ allowlist, delay }) {
  const adapter = createNaukriAdapter((document) => assertAllowedOrigin(document, allowlist));
  return {
    observe: (/** @type {Document} */ document) => adapter.observe(document),
    act: (
      /** @type {Document} */ document,
      /** @type {unknown} */ action,
      /** @type {{ delay?: (minMs: number, maxMs: number) => Promise<void> }} */ options = {},
    ) => adapter.act(document, action, { delay: options.delay || delay }),
  };
}
