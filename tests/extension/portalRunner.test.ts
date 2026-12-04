import { describe, expect, it, vi } from "vitest";
import {
  ACTIVE_TASK_KEY,
  RUNNER_ENABLED_KEY,
  createPortalRunner,
  failureObservation,
  loadRunnerEnabled,
  parseAction,
  parseNextTask,
  saveRunnerEnabled,
  toObservation,
  type BridgeResult,
  type ProtocolAction,
  type RunnerDeps,
} from "../../extension/lib/portalRunner.js";
import { callAdapter } from "../../extension/portals/bridge.js";

const TOKEN = "ab".repeat(32);
const JOB_URL = "https://www.naukri.com/job-listings-engineer-acme-123";

function fakeStorage(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  return {
    data,
    get: async (keys: string[]) => Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, data[k]])),
    set: async (items: Record<string, unknown>) => {
      Object.assign(data, items);
    },
  };
}

const adapterObservation = (over: Record<string, unknown> = {}) => ({
  portal: "naukri",
  url: JOB_URL,
  page: "job",
  applyButton: "apply",
  companySiteUrl: null,
  questions: [],
  confirmed: false,
  ...over,
});

const question = (id: string) => ({
  id,
  label: id,
  kind: "text",
  required: true,
  options: [],
  optionTokens: [],
  name: null,
});

type Script = {
  /** What the app answers to each report, in order. */
  actions: ProtocolAction[];
  /** What the adapter observes, in order (the last one repeats). */
  observations?: unknown[];
  /** What the adapter answers to each `act`, in order (default: performed). */
  acts?: BridgeResult[];
  next?: unknown | null;
  enabled?: boolean;
  token?: string;
  tabUrl?: string | (() => string);
  neverLoads?: boolean;
  nextStatus?: number;
  reportFails?: boolean;
};

function setup(script: Script, overrides: Partial<RunnerDeps> = {}) {
  const storage = fakeStorage({
    ...(script.enabled === false ? {} : { [RUNNER_ENABLED_KEY]: true }),
    port: 4477,
    token: script.token ?? TOKEN,
  });
  const listeners = new Set<(tabId: number, change: { status?: string }) => void>();
  const tab = { id: 7, url: JOB_URL, status: "loading" };
  const created: { url: string; active: boolean }[] = [];
  const removed: number[] = [];
  const tabs = {
    create: vi.fn(async (properties: { url: string; active: boolean }) => {
      created.push(properties);
      tab.url = properties.url;
      if (!script.neverLoads) {
        setTimeout(() => {
          tab.status = "complete";
          for (const l of [...listeners]) l(7, { status: "complete" });
        }, 0);
      }
      return { id: 7 };
    }),
    get: vi.fn(async () => ({
      url: typeof script.tabUrl === "function" ? script.tabUrl() : (script.tabUrl ?? tab.url),
      status: tab.status,
    })),
    remove: vi.fn(async (id: number) => {
      removed.push(id);
    }),
    onUpdated: {
      addListener: (l: (tabId: number, change: { status?: string }) => void) => listeners.add(l),
      removeListener: (l: (tabId: number, change: { status?: string }) => void) => listeners.delete(l),
    },
  };

  const requests: { method: string; url: string; headers: Record<string, string>; body?: any }[] = [];
  const actions = [...script.actions];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    requests.push({
      method,
      url,
      headers: (init.headers ?? {}) as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.endsWith("/api/portal/next")) {
      if (script.nextStatus) return new Response("secret detail", { status: script.nextStatus });
      if (script.next === null) return new Response(null, { status: 204 });
      const task = script.next ?? { taskId: 5, leaseId: "lease-1", url: JOB_URL, mode: "auto", step: "start" };
      return new Response(JSON.stringify(task), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (script.reportFails) throw new TypeError("network down");
    const action = actions.shift() ?? { type: "stop", reason: "script_ran_out" };
    return new Response(JSON.stringify({ action }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;

  const observations = [...(script.observations ?? [adapterObservation()])];
  const acts = [...(script.acts ?? [])];
  const calls: { name: string; action: unknown; origin: string }[] = [];
  const inject = vi.fn(async () => {});
  const call = vi.fn(async (_tabId: number, name: "observe" | "act", action: unknown, origin: string) => {
    calls.push({ name, action, origin });
    if (name === "observe") {
      const value = observations.length > 1 ? observations.shift() : observations[0];
      return { ok: true, value } as BridgeResult;
    }
    return acts.shift() ?? ({ ok: true, value: { ok: true, performed: "none" } } as BridgeResult);
  });

  const sleeps: number[] = [];
  const runner = createPortalRunner({
    storage,
    tabs,
    inject,
    call,
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    loadTimeoutMs: 50,
    settleMs: 1,
    waitMs: 1000,
    keepAliveMs: 1_000_000,
    ...overrides,
  });
  const reports = () => requests.filter((r) => r.url.endsWith("/api/portal/report"));
  return { runner, storage, tabs, tab, created, removed, requests, reports, calls, inject, call, sleeps, listeners };
}

const ok = (performed: string, extra: Record<string, unknown> = {}): BridgeResult => ({
  ok: true,
  value: { ok: true, performed, ...extra },
});

describe("opt-in toggle", () => {
  it("is off by default and only an explicit true turns it on", async () => {
    expect(await loadRunnerEnabled(fakeStorage())).toBe(false);
    expect(await loadRunnerEnabled(fakeStorage({ [RUNNER_ENABLED_KEY]: "yes" }))).toBe(false);
    const storage = fakeStorage();
    await saveRunnerEnabled(storage, true);
    expect(await loadRunnerEnabled(storage)).toBe(true);
    await saveRunnerEnabled(storage, false);
    expect(await loadRunnerEnabled(storage)).toBe(false);
  });
});

describe("parseNextTask / parseAction", () => {
  it("accepts the app's task shape and nothing else", () => {
    const task = { taskId: 5, leaseId: "l", url: JOB_URL, mode: "assisted", step: "start" };
    expect(parseNextTask(task)).toEqual(task);
    for (const bad of [
      null,
      "x",
      {},
      { ...task, taskId: 0 },
      { ...task, taskId: 1.5 },
      { ...task, leaseId: "" },
      { ...task, mode: "yolo" },
      { ...task, url: 5 },
      { ...task, step: 3 },
    ]) {
      expect(parseNextTask(bad)).toBeNull();
    }
  });

  it("accepts only the five action shapes", () => {
    expect(parseAction({ action: { type: "click_apply" } })).toEqual({ type: "click_apply" });
    expect(parseAction({ action: { type: "done" } })).toEqual({ type: "done" });
    expect(parseAction({ action: { type: "stop", reason: "x" } })).toEqual({ type: "stop", reason: "x" });
    expect(parseAction({ action: { type: "submit" } })).toEqual({ type: "submit" });
    expect(parseAction({ action: { type: "answer", fields: [{ id: "a", value: "b" }], awaitUser: true } })).toEqual({
      type: "answer",
      fields: [{ id: "a", value: "b" }],
      awaitUser: true,
    });
    for (const bad of [
      null,
      {},
      { action: null },
      { action: { type: "navigate", url: "https://evil.example" } },
      { action: { type: "stop" } },
      { action: { type: "answer", fields: "x" } },
      { action: { type: "answer", fields: [{ id: "a" }] } },
    ]) {
      expect(parseAction(bad)).toBeNull();
    }
  });
});

describe("toObservation (adapter shape -> app shape)", () => {
  it("maps the three apply buttons", () => {
    expect(toObservation(adapterObservation(), "auto")).toEqual({ kind: "apply_button", button: "apply" });
    expect(toObservation(adapterObservation({ applyButton: "applied" }), "auto")).toEqual({
      kind: "apply_button",
      button: "applied",
    });
    expect(
      toObservation(
        adapterObservation({ applyButton: "company_site", companySiteUrl: "https://careers.acme.example/apply" }),
        "auto",
      ),
    ).toEqual({ kind: "apply_button", button: "company_site", companyUrl: "https://careers.acme.example/apply" });
    expect(toObservation(adapterObservation({ applyButton: "company_site" }), "auto")).toEqual({
      kind: "apply_button",
      button: "company_site",
    });
  });

  it("maps the questionnaire, copying only the descriptor keys", () => {
    const withExtra = { ...question("years"), data: "x" };
    expect(toObservation(adapterObservation({ page: "questionnaire", questions: [withExtra] }), "auto")).toEqual({
      kind: "questions",
      questions: [question("years")],
    });
  });

  it("maps the confirmation (byUser only in assisted mode), login and unknown pages", () => {
    const confirmed = adapterObservation({ page: "confirmation", confirmed: true });
    expect(toObservation(confirmed, "auto")).toEqual({ kind: "confirmation" });
    expect(toObservation(confirmed, "assisted")).toEqual({ kind: "confirmation", byUser: true });
    expect(toObservation(adapterObservation({ page: "login", applyButton: "login" }), "auto")).toEqual({ kind: "login" });
    expect(toObservation(adapterObservation({ page: "unknown", applyButton: "none" }), "auto")).toEqual({
      kind: "unknown",
      note: "unrecognised_page",
    });
  });

  it("reports anything it cannot read as unknown instead of guessing", () => {
    expect(toObservation(null, "auto")).toEqual({ kind: "unknown", note: "unreadable_observation" });
    expect(toObservation({ page: "spaceship" }, "auto")).toEqual({ kind: "unknown", note: "unreadable_observation" });
    const many = Array.from({ length: 61 }, (_, i) => question(`q${i}`));
    expect(toObservation(adapterObservation({ page: "questionnaire", questions: many }), "auto")).toEqual({
      kind: "unknown",
      note: "too_many_questions",
    });
    expect(failureObservation("page_changed")).toEqual({ kind: "unknown", note: "page_changed" });
  });
});

describe("runner: when it does nothing", () => {
  it("makes no request while the toggle is off", async () => {
    const t = setup({ actions: [], enabled: false });
    expect(await t.runner.poll()).toBe("disabled");
    expect(t.requests).toHaveLength(0);
    expect(t.created).toHaveLength(0);
  });

  it("makes no request without a token", async () => {
    const t = setup({ actions: [], token: "" });
    expect(await t.runner.poll()).toBe("no_token");
    expect(t.requests).toHaveLength(0);
  });

  it("opens nothing when the app has no task (204)", async () => {
    const t = setup({ actions: [], next: null });
    expect(await t.runner.poll()).toBe("idle");
    expect(t.created).toHaveLength(0);
    expect(t.requests).toHaveLength(1);
    expect(t.requests[0]?.url).toBe("http://127.0.0.1:4477/api/portal/next");
    expect(t.requests[0]?.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
  });

  it("opens nothing on a server error and does not echo the body", async () => {
    const t = setup({ actions: [], nextStatus: 401 });
    const result = await t.runner.poll();
    expect(result).toBe("next_failed:401");
    expect(result).not.toContain("secret");
    expect(t.created).toHaveLength(0);
  });

  it("opens nothing for a malformed task", async () => {
    const t = setup({ actions: [], next: { taskId: "x" } });
    expect(await t.runner.poll()).toBe("next_invalid");
    expect(t.created).toHaveLength(0);
  });
});

describe("runner: one task", () => {
  it("opens a background tab, loops observe -> report -> act and closes the tab", async () => {
    const t = setup({
      actions: [{ type: "click_apply" }, { type: "answer", fields: [{ id: "years", value: "5" }] }, { type: "submit" }, { type: "done" }],
      observations: [
        adapterObservation(),
        adapterObservation({ page: "questionnaire", applyButton: "none", questions: [question("years")] }),
        adapterObservation({ page: "questionnaire", applyButton: "none", questions: [question("years")] }),
        adapterObservation({ page: "confirmation", applyButton: "none", confirmed: true }),
      ],
      acts: [ok("click_apply"), ok("answer", { filled: 1 }), ok("submit")],
    });
    expect(await t.runner.poll()).toBe("done");

    expect(t.created).toEqual([{ url: JOB_URL, active: false }]);
    expect(t.removed).toEqual([7]);
    expect(t.calls.filter((c) => c.name === "act").map((c) => c.action)).toEqual([
      { type: "click_apply" },
      { type: "answer", fields: [{ id: "years", value: "5" }] },
      { type: "submit" },
    ]);
    expect(t.calls.every((c) => c.origin === "https://www.naukri.com")).toBe(true);
    const bodies = t.reports().map((r) => r.body);
    expect(bodies).toHaveLength(4);
    expect(bodies[0]).toEqual({ taskId: 5, leaseId: "lease-1", observation: { kind: "apply_button", button: "apply" } });
    expect(bodies[1].observation.kind).toBe("questions");
    expect(bodies[3].observation).toEqual({ kind: "confirmation" });
    expect(t.reports()[0]?.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(t.storage.data[ACTIVE_TASK_KEY]).toBeNull();
  });

  it("injects before every observation (a click may have loaded a new page)", async () => {
    const t = setup({ actions: [{ type: "click_apply" }, { type: "done" }], acts: [ok("click_apply")] });
    await t.runner.poll();
    expect(t.inject).toHaveBeenCalledTimes(2);
  });

  it("stops on a stop action and closes the tab", async () => {
    const t = setup({ actions: [{ type: "stop", reason: "daily_cap" }] });
    expect(await t.runner.poll()).toBe("stopped:daily_cap");
    expect(t.calls.filter((c) => c.name === "act")).toHaveLength(0);
    expect(t.removed).toEqual([7]);
  });

  it("assisted: fills answers, then keeps observing without acting until the app says done", async () => {
    const t = setup({
      next: { taskId: 5, leaseId: "l", url: JOB_URL, mode: "assisted", step: "start" },
      actions: [
        { type: "answer", fields: [{ id: "years", value: "5" }], awaitUser: true },
        { type: "answer", fields: [], awaitUser: true },
        { type: "done" },
      ],
      observations: [
        adapterObservation({ page: "questionnaire", applyButton: "none", questions: [question("years")] }),
        adapterObservation({ page: "questionnaire", applyButton: "none", questions: [question("years")] }),
        adapterObservation({ page: "confirmation", applyButton: "none", confirmed: true }),
      ],
      acts: [ok("answer", { filled: 1 })],
    });
    expect(await t.runner.poll()).toBe("done");
    expect(t.calls.filter((c) => c.name === "act")).toEqual([
      { name: "act", action: { type: "answer", fields: [{ id: "years", value: "5" }] }, origin: "https://www.naukri.com" },
    ]);
    expect(t.sleeps).toContain(1000);
    expect(t.reports().at(-1)?.body.observation).toEqual({ kind: "confirmation", byUser: true });
  });
});

describe("runner: safety", () => {
  it.each([
    ["a non-allowlisted origin", "https://example.com/job/1"],
    ["a LinkedIn address", "https://www.linkedin.com/jobs/view/1"],
    ["plain http", "http://www.naukri.com/job/1"],
    ["a look-alike host", "https://www.naukri.com.evil.example/job/1"],
    ["a sub-domain", "https://evil.naukri.com/job/1"],
    ["not a URL", "not a url"],
  ])("never opens %s", async (_label, url) => {
    const t = setup({ actions: [], next: { taskId: 5, leaseId: "l", url, mode: "auto", step: "start" } });
    expect(await t.runner.poll()).toBe("failed:url_not_allowed");
    expect(t.created).toHaveLength(0);
    expect(t.calls).toHaveLength(0);
    expect(t.reports()).toHaveLength(1);
    expect(t.reports()[0]?.body.observation).toEqual({ kind: "unknown", note: "url_not_allowed" });
  });

  it("never acts when the tab is no longer on the task's origin", async () => {
    let url = JOB_URL;
    const t = setup({
      actions: [{ type: "click_apply" }],
      tabUrl: () => url,
      acts: [ok("click_apply")],
    });
    t.call.mockImplementation(async (_id, name, action) => {
      t.calls.push({ name, action, origin: "" });
      if (name === "act") url = "https://evil.example/phish";
      return name === "observe"
        ? { ok: true, value: adapterObservation() }
        : { ok: true, value: { ok: true, performed: "click_apply" } };
    });
    expect(await t.runner.poll()).toBe("failed:origin_changed");
    expect(t.calls.filter((c) => c.name === "observe")).toHaveLength(1);
    expect(t.reports().at(-1)?.body.observation).toEqual({ kind: "unknown", note: "origin_changed" });
    expect(t.removed).toEqual([7]);
  });

  it("reports a tab that left the origin before the first read, without reading it", async () => {
    const t = setup({ actions: [], tabUrl: "https://evil.example/" });
    expect(await t.runner.poll()).toBe("failed:origin_changed");
    expect(t.calls).toHaveLength(0);
    expect(t.inject).not.toHaveBeenCalled();
  });

  it("practice: acts on nothing (read only)", async () => {
    const t = setup({
      next: { taskId: 5, leaseId: "l", url: JOB_URL, mode: "practice", step: "start" },
      actions: [{ type: "click_apply" }],
    });
    expect(await t.runner.poll()).toBe("failed:action_not_allowed");
    expect(t.calls.filter((c) => c.name === "act")).toHaveLength(0);
  });

  it("assisted: never clicks Apply or submits", async () => {
    for (const action of [{ type: "click_apply" }, { type: "submit" }] as const) {
      const t = setup({
        next: { taskId: 5, leaseId: "l", url: JOB_URL, mode: "assisted", step: "start" },
        actions: [action],
      });
      expect(await t.runner.poll()).toBe("failed:action_not_allowed");
      expect(t.calls.filter((c) => c.name === "act")).toHaveLength(0);
    }
  });

  it("runs one task at a time: a second poll while busy does nothing", async () => {
    const t = setup({ actions: [{ type: "stop", reason: "x" }] });
    const first = t.runner.poll();
    expect(t.runner.isBusy()).toBe(true);
    expect(await t.runner.poll()).toBe("busy");
    expect(await first).toBe("stopped:x");
    expect(t.requests.filter((r) => r.url.endsWith("/next"))).toHaveLength(1);
    expect(t.runner.isBusy()).toBe(false);
  });
});

describe("runner: errors stop the task", () => {
  it.each(["page_changed", "fill_failed", "control_unavailable"])(
    "reports adapter failure %s as unknown once, never acts again, and closes the tab",
    async (reason) => {
      const t = setup({
        actions: [{ type: "answer", fields: [{ id: "q", value: "1" }] }, { type: "answer", fields: [{ id: "q", value: "2" }] }],
        observations: [adapterObservation({ page: "questionnaire", applyButton: "none", questions: [question("q")] })],
        acts: [{ ok: true, value: { ok: false, performed: "none", reason } }],
      });
      expect(await t.runner.poll()).toBe(`failed:${reason}`);
      expect(t.calls.filter((c) => c.name === "act")).toHaveLength(1);
      const bodies = t.reports().map((r) => r.body.observation);
      expect(bodies.at(-1)).toEqual({ kind: "unknown", note: reason });
      expect(bodies.filter((o) => o.kind === "unknown")).toHaveLength(1);
      expect(t.reports()).toHaveLength(2);
      expect(t.removed).toEqual([7]);
    },
  );

  it("reports a PortalOriginError from the page as origin_not_allowed", async () => {
    const t = setup({ actions: [] });
    t.call.mockResolvedValue({ ok: false, error: { name: "PortalOriginError", message: "x" } });
    expect(await t.runner.poll()).toBe("failed:origin_not_allowed");
    expect(t.reports()[0]?.body.observation).toEqual({ kind: "unknown", note: "origin_not_allowed" });
    expect(t.removed).toEqual([7]);
  });

  it("reports any other page-side error with a generic note (the message is never forwarded)", async () => {
    const t = setup({ actions: [] });
    t.call.mockResolvedValue({ ok: false, error: { name: "TypeError", message: "password=hunter2" } });
    expect(await t.runner.poll()).toBe("failed:adapter_error");
    expect(JSON.stringify(t.requests)).not.toContain("hunter2");
  });

  it("reports an injection failure and closes the tab", async () => {
    const t = setup({ actions: [] });
    t.inject.mockRejectedValue(new Error("no access"));
    expect(await t.runner.poll()).toBe("failed:inject_failed");
    expect(t.removed).toEqual([7]);
  });

  it("closes the tab even when reporting fails", async () => {
    const t = setup({ actions: [], reportFails: true });
    expect(await t.runner.poll()).toBe("failed:report_failed");
    expect(t.removed).toEqual([7]);
  });

  it("fails when the page does not finish loading", async () => {
    const t = setup({ actions: [], neverLoads: true });
    expect(await t.runner.poll()).toBe("failed:page_load_timeout");
    expect(t.removed).toEqual([7]);
    expect(t.listeners.size).toBe(0);
  });

  it("stops when the user switches the toggle off mid-task", async () => {
    const t = setup({ actions: [{ type: "click_apply" }, { type: "click_apply" }], acts: [ok("click_apply")] });
    t.call.mockImplementation(async (_id, name) => {
      if (name === "act") {
        t.storage.data[RUNNER_ENABLED_KEY] = false;
        return { ok: true, value: { ok: true, performed: "click_apply" } };
      }
      return { ok: true, value: adapterObservation() };
    });
    expect(await t.runner.poll()).toBe("failed:runner_disabled");
    expect(t.calls.filter((c) => c.name === "act")).toHaveLength(0);
    expect(t.removed).toEqual([7]);
  });

  it("gives up after the time limit", async () => {
    let clock = 0;
    const t = setup(
      { actions: Array.from({ length: 10 }, () => ({ type: "answer", fields: [], awaitUser: true }) as ProtocolAction) },
      { maxTaskMs: 5000, now: () => clock, sleep: async (ms) => { clock += ms; } },
    );
    expect(await t.runner.poll()).toBe("failed:task_timeout");
    expect(t.removed).toEqual([7]);
  });

  it("gives up after too many actions", async () => {
    const t = setup(
      { actions: Array.from({ length: 10 }, () => ({ type: "click_apply" }) as ProtocolAction), acts: Array.from({ length: 10 }, () => ok("click_apply")) },
      { maxActions: 3 },
    );
    expect(await t.runner.poll()).toBe("failed:too_many_actions");
    expect(t.calls.filter((c) => c.name === "act")).toHaveLength(3);
  });

  it("treats an empty answer without awaitUser as an invalid action", async () => {
    const t = setup({ actions: [{ type: "answer", fields: [] }] });
    expect(await t.runner.poll()).toBe("failed:invalid_action");
  });

  it("closes a tab left behind by a worker that died mid-task, before polling again", async () => {
    const t = setup({ actions: [], next: null });
    t.storage.data[ACTIVE_TASK_KEY] = { taskId: 3, tabId: 99 };
    await t.runner.poll();
    expect(t.removed).toEqual([99]);
    expect(t.storage.data[ACTIVE_TASK_KEY]).toBeNull();
  });

  it("never closes a leftover tab id that now belongs to an unrelated tab (ids reset after a browser restart)", async () => {
    const t = setup({ actions: [], next: null, tabUrl: "https://mail.example.com/inbox" });
    t.storage.data[ACTIVE_TASK_KEY] = { taskId: 3, tabId: 99 };
    await t.runner.poll();
    expect(t.removed).toEqual([]);
    expect(t.storage.data[ACTIVE_TASK_KEY]).toBeNull();
  });

  it("calls keepAlive while a task runs", async () => {
    const keepAlive = vi.fn();
    const t = setup(
      { actions: [{ type: "stop", reason: "x" }] },
      { keepAlive, keepAliveMs: 2, sleep: () => new Promise((r) => setTimeout(r, 30)) },
    );
    t.call.mockImplementation(async (_id, name) => {
      await new Promise((r) => setTimeout(r, 30));
      return { ok: true, value: adapterObservation() };
    });
    await t.runner.poll();
    expect(keepAlive).toHaveBeenCalled();
  });
});

describe("bridge (page side)", () => {
  const doc = (origin: string) => ({ location: { origin, href: origin + "/x" } }) as unknown as Document;

  it("refuses a page outside the allowlist and says so by name", async () => {
    const result = await callAdapter("observe", null, "https://evil.example", doc("https://evil.example"));
    expect(result).toEqual({ ok: false, error: { name: "PortalOriginError", message: expect.any(String) } });
  });

  it("refuses when the page is not the origin the runner expects", async () => {
    const result = await callAdapter("observe", null, "https://www.naukri.com", doc("https://www.naukri.com.evil.example"));
    expect(result.ok).toBe(false);
  });

  it("refuses an unknown call name", async () => {
    const result = await callAdapter("eval", null, "https://www.naukri.com", doc("https://www.naukri.com"));
    expect(result).toEqual({ ok: false, error: { name: "UnsupportedCall", message: expect.any(String) } });
  });

  it("returns thrown errors as data, never throwing", async () => {
    // A document with no `querySelectorAll` makes the adapter throw a TypeError on an allowed origin.
    const result = await callAdapter("observe", null, "https://www.naukri.com", doc("https://www.naukri.com"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.name).toBe("TypeError");
  });
});
