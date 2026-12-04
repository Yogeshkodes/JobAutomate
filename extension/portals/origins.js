// Which pages a portal adapter may run on. Pure and DOM-free, so Node tests import it directly.

/** The only origin the extension automates in this phase (design decision D1). */
export const DEFAULT_ALLOWLIST = Object.freeze(["https://www.naukri.com"]);

// Never automated, even if a caller puts them on an injected allowlist.
const NEVER_HOSTS = /(^|\.)(linkedin\.com|lnkd\.in)$/i;

/**
 * Thrown by an adapter that was asked to work on a page outside the allowlist.
 * The content script must treat it as "do nothing on this page".
 */
export class PortalOriginError extends Error {
  /** @param {string} origin */
  constructor(origin) {
    super(`Portal automation is not allowed on ${origin}.`);
    this.name = "PortalOriginError";
    this.code = "origin_not_allowed";
    this.origin = origin;
  }
}

/**
 * True only when `origin` is exactly one of the allowlisted origins (scheme, host and port; no
 * wildcards, no sub-domain or suffix matching) and is not a LinkedIn address.
 * @param {unknown} origin
 * @param {readonly string[]} [allowlist]
 * @returns {boolean}
 */
export function isAllowedOrigin(origin, allowlist = DEFAULT_ALLOWLIST) {
  if (typeof origin !== "string" || origin === "" || origin === "null") return false;
  if (!Array.isArray(allowlist) || !allowlist.includes(origin)) return false;
  let host;
  try {
    host = new URL(origin).hostname;
  } catch {
    return false;
  }
  return !NEVER_HOSTS.test(host);
}

/**
 * Throws `PortalOriginError` unless the page's origin is allowlisted.
 * @param {{ location?: { origin?: string } | null }} document
 * @param {readonly string[]} [allowlist]
 * @returns {void}
 */
export function assertAllowedOrigin(document, allowlist = DEFAULT_ALLOWLIST) {
  const origin = document && document.location ? document.location.origin : undefined;
  if (!isAllowedOrigin(origin, allowlist)) throw new PortalOriginError(String(origin));
}
