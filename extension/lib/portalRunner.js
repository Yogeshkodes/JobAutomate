// Portal task runner: pure logic with every browser API injected (tabs, storage, the page bridge,
// fetch, timers), so tests drive it with fakes. background.js only wires the real APIs in.
//
// The app is the only decision maker (D4). The runner asks for a task, opens its URL in a
// background tab, and loops: read the page -> report it -> do the one action the app answers with.
// It stops at the first error (reporting it once as an "unknown" observation) and always closes
// the tab. It never touches a tab whose URL is not on the task URL's origin, and it only runs
// tasks whose URL is on the extension's own allowlist, whatever the app says.

import { isAllowedOrigin } from "../portals/origins.js";
import { appUrl, loadSettings } from "./send.js";

/** Local extension storage key of the opt-in switch. Anything but `true` means off. */
export const RUNNER_ENABLED_KEY = "portalRunnerEnabled";
/** Local extension storage key of the running task's tab, so a restarted worker can close a leftover tab. */
export const ACTIVE_TASK_KEY = "portalActiveTask";
export const POLL_ALARM = "jobautomate-portal-poll";
/** The alarms API accepts 30 s or more since Chrome 120; one minute is the plan (60 s polling). */
export const POLL_PERIOD_MINUTES = 1;

const MODES = new Set(["practice", "assisted", "auto"]);
const MAX_QUESTIONS = 60;
const SAFE_NOTE = /^[a-z0-9_]{1,60}$/;

const DEFAULTS = {
  requestTimeoutMs: 15_000,
  loadTimeoutMs: 30_000,
  settleMs: 3_000,
  waitMs: 5_000,
  maxTaskMs: 35 * 60_000, // assisted mode waits up to 30 minutes for the user (D6)
  maxActions: 60,
  keepAliveMs: 20_000,
};

/**
 * @param {Pick<import("./send.js").StorageArea, "get">} storage
 * @returns {Promise<boolean>}
 */
export async function loadRunnerEnabled(storage) {
  const stored = await storage.get([RUNNER_ENABLED_KEY]);
  return stored[RUNNER_ENABLED_KEY] === true;
}

/**
 * @param {Pick<import("./send.js").StorageArea, "set">} storage
 * @param {boolean} enabled
 */
export async function saveRunnerEnabled(storage, enabled) {
  await storage.set({ [RUNNER_ENABLED_KEY]: enabled === true });
}

// ---------------------------------------------------------------------------------------------
// Wire shapes (src/portal/protocol.ts). The server validates strictly; these checks only keep the
// runner from acting on something that is obviously not a task or an action.
// ---------------------------------------------------------------------------------------------

const isObject = (/** @type {unknown} */ v) => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * @param {unknown} body
 * @returns {import("./portalRunner.js").NextTask | null}
 */
export function parseNextTask(body) {
  if (!isObject(body)) return null;
  const { taskId, leaseId, url, mode, step } = /** @type {Record<string, unknown>} */ (body);
  if (typeof taskId !== "number" || !Number.isInteger(taskId) || taskId < 1) return null;
  if (typeof leaseId !== "string" || leaseId === "" || leaseId.length > 100) return null;
  if (typeof url !== "string" || url.length > 2000) return null;
  if (typeof mode !== "string" || !MODES.has(mode)) return null;
  if (typeof step !== "string") return null;
  return { taskId, leaseId, url, mode: /** @type {import("./portalRunner.js").PortalTaskMode} */ (mode), step };
}

/**
 * @param {unknown} body The response of POST /api/portal/report.
 * @returns {import("./portalRunner.js").ProtocolAction | null}
 */
export function parseAction(body) {
  if (!isObject(body)) return null;
  const action = /** @type {Record<string, unknown>} */ (body)["action"];
  if (!isObject(action)) return null;
  const a = /** @type {Record<string, unknown>} */ (action);
  switch (a["type"]) {
    case "click_apply":
    case "submit":
    case "done":
      return { type: a["type"] };
    case "stop":
      return typeof a["reason"] === "string" && a["reason"] !== "" ? { type: "stop", reason: a["reason"] } : null;
    case "answer": {
      const fields = a["fields"];
      if (!Array.isArray(fields)) return null;
      /** @type {{ id: string, value: string }[]} */
      const clean = [];
      for (const f of fields) {
        if (!isObject(f)) return null;
        const { id, value } = /** @type {Record<string, unknown>} */ (f);
        if (typeof id !== "string" || typeof value !== "string") return null;
        clean.push({ id, value });
      }
      return a["awaitUser"] === true ? { type: "answer", fields: clean, awaitUser: true } : { type: "answer", fields: clean };
    }
    default:
      return null;
  }
}

/**
 * The observation the app takes when the runner could not do what it was told.
 * @param {string} reason
 * @returns {{ kind: "unknown", note: string }}
 */
export function failureObservation(reason) {
  return { kind: "unknown", note: reason };
}

/**
 * Turns what the Naukri adapter observed (extension/portals/naukri.js) into the app's observation
 * (src/portal/protocol.ts). Anything it cannot read becomes `unknown`, never a guess.
 * @param {unknown} raw
 * @param {import("./portalRunner.js").PortalTaskMode} mode
 * @returns {import("./portalRunner.js").ProtocolObservation}
 */
export function toObservation(raw, mode) {
  if (!isObject(raw)) return failureObservation("unreadable_observation");
  const o = /** @type {Record<string, unknown>} */ (raw);
  switch (o["page"]) {
    case "confirmation":
      return mode === "assisted" ? { kind: "confirmation", byUser: true } : { kind: "confirmation" };
    case "login":
      return { kind: "login" };
    case "questionnaire": {
      const questions = o["questions"];
      if (!Array.isArray(questions)) return failureObservation("unreadable_observation");
      if (questions.length > MAX_QUESTIONS) return failureObservation("too_many_questions");
      /** @type {import("./portalRunner.js").FieldDescriptor[]} */
      const copy = [];
      for (const q of questions) {
        if (!isObject(q)) return failureObservation("unreadable_observation");
        const f = /** @type {Record<string, any>} */ (q);
        copy.push({
          id: f["id"],
          label: f["label"],
          kind: f["kind"],
          required: f["required"],
          options: f["options"],
          optionTokens: f["optionTokens"],
          name: f["name"] ?? null,
        });
      }
      return { kind: "questions", questions: copy };
    }
    case "job": {
      const button = o["applyButton"];
      if (button === "company_site") {
        const url = o["companySiteUrl"];
        return typeof url === "string" && url !== ""
          ? { kind: "apply_button", button, companyUrl: url }
          : { kind: "apply_button", button };
      }
      if (button === "apply" || button === "applied") return { kind: "apply_button", button };
      return failureObservation("unreadable_observation");
    }
    case "unknown":
      return failureObservation("unrecognised_page");
    default:
      return failureObservation("unreadable_observation");
  }
}

// ---------------------------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------------------------

/** An error that carries the short code the app is told. */
class RunnerError extends Error {
  /** @param {string} note */
  constructor(note) {
    super(note);
    this.name = "RunnerError";
    this.note = note;
  }
}

/**
 * Which actions each mode may carry out in the page. `stop` and `done` touch nothing.
 * practice: read only (D3). assisted: fill answers, the user clicks (D6). auto: everything (D7).
 */
const ALLOWED_ACTIONS = {
  practice: new Set([]),
  assisted: new Set(["answer"]),
  auto: new Set(["click_apply", "answer", "submit"]),
};

/** @param {unknown} url @returns {string | null} the origin of an https URL, or null */
function httpsOrigin(url) {
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

/** @param {unknown} err @returns {string} */
function noteFor(err) {
  if (err instanceof RunnerError) return err.note;
  return "unexpected_error";
}

/**
 * @param {import("./portalRunner.js").RunnerDeps} deps
 * @returns {import("./portalRunner.js").PortalRunner}
 */
export function createPortalRunner(deps) {
  const { storage, tabs, inject, call, fetchImpl } = deps;
  const settings = { ...DEFAULTS };
  for (const key of /** @type {const} */ (Object.keys(DEFAULTS))) {
    const given = deps[key];
    if (typeof given === "number") settings[key] = given;
  }
  const sleep = deps.sleep ?? ((/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? (() => Date.now());
  let busy = false;

  /**
   * @param {string} path
   * @param {{ port: number, token: string }} auth
   * @param {RequestInit} init
   */
  async function request(path, { port, token }, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), settings.requestTimeoutMs);
    try {
      return await fetchImpl(appUrl(port, path), {
        ...init,
        headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}) },
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * @param {import("./portalRunner.js").NextTask} task
   * @param {{ port: number, token: string }} auth
   * @param {unknown} observation
   * @returns {Promise<import("./portalRunner.js").ProtocolAction>}
   */
  async function report(task, auth, observation) {
    /** @type {Response} */
    let response;
    try {
      response = await request("/api/portal/report", auth, {
        method: "POST",
        body: JSON.stringify({ taskId: task.taskId, leaseId: task.leaseId, observation }),
      });
    } catch {
      throw new RunnerError("report_failed");
    }
    if (!response.ok) throw new RunnerError("report_failed");
    /** @type {unknown} */
    let body;
    try {
      body = await response.json();
    } catch {
      throw new RunnerError("report_failed");
    }
    const action = parseAction(body);
    if (!action) throw new RunnerError("report_failed");
    return action;
  }

  /**
   * Waits until the tab says it has finished loading.
   * @param {number} tabId
   */
  function waitForLoad(tabId) {
    return new Promise((resolve, reject) => {
      let finished = false;
      /** @param {RunnerError} [error] */
      const finish = (error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        tabs.onUpdated.removeListener(listener);
        if (error) reject(error);
        else resolve(undefined);
      };
      /** @param {number} id @param {{ status?: string }} change */
      const listener = (id, change) => {
        if (id === tabId && change.status === "complete") finish();
      };
      const timer = setTimeout(() => finish(new RunnerError("page_load_timeout")), settings.loadTimeoutMs);
      tabs.onUpdated.addListener(listener);
      // The tab may have finished before the listener was added.
      tabs.get(tabId).then(
        (tab) => {
          if (tab.status === "complete") finish();
        },
        () => finish(new RunnerError("tab_missing")),
      );
    });
  }

  /**
   * @param {number} tabId
   * @param {string} origin The origin the task's URL is on.
   */
  async function assertTabOrigin(tabId, origin) {
    /** @type {{ url?: string }} */
    let tab;
    try {
      tab = await tabs.get(tabId);
    } catch {
      throw new RunnerError("tab_missing");
    }
    if (httpsOrigin(tab.url) !== origin) throw new RunnerError("origin_changed");
  }

  /**
   * @param {number} tabId
   * @param {"observe" | "act"} name
   * @param {unknown} action
   * @param {string} origin
   * @returns {Promise<unknown>}
   */
  async function callPage(tabId, name, action, origin) {
    /** @type {import("./portalRunner.js").BridgeResult | undefined} */
    let result;
    try {
      result = await call(tabId, name, action, origin);
    } catch {
      throw new RunnerError("adapter_error");
    }
    if (!result || result.ok !== true) {
      const errorName = result && result.ok === false ? result.error?.name : undefined;
      throw new RunnerError(errorName === "PortalOriginError" ? "origin_not_allowed" : "adapter_error");
    }
    return result.value;
  }

  /**
   * @param {import("./portalRunner.js").NextTask} task
   * @param {{ port: number, token: string }} auth
   * @returns {Promise<string>}
   */
  async function runTask(task, auth) {
    const origin = httpsOrigin(task.url);
    if (origin === null || !isAllowedOrigin(origin)) {
      await reportFailure(task, auth, "url_not_allowed");
      return "failed:url_not_allowed";
    }

    /** @type {number | undefined} */
    let tabId;
    const deadline = now() + settings.maxTaskMs;
    const keepAlive = deps.keepAlive
      ? setInterval(() => {
          try {
            void Promise.resolve(deps.keepAlive?.()).catch(() => {});
          } catch {
            // Keeping the worker awake is best effort.
          }
        }, settings.keepAliveMs)
      : undefined;
    try {
      const tab = await tabs.create({ url: task.url, active: false });
      if (typeof tab.id !== "number") throw new RunnerError("tab_missing");
      tabId = tab.id;
      await storage.set({ [ACTIVE_TASK_KEY]: { taskId: task.taskId, tabId } });

      let actions = 0;
      for (;;) {
        if (now() > deadline) throw new RunnerError("task_timeout");
        if (!(await loadRunnerEnabled(storage))) throw new RunnerError("runner_disabled");
        await waitForLoad(tabId);
        await assertTabOrigin(tabId, origin);
        try {
          await inject(tabId);
        } catch {
          throw new RunnerError("inject_failed");
        }

        const seen = await callPage(tabId, "observe", null, origin);
        const action = await report(task, auth, toObservation(seen, task.mode));

        if (action.type === "done") return "done";
        if (action.type === "stop") return `stopped:${action.reason}`;

        if (action.type === "answer" && action.fields.length === 0) {
          // "Keep waiting" (assisted mode): the user is working in the tab. Look again later.
          if (action.awaitUser !== true) throw new RunnerError("invalid_action");
          await sleep(settings.waitMs);
          continue;
        }

        const allowed = /** @type {Set<string>} */ (ALLOWED_ACTIONS[task.mode]);
        if (!allowed.has(action.type)) throw new RunnerError("action_not_allowed");
        actions += 1;
        if (actions > settings.maxActions) throw new RunnerError("too_many_actions");

        await assertTabOrigin(tabId, origin);
        // The adapter takes the answers only; `awaitUser` is for this loop.
        const adapterAction = action.type === "answer" ? { type: "answer", fields: action.fields } : action;
        const outcome = await callPage(tabId, "act", adapterAction, origin);
        const result = /** @type {{ ok?: unknown, reason?: unknown } | null} */ (isObject(outcome) ? outcome : null);
        if (!result) throw new RunnerError("adapter_error");
        if (result.ok !== true) {
          throw new RunnerError(typeof result.reason === "string" && SAFE_NOTE.test(result.reason) ? result.reason : "action_failed");
        }
        await sleep(settings.settleMs);
      }
    } catch (err) {
      const note = noteFor(err);
      await reportFailure(task, auth, note);
      return `failed:${note}`;
    } finally {
      if (keepAlive !== undefined) clearInterval(keepAlive);
      if (tabId !== undefined) {
        try {
          await tabs.remove(tabId);
        } catch {
          // The tab may already be closed.
        }
        try {
          await storage.set({ [ACTIVE_TASK_KEY]: null });
        } catch {
          // Cleared on the next poll if this failed.
        }
      }
    }
  }

  /**
   * Tells the app the task cannot go on. Tried once; a failure here changes nothing (the app's own
   * deadline closes the task).
   * @param {import("./portalRunner.js").NextTask} task
   * @param {{ port: number, token: string }} auth
   * @param {string} note
   */
  async function reportFailure(task, auth, note) {
    try {
      await report(task, auth, failureObservation(note));
    } catch {
      // Nothing more to do.
    }
  }

  /** Closes the tab of a task that a stopped worker left behind. */
  async function closeLeftoverTab() {
    const stored = await storage.get([ACTIVE_TASK_KEY]);
    const active = stored[ACTIVE_TASK_KEY];
    if (!isObject(active)) return;
    const leftover = /** @type {Record<string, unknown>} */ (active)["tabId"];
    try {
      // Tab ids are only unique within one browser session, and this record can outlive a browser
      // restart. Only close the tab if it is still on the portal; never a user's unrelated tab.
      if (typeof leftover === "number") {
        const tab = await tabs.get(leftover);
        const tabOrigin = httpsOrigin(tab?.url);
        if (tabOrigin !== null && isAllowedOrigin(tabOrigin)) await tabs.remove(leftover);
      }
    } catch {
      // Already closed.
    }
    await storage.set({ [ACTIVE_TASK_KEY]: null });
  }

  return {
    isBusy: () => busy,
    async poll() {
      if (busy) return "busy";
      busy = true;
      try {
        await closeLeftoverTab();
        if (!(await loadRunnerEnabled(storage))) return "disabled";
        const { port, token } = await loadSettings(storage);
        if (!token) return "no_token";

        /** @type {Response} */
        let response;
        try {
          response = await request("/api/portal/next", { port, token }, { method: "GET" });
        } catch {
          return "next_unreachable";
        }
        if (response.status === 204) return "idle";
        if (!response.ok) return `next_failed:${response.status}`;
        /** @type {unknown} */
        let body;
        try {
          body = await response.json();
        } catch {
          return "next_invalid";
        }
        const task = parseNextTask(body);
        if (!task) return "next_invalid";
        return await runTask(task, { port, token });
      } finally {
        busy = false;
      }
    },
  };
}
