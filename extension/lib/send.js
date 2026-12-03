// Pure helpers with no browser-API calls. Everything the outside world provides (fetch, storage) is injected.

/** Port the JobAutomate server uses unless the user changed it. */
export const DEFAULT_PORT = 4477;
const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Validate a TCP port.
 * @param {unknown} value
 * @returns {number | undefined} the port, or undefined when it is not a whole number from 1 to 65535
 */
export function parsePort(value) {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^\d{1,5}$/.test(text)) return undefined;
  const port = Number(text);
  return port >= 1 && port <= 65_535 ? port : undefined;
}

/**
 * Build an address on the local app.
 * @param {number} port
 * @param {string} path Starts with "/".
 * @returns {string}
 */
export function appUrl(port, path) {
  return `http://127.0.0.1:${port}${path}`;
}

/**
 * @typedef {object} SendResult
 * @property {boolean} ok
 * @property {string} [jobPath] Path of the job page on the app, e.g. "/jobs/7".
 * @property {number | string} [jobId]
 * @property {string} [error] Friendly message; never contains the token or the server's answer text.
 * @property {number} [status] HTTP status when the server answered with an error.
 */

/**
 * @param {number} status
 * @returns {string}
 */
function messageForStatus(status) {
  switch (status) {
    case 401:
      return "The token is wrong. Copy it again from the JobAutomate setup page into the extension options.";
    case 403:
      return "JobAutomate refused the request (blocked origin or host). Check the port and reload the extension.";
    case 413:
      return "This page is too large to send. Select just the job text and use the right-click menu instead.";
    case 429:
      return "Too many requests. Wait a minute and try again.";
    default:
      return `JobAutomate answered with an error (status ${status}).`;
  }
}

/**
 * Send one page to the local app.
 * @param {object} args
 * @param {unknown} args.port
 * @param {string} args.token
 * @param {import("./extract.js").IntakePayload} args.payload
 * @param {typeof fetch} args.fetchImpl
 * @param {number} [args.timeoutMs]
 * @returns {Promise<SendResult>}
 */
export async function sendToApp({ port, token, payload, fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const validPort = parsePort(port);
  if (validPort === undefined) {
    return { ok: false, error: "The port is not valid. Set a number from 1 to 65535 on the extension options page." };
  }
  const cleanToken = typeof token === "string" ? token.trim() : "";
  if (!cleanToken) {
    return { ok: false, error: "No token yet. Open the extension options and paste the token from the JobAutomate setup page." };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  /** @type {Response} */
  let response;
  try {
    response = await fetchImpl(appUrl(validPort, "/api/intake"), {
      method: "POST",
      headers: { Authorization: `Bearer ${cleanToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
    });
  } catch (err) {
    // The raw error is deliberately dropped: it could echo request details.
    if (controller.signal.aborted) {
      return { ok: false, error: "JobAutomate did not answer in time. Check that the app is running and try again." };
    }
    return {
      ok: false,
      error: `JobAutomate is not running (or the port is wrong). Start the app and check that port ${validPort} is the one it uses.`,
    };
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) return { ok: false, error: messageForStatus(response.status), status: response.status };

  // The job is already created at this point, so a strange body must not look like a failure
  // (the user would send the same page twice).
  try {
    const body = /** @type {{ jobId?: unknown, path?: unknown }} */ (await response.json());
    /** @type {SendResult} */
    const result = { ok: true };
    // Only a job page may become the "Open job" link, never another local route such as /logins.
    if (typeof body.path === "string" && /^\/jobs\/\d+$/.test(body.path)) result.jobPath = body.path;
    if (typeof body.jobId === "number" || typeof body.jobId === "string") result.jobId = body.jobId;
    return result;
  } catch {
    return { ok: true };
  }
}

/**
 * @typedef {object} StorageArea
 * @property {(keys: string[]) => Promise<Record<string, unknown>>} get
 * @property {(items: Record<string, unknown>) => Promise<void>} set
 */

/**
 * Read the saved port and token (the extension storage area is passed in).
 * @param {Pick<StorageArea, "get">} storage
 * @returns {Promise<{ port: number, token: string }>}
 */
export async function loadSettings(storage) {
  const stored = await storage.get(["port", "token"]);
  const token = typeof stored["token"] === "string" ? stored["token"].trim() : "";
  return { port: parsePort(stored["port"]) ?? DEFAULT_PORT, token };
}

/**
 * Validate and save the port and token.
 * @param {StorageArea} storage
 * @param {{ port: unknown, token: unknown }} settings
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function saveSettings(storage, { port, token }) {
  const validPort = parsePort(port);
  if (validPort === undefined) return { ok: false, error: "The port must be a whole number from 1 to 65535." };
  const cleanToken = typeof token === "string" ? token.trim() : "";
  if (!cleanToken) return { ok: false, error: "Paste the token from the JobAutomate setup page." };
  if (/\s/.test(cleanToken) || cleanToken.length > 256) {
    return { ok: false, error: "The token looks wrong: it has no spaces and is one long string. Copy it again." };
  }
  await storage.set({ port: validPort, token: cleanToken });
  return { ok: true };
}
