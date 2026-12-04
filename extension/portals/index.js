// Entry point for portal pages: the allowlist and the choice of adapter.
// The extension's content script calls `observePage` and `actOnPage` only.
//
// The allowlist is fixed (DEFAULT_ALLOWLIST: https://www.naukri.com). None of the functions here
// takes an origin list, so nothing a caller or a message passes in can widen it. Tests build their
// own adapter through the test-only module, which this file does not import.

import * as naukri from "./naukri.js";
import { DEFAULT_ALLOWLIST, PortalOriginError, assertAllowedOrigin, isAllowedOrigin } from "./origins.js";

export { DEFAULT_ALLOWLIST, PortalOriginError, isAllowedOrigin };

/**
 * One portal adapter: what it is called, the origin it serves, and its two entry points.
 * @typedef {object} PortalAdapter
 * @property {string} portal
 * @property {string} origin
 * @property {typeof naukri.observe} observe
 * @property {typeof naukri.act} act
 */

/** @type {readonly PortalAdapter[]} */
const ADAPTERS = Object.freeze([
  { portal: "naukri", origin: "https://www.naukri.com", observe: naukri.observe, act: naukri.act },
]);

/**
 * The adapter for an origin, or null when the origin is not allowlisted or has no adapter.
 * @param {unknown} origin
 * @returns {PortalAdapter | null}
 */
export function adapterFor(origin) {
  if (!isAllowedOrigin(origin, DEFAULT_ALLOWLIST)) return null;
  return ADAPTERS.find((adapter) => adapter.origin === origin) || null;
}

/**
 * Name of the portal that serves an origin, or null.
 * @param {unknown} origin
 * @returns {string | null}
 */
export function portalFor(origin) {
  const adapter = adapterFor(origin);
  return adapter ? adapter.portal : null;
}

/**
 * @param {Document} document
 * @returns {PortalAdapter}
 */
function adapterOrThrow(document) {
  assertAllowedOrigin(document, DEFAULT_ALLOWLIST);
  const adapter = adapterFor(document.location.origin);
  if (!adapter) throw new PortalOriginError(document.location.origin);
  return adapter;
}

/**
 * Reads the page (D5 observation). Throws `PortalOriginError` outside the allowlist.
 * @param {Document} document
 * @returns {import("./naukri.js").Observation}
 */
export function observePage(document) {
  return adapterOrThrow(document).observe(document);
}

/**
 * Performs one action (D4). Throws `PortalOriginError` outside the allowlist. Only `options.delay`
 * is read (the adapter's own pacing is the default; tests shorten it).
 * @param {Document} document
 * @param {unknown} action
 * @param {import("./naukri.js").AdapterOptions} [options]
 * @returns {Promise<import("./naukri.js").ActResult>}
 */
export function actOnPage(document, action, options) {
  return adapterOrThrow(document).act(document, action, options);
}
