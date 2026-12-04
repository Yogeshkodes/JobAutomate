// Entry point for portal pages: the allowlist and the choice of adapter.
// The extension's content script calls `observePage` and `actOnPage` only.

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
 * With an injected allowlist (tests), an allowlisted origin without an adapter of its own is
 * served by the Naukri adapter, so fixtures on a local server can stand in for the site.
 * @param {unknown} origin
 * @param {readonly string[]} [allowlist]
 * @returns {PortalAdapter | null}
 */
export function adapterFor(origin, allowlist = DEFAULT_ALLOWLIST) {
  if (!isAllowedOrigin(origin, allowlist)) return null;
  const own = ADAPTERS.find((adapter) => adapter.origin === origin);
  if (own) return own;
  return allowlist === DEFAULT_ALLOWLIST ? null : ADAPTERS[0] || null;
}

/**
 * Name of the portal that serves an origin, or null.
 * @param {unknown} origin
 * @param {readonly string[]} [allowlist]
 * @returns {string | null}
 */
export function portalFor(origin, allowlist = DEFAULT_ALLOWLIST) {
  const adapter = adapterFor(origin, allowlist);
  return adapter ? adapter.portal : null;
}

/**
 * @param {Document} document
 * @param {import("./naukri.js").AdapterOptions} options
 * @returns {PortalAdapter}
 */
function adapterOrThrow(document, options) {
  const allowlist = options.allowlist || DEFAULT_ALLOWLIST;
  assertAllowedOrigin(document, allowlist);
  const adapter = adapterFor(document.location.origin, allowlist);
  if (!adapter) throw new PortalOriginError(document.location.origin);
  return adapter;
}

/**
 * Reads the page (D5 observation). Throws `PortalOriginError` outside the allowlist.
 * @param {Document} document
 * @param {import("./naukri.js").AdapterOptions} [options]
 * @returns {import("./naukri.js").Observation}
 */
export function observePage(document, options = {}) {
  return adapterOrThrow(document, options).observe(document, options);
}

/**
 * Performs one action (D4). Throws `PortalOriginError` outside the allowlist.
 * @param {Document} document
 * @param {unknown} action
 * @param {import("./naukri.js").AdapterOptions} [options]
 * @returns {Promise<import("./naukri.js").ActResult>}
 */
export function actOnPage(document, action, options = {}) {
  return adapterOrThrow(document, options).act(document, action, options);
}
