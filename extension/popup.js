import { extractPage } from "./lib/extract.js";
import { appUrl, loadSettings, sendToApp } from "./lib/send.js";

const sendButton = /** @type {HTMLButtonElement} */ (document.getElementById("send"));
const status = /** @type {HTMLElement} */ (document.getElementById("status"));
const openRow = /** @type {HTMLElement} */ (document.getElementById("open-row"));
const openJob = /** @type {HTMLAnchorElement} */ (document.getElementById("open-job"));

/** @param {string} message @param {"" | "ok" | "error"} kind */
function show(message, kind) {
  status.textContent = message;
  status.className = kind;
}

// Runs inside the page, only after the user pressed the button. It is serialised by Chrome, so it
// must not use anything from this file. It only reads; it never clicks or types on the page.
function readPage() {
  const limit = 400_000; // a generous bound before whitespace is collapsed on our side
  return {
    selection: String(window.getSelection() ?? "").slice(0, limit),
    bodyText: (document.body ? document.body.innerText : "").slice(0, limit),
    title: document.title,
    url: location.href,
  };
}

async function sendActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id === undefined) throw new Error("No active tab found.");
  /** @type {chrome.scripting.InjectionResult[]} */
  let injected;
  try {
    injected = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readPage });
  } catch {
    throw new Error("Chrome does not let extensions read this page (for example chrome:// pages or the Web Store). Open the job post in a normal tab.");
  }
  const page = injected[0]?.result;
  if (!page) throw new Error("Could not read the page. Reload it and try again.");

  const { port, token } = await loadSettings(chrome.storage.local);
  return { port, result: await sendToApp({ port, token, payload: extractPage(page), fetchImpl: fetch }) };
}

sendButton.addEventListener("click", async () => {
  sendButton.disabled = true;
  openRow.hidden = true;
  show("Sending…", "");
  try {
    const { port, result } = await sendActiveTab();
    if (result.ok) {
      show("Sent. JobAutomate is working on it.", "ok");
      if (result.jobPath) {
        openJob.href = appUrl(port, result.jobPath);
        openRow.hidden = false;
      }
    } else {
      show(result.error ?? "Could not send the page.", "error");
    }
  } catch (err) {
    show(err instanceof Error ? err.message : "Could not send the page.", "error");
  } finally {
    sendButton.disabled = false;
  }
});
