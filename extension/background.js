import { extractPage } from "./lib/extract.js";
import { loadSettings, sendToApp } from "./lib/send.js";

const MENU_ID = "send-selection";
const BADGE_CLEAR_MS = 6_000;

// Menu entries survive browser restarts; they only need to be (re)created on install or update.
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: MENU_ID,
    title: "Send selection to JobAutomate",
    contexts: ["selection"],
  });
});

/**
 * Show the outcome on the toolbar icon (no extra permission needed).
 * @param {number | undefined} tabId
 * @param {string} badge
 * @param {string} title
 */
async function report(tabId, badge, title) {
  const scope = tabId === undefined ? {} : { tabId };
  try {
    await chrome.action.setBadgeText({ ...scope, text: badge });
    await chrome.action.setTitle({ ...scope, title });
    setTimeout(() => {
      void chrome.action.setBadgeText({ ...scope, text: "" }).catch(() => {});
      void chrome.action.setTitle({ ...scope, title: "Send this page to JobAutomate" }).catch(() => {});
    }, BADGE_CLEAR_MS);
  } catch {
    // The tab may have closed in the meantime; there is nobody left to tell.
  }
}

// Runs only when the user picks the menu entry. Uses the selection Chrome hands over; reads nothing else.
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  const payload = extractPage({
    selection: info.selectionText,
    bodyText: "",
    title: tab?.title,
    url: tab?.url ?? info.pageUrl,
  });
  if (!payload.text) {
    await report(tab?.id, "!", "Nothing was selected.");
    return;
  }
  try {
    const { port, token } = await loadSettings(chrome.storage.local);
    const result = await sendToApp({ port, token, payload, fetchImpl: fetch });
    if (result.ok) await report(tab?.id, "OK", "Sent to JobAutomate.");
    else await report(tab?.id, "!", result.error ?? "Could not send the selection.");
  } catch {
    await report(tab?.id, "!", "Could not send the selection.");
  }
});
