// Page side of the portal task runner. The content script (content.js) loads this module into the
// extension's isolated world on the portal tab; the runner then calls `callAdapter` there.
//
// Nothing here widens what the adapter may do: it calls `observePage(document)` and
// `actOnPage(document, action)` with no options (the adapter's own pacing and the built-in
// allowlist stay in force), after checking that the page is on the origin the runner expects.
// Errors become data, so the runner never has to read an error message from a page.

import { PortalOriginError, actOnPage, observePage } from "./index.js";

const MAX_MESSAGE = 200;

/**
 * @typedef {{ ok: true, value: unknown } | { ok: false, error: { name: string, message: string } }} BridgeResult
 */

/**
 * @param {unknown} err
 * @returns {BridgeResult}
 */
function failure(err) {
  const name = err instanceof Error && typeof err.name === "string" ? err.name : "Error";
  const message = err instanceof Error ? String(err.message).slice(0, MAX_MESSAGE) : "";
  return { ok: false, error: { name, message } };
}

/**
 * Runs one adapter call on this page.
 * @param {unknown} name "observe" or "act"
 * @param {unknown} action The action for "act" (a protocol action without `awaitUser`).
 * @param {unknown} expectedOrigin The origin of the task's URL; the page must be on exactly this origin.
 * @param {Document} [doc] The page (tests pass a stand-in).
 * @returns {Promise<BridgeResult>}
 */
export async function callAdapter(name, action, expectedOrigin, doc = globalThis.document) {
  try {
    if (name !== "observe" && name !== "act") {
      return { ok: false, error: { name: "UnsupportedCall", message: "Only observe and act are supported." } };
    }
    const origin = doc && doc.location ? doc.location.origin : undefined;
    if (typeof expectedOrigin !== "string" || origin !== expectedOrigin) {
      throw new PortalOriginError(String(origin));
    }
    if (name === "observe") return { ok: true, value: observePage(doc) };
    return { ok: true, value: await actOnPage(doc, action) };
  } catch (err) {
    return failure(err);
  }
}
