// Pure helpers with no browser-API calls, so vitest can import this file directly.

/** Longest page text or selection the server accepts. */
export const MAX_TEXT = 50_000;
/** Longest page title the server accepts. */
export const MAX_TITLE = 500;
export const MAX_URL = 2000;

/**
 * Collapse runs of blanks to one space, trim every line, and allow at most one blank line in a row.
 * @param {unknown} value
 * @returns {string}
 */
export function collapseWhitespace(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Cut to at most `max` UTF-16 units without leaving half of a surrogate pair at the end.
 * @param {string} value
 * @param {number} max
 * @returns {string}
 */
function cap(value, max) {
  if (value.length <= max) return value;
  let end = max;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, end).trimEnd();
}

/**
 * @typedef {object} PageInput
 * @property {unknown} [selection] Text the user selected, if any.
 * @property {unknown} [bodyText] `document.body.innerText` of the page, if it was read.
 * @property {unknown} [title] `document.title`.
 * @property {unknown} [url] The page address.
 */

/**
 * @typedef {object} IntakePayload
 * @property {string} url
 * @property {string} title
 * @property {string} text
 * @property {string} [selection] Present only when the user selected something.
 */

/**
 * Turn what the page gave us into the JSON body for `POST /api/intake`.
 * @param {PageInput} input
 * @returns {IntakePayload}
 */
export function extractPage({ selection, bodyText, title, url } = {}) {
  const selected = cap(collapseWhitespace(selection), MAX_TEXT);
  const body = cap(collapseWhitespace(bodyText), MAX_TEXT);
  /** @type {IntakePayload} */
  const payload = {
    // The server rejects URLs over 2,000 characters; a longer one (tracking parameters) is dropped
    // rather than failing the whole send, since the page text is what matters.
    url: typeof url === "string" && url.trim().length <= MAX_URL ? url.trim() : "",
    title: cap(collapseWhitespace(title).replace(/\s+/g, " "), MAX_TITLE),
    text: body || selected,
  };
  if (selected) payload.selection = selected;
  return payload;
}
