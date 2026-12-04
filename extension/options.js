import { loadRunnerEnabled, saveRunnerEnabled } from "./lib/portalRunner.js";
import { loadSettings, saveSettings } from "./lib/send.js";

const form = /** @type {HTMLFormElement} */ (document.getElementById("form"));
const portInput = /** @type {HTMLInputElement} */ (document.getElementById("port"));
const tokenInput = /** @type {HTMLInputElement} */ (document.getElementById("token"));
const status = /** @type {HTMLElement} */ (document.getElementById("status"));
const runnerBox = /** @type {HTMLInputElement} */ (document.getElementById("portal-runner"));

/** @param {string} message @param {"" | "ok" | "error"} kind */
function show(message, kind) {
  status.textContent = message;
  status.className = kind;
}

async function fill() {
  try {
    const { port, token } = await loadSettings(chrome.storage.local);
    portInput.value = String(port);
    tokenInput.value = token;
    runnerBox.checked = await loadRunnerEnabled(chrome.storage.local);
  } catch {
    show("Could not read the saved settings.", "error");
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const result = await saveSettings(chrome.storage.local, { port: portInput.value, token: tokenInput.value });
    if (result.ok) show("Saved.", "ok");
    else show(result.error ?? "Could not save.", "error");
  } catch {
    show("Could not save the settings.", "error");
  }
});

// Saved as soon as it is clicked; the background worker starts or stops its poll alarm on the change.
runnerBox.addEventListener("change", async () => {
  const wanted = runnerBox.checked;
  try {
    await saveRunnerEnabled(chrome.storage.local, wanted);
    show(wanted ? "Portal applications are on." : "Portal applications are off.", "ok");
  } catch {
    runnerBox.checked = !wanted;
    show("Could not save this choice.", "error");
  }
});

void fill();
