import { extractPage } from "./lib/extract.js";
import {
  POLL_ALARM,
  POLL_PERIOD_MINUTES,
  RUNNER_ENABLED_KEY,
  createPortalRunner,
  loadRunnerEnabled,
} from "./lib/portalRunner.js";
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

// ---------------------------------------------------------------------------------------------
// Portal task runner (opt-in, off by default). The logic is in lib/portalRunner.js; this is wiring.
// ---------------------------------------------------------------------------------------------

/**
 * Runs inside the portal tab (isolated world). It is serialised by chrome.scripting, so it uses
 * nothing from this file: it finds the adapter that portals/content.js loaded and calls it.
 * @param {"observe" | "act"} name
 * @param {unknown} action
 * @param {string} origin
 */
async function callInPage(name, action, origin) {
  const load = globalThis.__jobAutomatePortal;
  if (!load) return { ok: false, error: { name: "NotInjected", message: "The adapter is not loaded." } };
  try {
    const callAdapter = await load;
    return await callAdapter(name, action, origin);
  } catch {
    return { ok: false, error: { name: "LoadFailed", message: "The adapter could not be loaded." } };
  }
}

const portalRunner = createPortalRunner({
  storage: chrome.storage.local,
  tabs: chrome.tabs,
  inject: async (tabId) => {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["portals/content.js"], world: "ISOLATED" });
  },
  call: async (tabId, name, action, origin) => {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      func: callInPage,
      args: [name, action ?? null, origin],
    });
    return injection?.result;
  },
  fetchImpl: fetch,
  // Calling an extension API resets the service worker's 30 s idle timer while a task runs.
  keepAlive: () => chrome.runtime.getPlatformInfo(),
});

/** The poll alarm exists only while the user has the runner switched on. */
async function syncPollAlarm() {
  try {
    if (await loadRunnerEnabled(chrome.storage.local)) {
      if (!(await chrome.alarms.get(POLL_ALARM))) {
        await chrome.alarms.create(POLL_ALARM, {
          delayInMinutes: POLL_PERIOD_MINUTES,
          periodInMinutes: POLL_PERIOD_MINUTES,
          persistAcrossSessions: true,
        });
      }
    } else {
      await chrome.alarms.clear(POLL_ALARM);
    }
  } catch {
    // The next worker start or settings change tries again.
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== POLL_ALARM) return;
  portalRunner.poll().catch(() => {
    // poll() reports problems as a status string; an exception here is a bug we cannot show anyone.
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && RUNNER_ENABLED_KEY in changes) void syncPollAlarm();
});
chrome.runtime.onStartup.addListener(() => void syncPollAlarm());
chrome.runtime.onInstalled.addListener(() => void syncPollAlarm());
void syncPollAlarm();
